"""Pause-cap and single-pass delivery encode for OmniVoice PCM.

The take-home worker used to receive a plain MP3, run ``silenceremove`` on
Contabo, then master with two-pass ``loudnorm`` and the podcast EQ. This
module does the same pause cap on the raw float32 take and encodes one
delivery MP3 with the Kokoro fast path: gated BS.1770 loudness, a clamped
pre-limiter gain toward −16.0 LUFS (delivery lands near −16.7), and
``alimiter`` at −1.5 dBTP. The OmniVoice image installs scipy so
K-weighting runs in C ``sosfilt``. When scipy is absent, one fused Python
pass applies both biquads instead of two sample loops.
"""

from __future__ import annotations

import hashlib
import io
import math
import os
import subprocess
import tempfile
import wave
from collections import OrderedDict
from pathlib import Path
from typing import Any

import numpy as np

PAUSE_KEEP_SEC = 0.65
PAUSE_KEEP_SPARSE_SEC = 0.5
# Internal gaps stay on the old gate. A soft /h/ or a sentence-end decay
# sits under −40 dB RMS, so the edges use a quieter gate and keep a margin.
SILENCE_DB = "-40dB"
EDGE_DB = "-55dB"
EDGE_LEAD_SEC = 0.05
EDGE_TAIL_SEC = 0.2
# Returned on the batch response. A take is stored under `-edge55` only
# when the container names this trim, or when this worker ran the graph.
EDGE_TRIM_ID = "edge55"  # Same token `recipe_id` appends in omnivoice_contract.py.
DELIVERY_SAMPLE_RATE = 44100
DELIVERY_BITRATE = "128k"
FAST_TARGET_LUFS = -16.0
FAST_GAIN_CLAMP_DB = 12.0
FAST_TARGET_TP = -1.5
PROMPT_CACHE_SIZE = 8


def pause_keep_sec(pause_style: str | None) -> float:
    return PAUSE_KEEP_SPARSE_SEC if pause_style == "sparse" else PAUSE_KEEP_SEC


def silence_filter(pause_style: str | None = None) -> str:
    """Same graph as ``omnivoiceSilenceFilter`` in TypeScript."""

    keep = pause_keep_sec(pause_style)
    cap = "silenceremove=" + ":".join(
        [
            "start_periods=1",
            "start_duration=0",
            f"start_threshold={EDGE_DB}",
            f"start_silence={EDGE_LEAD_SEC}",
            "start_mode=any",
            "detection=rms",
            "window=0.02",
            "stop_periods=-1",
            f"stop_duration={keep}",
            f"stop_threshold={SILENCE_DB}",
            "stop_silence=0",
            "stop_mode=all",
        ]
    )
    tail = ",".join(
        [
            "areverse",
            "silenceremove=start_periods=1:start_duration=0:"
            f"start_threshold={EDGE_DB}:start_silence={EDGE_TAIL_SEC}:"
            "start_mode=any:detection=rms:window=0.02",
            "areverse",
        ]
    )
    return f"{cap},{tail}"


def prompt_cache_key(ref_bytes: bytes, ref_text: str) -> tuple[str, str]:
    return hashlib.sha256(ref_bytes).hexdigest(), ref_text


class PromptLru:
    """Bounded container-memory cache of ``create_voice_clone_prompt`` results."""

    def __init__(self, size: int = PROMPT_CACHE_SIZE) -> None:
        self.size = max(1, int(size))
        self._items: OrderedDict[tuple[str, str], Any] = OrderedDict()
        self.hits = 0
        self.misses = 0

    def get(self, key: tuple[str, str]) -> Any | None:
        if key not in self._items:
            self.misses += 1
            return None
        self._items.move_to_end(key)
        self.hits += 1
        return self._items[key]

    def put(self, key: tuple[str, str], value: Any) -> None:
        self._items[key] = value
        self._items.move_to_end(key)
        while len(self._items) > self.size:
            self._items.popitem(last=False)

    def __len__(self) -> int:
        return len(self._items)


def pcm_to_wav_bytes(samples: np.ndarray, sample_rate: int) -> bytes:
    mono = np.asarray(samples, dtype=np.float32).reshape(-1)
    clipped = np.clip(mono, -1.0, 1.0)
    pcm = (clipped * 32767.0).astype(np.int16)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(int(sample_rate))
        handle.writeframes(pcm.tobytes())
    return buf.getvalue()


def wav_pcm_mono(wav: bytes) -> tuple[np.ndarray, int] | None:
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


def _ffmpeg(args: list[str], timeout: float, stdin: bytes | None = None) -> subprocess.CompletedProcess:
    return subprocess.run(
        [os.environ.get("FFMPEG_BIN", "ffmpeg"), "-hide_banner", "-y", *args],
        input=stdin,
        capture_output=True,
        timeout=timeout,
        check=False,
    )


