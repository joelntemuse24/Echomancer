"""Fast MP3 encode inside the Kokoro container.

The worker used to send every Kokoro take through a two-pass ``loudnorm``
chain (container recipe, local playNow master, or a Modal CPU master task).
That pass cost several seconds on the opening section. Live raw WAVs sit
around −24 to −26 LUFS, so a peak-only gain left the book about 8 LU
quieter than the rest of the catalog. This module measures gated integrated
loudness from the PCM and applies the gain that lands the take near
−16.7 LUFS, limiting true peak to −1.5 dBTP in that same ffmpeg pass.
Arthur runs its approved light curve first and measures loudness on that
output, then the same gain and limiter.

A leftover loudnorm recipe from an older worker is accepted and encoded the
same way. Output: mono MP3 at the recipe's rate and bitrate, no bit
reservoir and no Xing frame, so the book join can packet-copy it.
"""

from __future__ import annotations

import json
import math
import os
import subprocess
import tempfile
from pathlib import Path

import numpy as np

REQUIRED = (
    "measureAf",
    "loudnorm",
    "fallbackAf",
    "preAf",
    "targetI",
    "targetTp",
    "gainClampDb",
    "shortSeconds",
    "sampleRate",
    "bitrate",
)
FAST_ENCODE_PLAN = "fast-encode"
# Arthur-only proof. An older container still returns ``fast-encode``,
# ``arthur-light-v1``, ``arthur-light-v2``, or ``arthur-loudness-v1``, and
# the worker drops that MP3 so the new cache key is not filled with the old
# encode.
ARTHUR_LIGHT_PLAN = "arthur-light-v3"
ARTHUR_LIGHT_CHAIN = "arthur"
# Approved light curve. It runs before the loudness gain: the compressor
# attenuates speech peaks (makeup 1), so gain is measured on this output.
ARTHUR_LIGHT_CURVE = (
    "equalizer=f=120:t=q:w=0.8:g=2.0,"
    "equalizer=f=260:t=q:w=1.2:g=-2.5,"
    "equalizer=f=3000:t=q:w=0.8:g=1.5,"
    "highshelf=f=7500:g=-2.0,"
    "acompressor=threshold=-20dB:ratio=2.2:attack=15:release=140:knee=6:makeup=1"
)
# Approved low-end boost appended after the light-curve mastering. The
# final limiter ceiling is 0.82 linear, as approved by ear.
ARTHUR_LIGHT_LOW_END = "lowshelf=f=180:g=3,alimiter=limit=0.82"
DEFAULT_SAMPLE_RATE = 44100
DEFAULT_BITRATE = "128k"
DEFAULT_TARGET_TP = -1.5
# Pre-limiter gain target. Live takes lose about 0.7 LU in the limiter and
# the MP3 encode, so −16.0 lands the delivery file around −16.7 LUFS.
FAST_TARGET_LUFS = -16.0
# Near-silence is not lifted past this. Live takes need about +7 to +10 dB.
FAST_GAIN_CLAMP_DB = 12.0


class MasterError(RuntimeError):
    pass


def _finite_number(recipe: dict, key: str) -> float:
    value = recipe[key]
    if not isinstance(value, (int, float)) or not math.isfinite(value):
        raise MasterError(f"master recipe {key} is not a number")
    return float(value)


def _bitrate(recipe: dict) -> str:
    value = recipe.get("bitrate", DEFAULT_BITRATE)
    if not isinstance(value, str) or not value or len(value) > 16 or "\n" in value:
        raise MasterError("master recipe bitrate is not a filter string")
    return value


def check_recipe(recipe: object) -> dict:
    if not isinstance(recipe, dict):
        raise MasterError("master recipe is not an object")
    # New workers send a compact fast-encode recipe. An older worker still
    # sends the loudnorm graphs; those strings are accepted and ignored.
    if recipe.get("encode") == "fast" or "measureAf" not in recipe:
        if "sampleRate" in recipe:
            _finite_number(recipe, "sampleRate")
        if "targetTp" in recipe:
            _finite_number(recipe, "targetTp")
        _bitrate(recipe)
        return recipe
    missing = [k for k in REQUIRED if k not in recipe]
    if missing:
        raise MasterError("master recipe is missing " + ", ".join(missing))
    for key in ("measureAf", "loudnorm", "fallbackAf", "preAf", "bitrate"):
        value = recipe[key]
        if not isinstance(value, str) or not value or len(value) > 4000 or "\n" in value:
            raise MasterError(f"master recipe {key} is not a filter string")
    for key in ("targetI", "targetTp", "gainClampDb", "shortSeconds", "sampleRate"):
        _finite_number(recipe, key)
    if f"{recipe['loudnorm']}:print_format=json" not in recipe["measureAf"]:
        raise MasterError("master recipe measureAf does not print its loudnorm")
    return recipe


