"""Fast MP3 encode inside the Kokoro container.

The worker used to send every Kokoro take through a two-pass ``loudnorm``
chain (container recipe, local playNow master, or a Modal CPU master task).
That pass cost several seconds on the opening section. The request can still
carry ``master``; this module now encodes the raw WAV to the delivery MP3
with a peak-safe gain only, so section 0 and later sections share one
loudness and one packet-copyable encode.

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
DEFAULT_SAMPLE_RATE = 44100
DEFAULT_BITRATE = "128k"
DEFAULT_TARGET_TP = -1.5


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
        out = np.empty_like(x, dtype=np.float32)
        x1 = x2 = y1 = y2 = 0.0
        for i, x0 in enumerate(x.tolist()):
            y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
            out[i] = y0
            x2, x1, y2, y1 = x1, x0, y1, y0
        return out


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


def integrated_lufs(samples: np.ndarray, rate: int) -> float | None:
    """Port of ``integratedLufs``: 400 ms blocks, 100 ms hop, −70 / −10 gates."""
    if samples.size < rate * 0.4 or rate < 1000:
        return None
    weighted = _k_weight(samples.astype(np.float32), rate).astype(np.float64)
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


def wav_peak_linear(wav: bytes) -> float:
    """Peak of 16-bit PCM as a 0..1 linear amplitude. 0 when the WAV is unreadable."""
    if len(wav) < 44 or wav[0:4] != b"RIFF" or wav[8:12] != b"WAVE":
        return 0.0
    data_at = wav.find(b"data")
    if data_at < 0 or data_at + 8 > len(wav):
        return 0.0
    size = int.from_bytes(wav[data_at + 4 : data_at + 8], "little")
    pcm = wav[data_at + 8 : data_at + 8 + size]
    if len(pcm) < 2:
        return 0.0
    samples = np.frombuffer(pcm[: len(pcm) - (len(pcm) % 2)], dtype="<i2")
    if samples.size == 0:
        return 0.0
    peak = int(np.max(np.abs(samples.astype(np.int32))))
    return peak / 32768.0


def peak_safe_gain_db(wav: bytes, target_tp: float) -> float:
    """Attenuate only when the WAV peak sits above the true-peak ceiling."""
    peak = wav_peak_linear(wav)
    if peak <= 0:
        return 0.0
    ceiling = 10 ** (float(target_tp) / 20)
    if peak <= ceiling:
        return 0.0
    return 20 * math.log10(ceiling / peak)


def master_wav(wav: bytes, seconds: float, recipe: dict, timeout: float = 120.0) -> tuple[bytes, dict]:
    """Delivery MP3 bytes and a small report. Raises MasterError.

    ``seconds`` is unused: the encode is one ffmpeg pass for every length.
    """
    del seconds
    recipe = check_recipe(recipe)
    rate = str(int(recipe.get("sampleRate") or DEFAULT_SAMPLE_RATE))
    bitrate = _bitrate(recipe)
    target_tp = float(recipe.get("targetTp") if recipe.get("targetTp") is not None else DEFAULT_TARGET_TP)
    gain_db = peak_safe_gain_db(wav, target_tp)
    with tempfile.TemporaryDirectory(prefix="kokoro-master-") as tmp:
        src, out = Path(tmp) / "in.wav", Path(tmp) / "out.mp3"
        src.write_bytes(wav)
        args = ["-i", str(src), "-ac", "1"]
        if gain_db < -0.01:
            args += ["-af", f"volume={gain_db:.3f}dB"]
        args += [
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
    return data, {"plan": FAST_ENCODE_PLAN, "gainDb": round(gain_db, 3)}
