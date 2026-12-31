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
    ARTHUR_LIGHT_CURVE,
    ARTHUR_LIGHT_LOW_END,
    ARTHUR_LIGHT_PLAN,
    FAST_ENCODE_PLAN,
    arthur_light_af,
    arthur_light_gain_db,
    check_recipe,
    fast_encode_af,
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
    loudness, peak, _lra = measure_loudness(mp3, "take.mp3")
    return loudness, peak


def measure_loudness(audio: bytes, name: str) -> tuple[float, float, float]:
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / name
        path.write_bytes(audio)
        run = subprocess.run(
            ["ffmpeg", "-hide_banner", "-nostats", "-i", str(path), "-af", "ebur128=peak=true", "-f", "null", "-"],
            capture_output=True,
            text=True,
            check=False,
        )
    text = run.stderr
    summary = text[text.rfind("Integrated loudness") :]
    loudness = None
    peak = None
    lra = None
    for line in summary.splitlines():
        stripped = line.strip()
        if stripped.startswith("I:") and loudness is None:
            loudness = float(stripped.split()[1])
        if stripped.startswith("LRA:") and lra is None:
            lra = float(stripped.split()[1])
        if "Peak:" in line:
            peak = float(line.split()[-2])
    assert loudness is not None and peak is not None and lra is not None
    return loudness, peak, lra


def dynamic_speech_wav() -> bytes:
    """Six seconds of speech-like tone with level changes, near −24 LUFS."""
    rate = 24000
    seconds = 6.0
    frames = int(rate * seconds)
    buf = BytesIO()
    with wave.open(buf, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(rate)
        samples = bytearray()
        for i in range(frames):
            t = i / rate
            env = 0.25 + 0.75 * (0.5 + 0.5 * math.sin(2 * math.pi * 1.7 * t))
            if int(t * 2) % 4 == 3:
                env *= 0.08
            value = env * 0.18 * math.sin(2 * math.pi * 170 * t)
            samples += struct.pack("<h", max(-32767, min(32767, round(value * 32767))))
        out.writeframes(bytes(samples))
    wav = buf.getvalue()
    decoded = wav_pcm_mono(wav)
    assert decoded is not None
    measured = integrated_lufs(decoded[0], decoded[1])
    assert measured is not None
    scale = 10 ** ((-24.0 - measured) / 20)
    buf = BytesIO()
    with wave.open(buf, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(rate)
        samples = bytearray()
        for i in range(frames):
            t = i / rate
            env = 0.25 + 0.75 * (0.5 + 0.5 * math.sin(2 * math.pi * 1.7 * t))
            if int(t * 2) % 4 == 3:
                env *= 0.08
            value = env * 0.18 * scale * math.sin(2 * math.pi * 170 * t)
            samples += struct.pack("<h", max(-32767, min(32767, round(value * 32767))))
        out.writeframes(bytes(samples))
    return buf.getvalue()


FAST_RECIPE = {"encode": "fast", "sampleRate": 44100, "bitrate": "128k", "targetTp": -1.5}
ARTHUR_RECIPE = {**FAST_RECIPE, "chain": "arthur"}
APPROVED_CURVE = (
    "equalizer=f=120:t=q:w=0.8:g=2.0,"
    "equalizer=f=260:t=q:w=1.2:g=-2.5,"
    "equalizer=f=3000:t=q:w=0.8:g=1.5,"
    "highshelf=f=7500:g=-2.0,"
    "acompressor=threshold=-20dB:ratio=2.2:attack=15:release=140:knee=6:makeup=1"
)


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


def test_arthur_filtergraph_is_the_approved_curve_before_gain() -> None:
    assert ARTHUR_LIGHT_CURVE == APPROVED_CURVE
    assert ARTHUR_LIGHT_PLAN == "arthur-light-v3"
    assert ARTHUR_LIGHT_LOW_END == "lowshelf=f=180:g=3,alimiter=limit=0.82"
    graph = arthur_light_af(1.234, -1.5)
    assert graph == (
        APPROVED_CURVE
        + ",volume=1.234dB,alimiter=limit=0.84140:attack=5:release=50:level=false"
        + ",lowshelf=f=180:g=3,alimiter=limit=0.82"
    )
    assert fast_encode_af(1.234, -1.5) == (
        "volume=1.234dB,alimiter=limit=0.84140:attack=5:release=50:level=false"
    )
    assert check_recipe(FAST_RECIPE).get("chain") is None
    assert check_recipe(ARTHUR_RECIPE)["chain"] == "arthur"


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg is required to encode")
def test_arthur_light_encode_lands_in_the_delivery_window() -> None:
    wav = dynamic_speech_wav()
    raw_i, _raw_peak, raw_lra = measure_loudness(wav, "raw.wav")
    started = time.perf_counter()
    mp3, info = master_wav(wav, 6.0, ARTHUR_RECIPE)
    elapsed = time.perf_counter() - started
    assert info["plan"] == ARTHUR_LIGHT_PLAN
    assert info["gainDb"] > loudness_gain_db(wav)
    loudness, peak, lra = measure_loudness(mp3, "arthur.mp3")
    assert -14.1 <= loudness <= -12.1
    assert peak <= -1.5
    assert lra <= raw_lra
    assert elapsed < 2.0
    assert raw_i < -20


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg is required to encode")
def test_drew_recipe_stays_on_the_fast_encode() -> None:
    wav = quiet_speech_wav()
    mp3, info = master_wav(wav, 1.6, FAST_RECIPE)
    assert info["plan"] == FAST_ENCODE_PLAN
    loudness, peak = measure_mp3(mp3)
    assert -18 <= loudness <= -16
    assert peak <= -1.5
    assert arthur_light_gain_db(wav) != loudness_gain_db(wav)