def js_number(value: float) -> str:
    """`${n}` in JavaScript for the values loudnorm prints (no exponents)."""
    if float(value).is_integer():
        return str(int(value))
    return repr(float(value))


def parse_loudnorm_probe(stderr: str) -> dict | None:
    """Same as ``parseLoudnormProbe``: the last {...} in stderr."""
    start, end = stderr.rfind("{"), stderr.rfind("}")
    if start < 0 or end <= start:
        return None
    try:
        raw = json.loads(stderr[start : end + 1])
        probe = {k: float(raw[k]) for k in ("input_i", "input_tp", "input_lra", "input_thresh", "target_offset")}
    except (ValueError, KeyError, TypeError):
        return None
    if not all(math.isfinite(v) for v in probe.values()):
        return None
    return probe


def linear_af(recipe: dict, probe: dict) -> str:
    loudnorm = recipe["loudnorm"]
    linear = ":".join(
        [
            loudnorm,
            f"measured_I={js_number(probe['input_i'])}",
            f"measured_TP={js_number(probe['input_tp'])}",
            f"measured_LRA={js_number(probe['input_lra'])}",
            f"measured_thresh={js_number(probe['input_thresh'])}",
            f"offset={js_number(probe['target_offset'])}",
            "linear=true",
        ]
    )
    return recipe["measureAf"].replace(f"{loudnorm}:print_format=json", linear, 1)


def _biquad(x: np.ndarray, b0: float, b1: float, b2: float, a1: float, a2: float) -> np.ndarray:
    try:
        from scipy.signal import lfilter  # type: ignore

        return lfilter([b0, b1, b2], [1.0, a1, a2], x).astype(np.float32)
    except ImportError:
        # The Kokoro image has numpy and no scipy. A plain list loop is the
        # fast fallback; writing each sample back into a numpy array is slower.
        x1 = x2 = y1 = y2 = 0.0
        out = [0.0] * int(x.size)
        for i, x0 in enumerate(x.astype(np.float64, copy=False).tolist()):
            y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
            out[i] = y0
            x2, x1, y2, y1 = x1, x0, y1, y0
        return np.asarray(out, dtype=np.float32)


def _k_weight(samples: np.ndarray, rate: int) -> np.ndarray:
    shelf_f, shelf_g, shelf_q = 1681.974450955533, 3.999843853973347, 0.7071752369554196
    k = math.tan(math.pi * shelf_f / rate)
    vh = 10 ** (shelf_g / 20)
    vb = vh**0.4996667741545416
    a0 = 1 + k / shelf_q + k * k
    shelved = _biquad(
        samples,
        (vh + vb * k / shelf_q + k * k) / a0,
        2 * (k * k - vh) / a0,
        (vh - vb * k / shelf_q + k * k) / a0,
        2 * (k * k - 1) / a0,
        (1 - k / shelf_q + k * k) / a0,
    )
    hp_f, hp_q = 38.13547087602444, 0.5003270373238773
    k = math.tan(math.pi * hp_f / rate)
    a0 = 1 + k / hp_q + k * k
    return _biquad(shelved, 1 / a0, -2 / a0, 1 / a0, 2 * (k * k - 1) / a0, (1 - k / hp_q + k * k) / a0)


def _k_weight_lists(samples: np.ndarray, rate: int) -> np.ndarray:
    """Same K-weighting as ``_k_weight``, one Python pass when scipy is absent."""
    shelf_f, shelf_g, shelf_q = 1681.974450955533, 3.999843853973347, 0.7071752369554196
    k = math.tan(math.pi * shelf_f / rate)
    vh = 10 ** (shelf_g / 20)
    vb = vh**0.4996667741545416
    a0 = 1 + k / shelf_q + k * k
    sb0 = (vh + vb * k / shelf_q + k * k) / a0
    sb1 = 2 * (k * k - vh) / a0
    sb2 = (vh - vb * k / shelf_q + k * k) / a0
    sa1 = 2 * (k * k - 1) / a0
    sa2 = (1 - k / shelf_q + k * k) / a0
    hp_f, hp_q = 38.13547087602444, 0.5003270373238773
    k = math.tan(math.pi * hp_f / rate)
    a0 = 1 + k / hp_q + k * k
    hb0, hb1, hb2 = 1 / a0, -2 / a0, 1 / a0
    ha1 = 2 * (k * k - 1) / a0
    ha2 = (1 - k / hp_q + k * k) / a0
    sx1 = sx2 = sy1 = sy2 = 0.0
    hx1 = hx2 = hy1 = hy2 = 0.0
    out = [0.0] * int(samples.size)
    for i, x0 in enumerate(samples.astype(np.float64, copy=False).tolist()):
        shelf = sb0 * x0 + sb1 * sx1 + sb2 * sx2 - sa1 * sy1 - sa2 * sy2
        sx2, sx1, sy2, sy1 = sx1, x0, sy1, shelf
        y0 = hb0 * shelf + hb1 * hx1 + hb2 * hx2 - ha1 * hy1 - ha2 * hy2
        hx2, hx1, hy2, hy1 = hx1, shelf, hy1, y0
        out[i] = y0
    return np.asarray(out, dtype=np.float32)


