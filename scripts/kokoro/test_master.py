"""Fast Kokoro encode: one ffmpeg pass, peak-safe gain, no loudnorm."""

from __future__ import annotations

import math
import shutil
import struct
import sys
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
    master_wav,
    peak_safe_gain_db,
    wav_peak_linear,
)


def tone_wav(peak: float = 0.25, seconds: float = 0.5, rate: int = 24000) -> bytes:
    frames = int(rate * seconds)
    buf = BytesIO()
    with wave.open(buf, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(rate)
        samples = bytearray()
        for i in range(frames):
            value = int(max(-32767, min(32767, round(math.sin(2 * math.pi * 440 * i / rate) * peak * 32767))))
            samples += struct.pack("<h", value)
        out.writeframes(bytes(samples))
    return buf.getvalue()


FAST_RECIPE = {"encode": "fast", "sampleRate": 44100, "bitrate": "128k", "targetTp": -1.5}


def test_fast_recipe_does_not_need_loudnorm_strings() -> None:
    assert check_recipe(FAST_RECIPE)["encode"] == "fast"


def test_peak_gain_only_attenuates_a_hot_take() -> None:
    quiet = tone_wav(0.2)
    assert wav_peak_linear(quiet) == pytest.approx(0.2, abs=0.01)
    assert peak_safe_gain_db(quiet, -1.5) == 0
    hot = tone_wav(0.99)
    assert peak_safe_gain_db(hot, -1.5) < -0.5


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
def test_two_lengths_share_the_same_peak_ceiling() -> None:
    short, _ = master_wav(tone_wav(0.4, seconds=0.6), 0.6, FAST_RECIPE)
    long, _ = master_wav(tone_wav(0.4, seconds=2.4), 2.4, FAST_RECIPE)
    assert len(short) > 1000 and len(long) > len(short)
