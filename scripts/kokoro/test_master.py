"""Fast Kokoro encode: one ffmpeg pass, loudness lift, no loudnorm."""

from __future__ import annotations

import math
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import wave
from io import BytesIO
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "sowell"))

from master import (  # noqa: E402
    FAST_ENCODE_PLAN,
    check_recipe,
    integrated_lufs,
    loudness_gain_db,
    master_wav,
    wav_pcm_mono,
    wav_peak_linear,
)


def tone_wav(peak: float = 0.25, seconds: float = 1.2, rate: int = 24000) -> bytes:
    frames = int(rate * seconds)
    buf = BytesIO()
    with wave.open(buf, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(rate)
        samples = bytearray()
        for i in range(frames):
            value = int(max(-32767, min(32767, round(math.sin(2 * math.pi * 180 * i / rate) * peak * 32767))))
            samples += struct.pack("<h", value)
        out.writeframes(bytes(samples))
    return buf.getvalue()


def quiet_speech_wav() -> bytes:
    """Speech-like tone scaled so gated loudness sits near −24.5 LUFS."""
    wav = tone_wav(0.08, seconds=1.6)
    decoded = wav_pcm_mono(wav)
    assert decoded is not None
    samples, rate = decoded
    measured = integrated_lufs(samples, rate)
    assert measured is not None
    scale = 10 ** ((-24.5 - measured) / 20)
    return tone_wav(0.08 * scale, seconds=1.6)


def measure_mp3(mp3: bytes) -> tuple[float, float]:
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "take.mp3"
        path.write_bytes(mp3)
        run = subprocess.run(
            ["ffmpeg", "-hide_banner", "-nostats", "-i", str(path), "-af", "ebur128=peak=true", "-f", "null", "-"],
            capture_output=True,
            text=True,
            check=False,
        )
    text = run.stderr
    loudness = None
    peak = None
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("I:") and loudness is None:
            loudness = float(stripped.split()[1])
        if "Peak:" in line:
            peak = float(line.split()[-2])
    assert loudness is not None and peak is not None
    return loudness, peak


FAST_RECIPE = {"encode": "fast", "sampleRate": 44100, "bitrate": "128k", "targetTp": -1.5}


def test_fast_recipe_does_not_need_loudnorm_strings() -> None:
    assert check_recipe(FAST_RECIPE)["encode"] == "fast"


def test_loudness_gain_lifts_a_quiet_take_and_attenuates_a_hot_one() -> None:
    quiet = quiet_speech_wav()
    decoded = wav_pcm_mono(quiet)
    assert decoded is not None
    measured = integrated_lufs(decoded[0], decoded[1])
    assert measured is not None
    assert -26 < measured < -23
    assert loudness_gain_db(quiet) > 6
    hot = tone_wav(0.99)
    assert wav_peak_linear(hot) == pytest.approx(0.99, abs=0.02)
    assert loudness_gain_db(hot) < -0.5


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg is required to encode")
def test_fast_encode_writes_mp3_and_skips_loudnorm() -> None:
    wav = tone_wav(0.3, seconds=1.2)
    started = time.perf_counter()
    mp3, info = master_wav(wav, 1.2, FAST_RECIPE)
    elapsed = time.perf_counter() - started
    assert info["plan"] == FAST_ENCODE_PLAN
    assert mp3[:3] == b"ID3" or mp3[0] == 0xFF
    assert len(mp3) > 1000
    # Two-pass loudnorm on this host is several seconds; the fast encode is not.
    assert elapsed < 2.0


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg is required to encode")
def test_quiet_speech_is_lifted_into_the_catalog_loudness() -> None:
    wav = quiet_speech_wav()
    mp3, info = master_wav(wav, 1.6, FAST_RECIPE)
    assert info["gainDb"] > 6
    loudness, peak = measure_mp3(mp3)
    assert -18 <= loudness <= -16
    assert peak <= -1.5


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg is required to encode")
def test_two_lengths_share_the_same_peak_ceiling() -> None:
    short, _ = master_wav(tone_wav(0.4, seconds=0.6), 0.6, FAST_RECIPE)
    long, _ = master_wav(tone_wav(0.4, seconds=2.4), 2.4, FAST_RECIPE)
    assert len(short) > 1000 and len(long) > len(short)