def integrated_lufs(samples: np.ndarray, rate: int) -> float | None:
    """Port of ``integratedLufs``: 400 ms blocks, 100 ms hop, −70 / −10 gates."""
    if samples.size < rate * 0.4 or rate < 1000:
        return None
    try:
        import scipy.signal  # noqa: F401  # type: ignore

        weighted = _k_weight(samples.astype(np.float32), rate).astype(np.float64)
    except ImportError:
        weighted = _k_weight_lists(samples.astype(np.float32), rate).astype(np.float64)
    block, hop = round(0.4 * rate), round(0.1 * rate)
    sq = np.concatenate([[0.0], np.cumsum(weighted * weighted)])
    starts = np.arange(0, weighted.size - block + 1, hop)
    if starts.size == 0:
        return None
    blocks = (sq[starts + block] - sq[starts]) / block
    above = blocks[blocks > 10 ** ((-70 + 0.691) / 10)]
    if above.size == 0:
        return None
    gated = above[above > above.mean() * 0.1]
    mean = (gated if gated.size else above).mean()
    if not mean > 0:
        return None
    return -0.691 + 10 * math.log10(mean)


def short_apply_af(gain_db: float, true_peak_db: float) -> str:
    """``shortSectionApplyAf``."""
    limit = 10 ** (true_peak_db / 20)
    return f"volume={gain_db:.3f}dB,alimiter=limit={limit:.5f}:level=false"


def _ffmpeg(args: list[str], timeout: float) -> subprocess.CompletedProcess:
    run = subprocess.run(
        [os.environ.get("FFMPEG_BIN", "ffmpeg"), "-hide_banner", "-y", *args],
        capture_output=True,
        text=True,
        timeout=timeout,
    )
    return run


def _checked(args: list[str], timeout: float) -> None:
    run = _ffmpeg(args, timeout)
    if run.returncode != 0:
        raise MasterError(f"ffmpeg exit {run.returncode}: {run.stderr[-400:]}")


def wav_pcm_mono(wav: bytes) -> tuple[np.ndarray, int] | None:
    """16-bit PCM mixed to mono, and the sample rate. None when unreadable."""
    if len(wav) < 44 or wav[0:4] != b"RIFF" or wav[8:12] != b"WAVE":
        return None
    fmt_at = wav.find(b"fmt ")
    data_at = wav.find(b"data")
    if fmt_at < 0 or fmt_at + 24 > len(wav) or data_at < 0 or data_at + 8 > len(wav):
        return None
    audio_format = int.from_bytes(wav[fmt_at + 8 : fmt_at + 10], "little")
    channels = int.from_bytes(wav[fmt_at + 10 : fmt_at + 12], "little")
    rate = int.from_bytes(wav[fmt_at + 12 : fmt_at + 16], "little")
    bits = int.from_bytes(wav[fmt_at + 22 : fmt_at + 24], "little")
    if audio_format != 1 or bits != 16 or channels < 1 or rate < 1000:
        return None
    size = int.from_bytes(wav[data_at + 4 : data_at + 8], "little")
    pcm = wav[data_at + 8 : data_at + 8 + size]
    frame = 2 * channels
    usable = len(pcm) - (len(pcm) % frame)
    if usable < frame:
        return None
    samples = np.frombuffer(pcm[:usable], dtype="<i2").astype(np.float32)
    if channels > 1:
        samples = samples.reshape(-1, channels).mean(axis=1)
    return samples / 32768.0, rate


def wav_peak_linear(wav: bytes) -> float:
    """Peak of 16-bit PCM as a 0..1 linear amplitude. 0 when the WAV is unreadable."""
    decoded = wav_pcm_mono(wav)
    if decoded is None:
        return 0.0
    samples, _rate = decoded
    if samples.size == 0:
        return 0.0
    return float(np.max(np.abs(samples)))