def cap_pauses_wav(wav: bytes, pause_style: str | None = None, timeout: float = 60.0) -> bytes | None:
    """Run the OmniVoice ``silenceremove`` graph. None when ffmpeg cannot."""

    with tempfile.TemporaryDirectory(prefix="ov-gap-") as tmp:
        src, out = Path(tmp) / "in.wav", Path(tmp) / "out.wav"
        src.write_bytes(wav)
        run = _ffmpeg(
            [
                "-i",
                str(src),
                "-af",
                silence_filter(pause_style),
                "-ac",
                "1",
                "-c:a",
                "pcm_s16le",
                str(out),
            ],
            timeout,
        )
        if run.returncode != 0 or not out.is_file():
            return None
        capped = out.read_bytes()
    decoded = wav_pcm_mono(capped)
    if decoded is None:
        return None
    samples, rate = decoded
    if samples.size < rate * 0.2:
        return None
    return capped


def _biquad(x: np.ndarray, b0: float, b1: float, b2: float, a1: float, a2: float) -> np.ndarray:
    try:
        from scipy.signal import sosfilt  # type: ignore

        sos = np.array([[b0, b1, b2, 1.0, a1, a2]], dtype=np.float64)
        return sosfilt(sos, x).astype(np.float32)
    except ImportError:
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


def loudness_gain_db(wav: bytes, target_lufs: float = FAST_TARGET_LUFS) -> float:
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


def fast_encode_af(gain_db: float, true_peak_db: float = FAST_TARGET_TP) -> str:
    limit = 10 ** (float(true_peak_db) / 20)
    return (
        f"volume={gain_db:.3f}dB,"
        f"alimiter=limit={limit:.5f}:attack=5:release=50:level=false"
    )


def fast_encode_mp3(wav: bytes, timeout: float = 60.0) -> bytes | None:
    gain_db = loudness_gain_db(wav)
    with tempfile.TemporaryDirectory(prefix="ov-fast-") as tmp:
        src, out = Path(tmp) / "in.wav", Path(tmp) / "out.mp3"
        src.write_bytes(wav)
        run = _ffmpeg(
            [
                "-i",
                str(src),
                "-ac",
                "1",
                "-af",
                fast_encode_af(gain_db),
                "-ar",
                str(DELIVERY_SAMPLE_RATE),
                "-c:a",
                "libmp3lame",
                "-b:a",
                DELIVERY_BITRATE,
                "-reservoir",
                "0",
                "-write_xing",
                "0",
                str(out),
            ],
            timeout,
        )
        if run.returncode != 0 or not out.is_file():
            return None
        data = out.read_bytes()
    if len(data) < 128:
        return None
    return data


def plain_mp3(wav: bytes, timeout: float = 60.0) -> bytes | None:
    """Fallback encode matching the previous container MP3 (no loudness pass)."""

    run = _ffmpeg(
        [
            "-i",
            "pipe:0",
            "-codec:a",
            "libmp3lame",
            "-b:a",
            DELIVERY_BITRATE,
            "-f",
            "mp3",
            "pipe:1",
        ],
        timeout,
        stdin=wav,
    )
    if run.returncode != 0 or not run.stdout:
        return None
    return run.stdout


def wav_duration_s(wav: bytes) -> float:
    decoded = wav_pcm_mono(wav)
    if decoded is None:
        return 0.0
    samples, rate = decoded
    if rate <= 0:
        return 0.0
    return float(samples.size) / float(rate)


def deliver_pcm(
    samples: Any,
    sample_rate: int,
    pause_style: str | None = None,
) -> dict[str, Any]:
    """Pause-cap raw PCM and encode one delivery MP3.

    ``pauses_capped`` and ``premastered`` are set only when that step
    succeeded, so an older client or a failed ffmpeg pass still gets audio
    the take-home worker can finish.
    """

    wav = pcm_to_wav_bytes(np.asarray(samples, dtype=np.float32), int(sample_rate))
    pauses_capped = False
    capped = cap_pauses_wav(wav, pause_style)
    if capped is not None:
        wav = capped
        pauses_capped = True
    duration_s = wav_duration_s(wav)
    premastered = False
    mp3 = fast_encode_mp3(wav)
    if mp3 is not None:
        premastered = True
    else:
        mp3 = plain_mp3(wav)
    if not mp3:
        raise RuntimeError("mp3 encode failed")
    duration_ms = int(round(duration_s * 1000.0))
    return {
        "mp3": mp3,
        "duration_s": round(duration_s, 3),
        "duration_ms": duration_ms,
        "pauses_capped": pauses_capped,
        "premastered": premastered,
    }