def loudness_gain_db(wav: bytes, target_lufs: float = FAST_TARGET_LUFS) -> float:
    """Gain toward the pre-limiter loudness target, clamped so silence is not blown up."""
    decoded = wav_pcm_mono(wav)
    if decoded is None:
        return 0.0
    samples, rate = decoded
    measured = integrated_lufs(samples, rate)
    if measured is None or not math.isfinite(measured):
        return 0.0
    gain = float(target_lufs) - measured
    if gain > FAST_GAIN_CLAMP_DB:
        return FAST_GAIN_CLAMP_DB
    if gain < -FAST_GAIN_CLAMP_DB:
        return -FAST_GAIN_CLAMP_DB
    return gain


def fast_encode_af(gain_db: float, true_peak_db: float) -> str:
    """Single-pass gain plus a true-peak limiter. ``alimiter`` limit is linear."""
    limit = 10 ** (float(true_peak_db) / 20)
    return (
        f"volume={gain_db:.3f}dB,"
        f"alimiter=limit={limit:.5f}:attack=5:release=50:level=false"
    )


def arthur_light_requested(recipe: dict) -> bool:
    """True only when the recipe names the Arthur light curve."""
    return recipe.get("chain") == ARTHUR_LIGHT_CHAIN


def arthur_light_af(gain_db: float, true_peak_db: float) -> str:
    """Approved Arthur curve, gain and limiter, then the low-end boost."""
    return (
        f"{ARTHUR_LIGHT_CURVE},{fast_encode_af(gain_db, true_peak_db)},"
        f"{ARTHUR_LIGHT_LOW_END}"
    )


def render_af_wav(wav: bytes, af: str, timeout: float) -> bytes:
    """One ffmpeg pass that writes filtered 16-bit mono WAV bytes."""
    with tempfile.TemporaryDirectory(prefix="kokoro-curve-") as tmp:
        src, out = Path(tmp) / "in.wav", Path(tmp) / "out.wav"
        src.write_bytes(wav)
        _checked(
            ["-i", str(src), "-af", af, "-ac", "1", "-c:a", "pcm_s16le", str(out)],
            timeout,
        )
        data = out.read_bytes()
    if len(data) < 44:
        raise MasterError("filtered audio is empty")
    return data


def arthur_light_gain_db(wav: bytes, timeout: float = 120.0) -> float:
    """Gain from loudness measured after the Arthur curve, not from the raw WAV.

    The curve drops integrated loudness, so a gain taken from the raw take
    would ship the book several LU quiet. The meter is the same gated
    integrated loudness the fast encode uses.
    """
    curved = render_af_wav(wav, ARTHUR_LIGHT_CURVE, timeout)
    return loudness_gain_db(curved)


def master_wav(wav: bytes, seconds: float, recipe: dict, timeout: float = 120.0) -> tuple[bytes, dict]:
    """Delivery MP3 bytes and a small report. Raises MasterError.

    ``seconds`` is unused: the encode is one ffmpeg pass for every length.
    """
    del seconds
    recipe = check_recipe(recipe)
    rate = str(int(recipe.get("sampleRate") or DEFAULT_SAMPLE_RATE))
    bitrate = _bitrate(recipe)
    target_tp = float(recipe.get("targetTp") if recipe.get("targetTp") is not None else DEFAULT_TARGET_TP)
    arthur = arthur_light_requested(recipe)
    gain_db = arthur_light_gain_db(wav, timeout) if arthur else loudness_gain_db(wav)
    af = arthur_light_af(gain_db, target_tp) if arthur else fast_encode_af(gain_db, target_tp)
    plan = ARTHUR_LIGHT_PLAN if arthur else FAST_ENCODE_PLAN
    with tempfile.TemporaryDirectory(prefix="kokoro-master-") as tmp:
        src, out = Path(tmp) / "in.wav", Path(tmp) / "out.mp3"
        src.write_bytes(wav)
        args = [
            "-i",
            str(src),
            "-ac",
            "1",
            "-af",
            af,
            "-ar",
            rate,
            "-c:a",
            "libmp3lame",
            "-b:a",
            bitrate,
            "-reservoir",
            "0",
            "-write_xing",
            "0",
            str(out),
        ]
        _checked(args, timeout)
        data = out.read_bytes()
    if len(data) < 1000:
        raise MasterError("mastered audio is empty")
    return data, {"plan": plan, "gainDb": round(gain_db, 3)}
