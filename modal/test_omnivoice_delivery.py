"""Offline checks for OmniVoice pause-cap, fast-encode, and the prompt LRU."""

from __future__ import annotations

import io
import math
import wave
from pathlib import Path

import numpy as np

from omnivoice_delivery import (
    EDGE_DB,
    EDGE_LEAD_SEC,
    EDGE_TAIL_SEC,
    PROMPT_CACHE_SIZE,
    PromptLru,
    SILENCE_DB,
    _k_weight,
    _k_weight_lists,
    cap_pauses_wav,
    deliver_pcm,
    pause_keep_sec,
    pcm_to_wav_bytes,
    prompt_cache_key,
    silence_filter,
    wav_duration_s,
    wav_pcm_mono,
)


def _tone(parts: list[tuple[float, float]], rate: int = 24000) -> np.ndarray:
    chunks: list[np.ndarray] = []
    for seconds, hz in parts:
        count = int(round(seconds * rate))
        t = np.arange(count, dtype=np.float32) / float(rate)
        if hz <= 0:
            chunks.append(np.zeros(count, dtype=np.float32))
        else:
            chunks.append((0.2 * np.sin(2 * np.pi * hz * t)).astype(np.float32))
    return np.concatenate(chunks) if chunks else np.zeros(0, dtype=np.float32)


def _db_tone(seconds: float, hz: float, db: float, rate: int = 24000) -> np.ndarray:
    count = int(round(seconds * rate))
    if hz <= 0:
        return np.zeros(count, dtype=np.float32)
    t = np.arange(count, dtype=np.float32) / float(rate)
    peak = (10 ** (db / 20.0)) * math.sqrt(2.0)
    return (peak * np.sin(2 * np.pi * hz * t)).astype(np.float32)


def _rms_db(samples: np.ndarray) -> float:
    if samples.size == 0:
        return -999.0
    rms = float(np.sqrt(np.mean(np.square(samples.astype(np.float64)))))
    if rms <= 0:
        return -999.0
    return 20.0 * math.log10(rms)


def test_silence_filter_matches_the_typescript_keep():
    assert pause_keep_sec(None) == 0.65
    assert pause_keep_sec("normal") == 0.65
    assert pause_keep_sec("sparse") == 0.5
    graph = silence_filter("normal")
    assert "stop_duration=0.65" in graph
    assert "stop_duration=0.5" in silence_filter("sparse")
    assert f"stop_threshold={SILENCE_DB}" in graph
    assert f"start_threshold={EDGE_DB}" in graph
    assert f"start_silence={EDGE_LEAD_SEC}" in graph
    assert f"start_silence={EDGE_TAIL_SEC}" in graph
    assert "start_threshold=-40dB" not in graph
    assert "detection=rms" in graph
    ts = (Path(__file__).resolve().parents[1] / "src/lib/tts/omnivoice-silence.ts").read_text()
    assert 'OMNIVOICE_EDGE_DB = "-55dB"' in ts
    assert "OMNIVOICE_EDGE_LEAD_SEC = 0.05" in ts
    assert "OMNIVOICE_EDGE_TAIL_SEC = 0.2" in ts
    assert 'const SILENCE_DB = "-40dB"' in ts


def test_pause_cap_shortens_a_long_gap_and_drops_silent_ends():
    samples = _tone(
        [
            (1.5, 0),
            (0.45, 220),
            (2.4, 0),
            (0.45, 330),
            (1.2, 0),
        ]
    )
    wav = pcm_to_wav_bytes(samples, 24000)
    capped = cap_pauses_wav(wav, "normal")
    assert capped is not None
    duration = wav_duration_s(capped)
    # 50 ms lead + 0.45 + 0.65 cap + 0.45 + 200 ms release.
    assert 1.5 < duration < 2.1


def test_pause_cap_keeps_a_soft_onset_and_a_decay_tail():
    onset = np.concatenate(
        [
            _db_tone(0.4, 0, -120),
            _db_tone(0.12, 220, -45),
            _db_tone(0.40, 220, -18),
        ]
    )
    onset_wav = cap_pauses_wav(pcm_to_wav_bytes(onset, 24000), "normal")
    assert onset_wav is not None
    onset_pcm = wav_pcm_mono(onset_wav)
    assert onset_pcm is not None
    onset_samples, rate = onset_pcm
    # 50 ms lead + 0.12 s breath + 0.40 s speech. The old −40 dB gate
    # dropped the breath and left about 0.40 s.
    assert wav_duration_s(onset_wav) > 0.52
    breath = onset_samples[int(0.06 * rate) : int(0.14 * rate)]
    assert -50.0 < _rms_db(breath) < -40.0

    decay = np.concatenate(
        [
            _db_tone(0.35, 220, -18),
            _db_tone(0.08, 220, -45),
            _db_tone(0.08, 220, -52),
            _db_tone(0.08, 220, -58),
            _db_tone(0.60, 0, -120),
        ]
    )
    decay_wav = cap_pauses_wav(pcm_to_wav_bytes(decay, 24000), "normal")
    assert decay_wav is not None
    decay_pcm = wav_pcm_mono(decay_wav)
    assert decay_pcm is not None
    decay_samples, rate = decay_pcm
    # Speech plus the −45 to −58 dB decay. The old gate kept only the
    # −18 dB body, about 0.35 s.
    assert wav_duration_s(decay_wav) > 0.55
    tail = decay_samples[int(0.40 * rate) : int(0.52 * rate)]
    assert _rms_db(tail) < -40.0
    assert _rms_db(tail) > -62.0


def test_deliver_pcm_sets_premastered_flags_and_post_cap_duration():
    samples = _tone([(0.3, 0), (1.2, 440), (0.3, 0)], rate=24000)
    delivered = deliver_pcm(samples, 24000, "normal")
    assert delivered["pauses_capped"] is True
    assert delivered["premastered"] is True
    assert delivered["duration_s"] > 0.8
    assert delivered["duration_ms"] == int(round(delivered["duration_s"] * 1000))
    mp3 = delivered["mp3"]
    assert mp3[:3] == b"ID3" or (mp3[0] == 0xFF and (mp3[1] & 0xE0) == 0xE0)
    # Delivery encode is 44.1 kHz, not the model's 24 kHz take.
    probe = __import__("subprocess").run(
        [
            "ffprobe",
            "-v",
            "error",
            "-select_streams",
            "a:0",
            "-show_entries",
            "stream=sample_rate",
            "-of",
            "default=nw=1:nk=1",
            "pipe:0",
        ],
        input=mp3,
        capture_output=True,
        check=False,
    )
    if probe.returncode == 0 and probe.stdout.strip():
        assert probe.stdout.decode().strip() == "44100"


def test_prompt_lru_hits_and_evicts():
    cache = PromptLru(PROMPT_CACHE_SIZE)
    keys = [prompt_cache_key(f"ref-{i}".encode(), f"text-{i}") for i in range(PROMPT_CACHE_SIZE + 1)]
    for i, key in enumerate(keys[:-1]):
        assert cache.get(key) is None
        cache.put(key, f"prompt-{i}")
    assert cache.get(keys[0]) == "prompt-0"
    cache.put(keys[-1], "prompt-last")
    assert len(cache) == PROMPT_CACHE_SIZE
    # keys[1] was the oldest unused after keys[0] was touched.
    assert cache.get(keys[1]) is None
    assert cache.get(keys[0]) == "prompt-0"
    assert cache.get(keys[-1]) == "prompt-last"
    same = prompt_cache_key(b"abc", "hello")
    assert same == prompt_cache_key(b"abc", "hello")
    assert same != prompt_cache_key(b"abd", "hello")
    assert same != prompt_cache_key(b"abc", "hello!")


def test_fused_k_weight_matches_the_two_pass_filter():
    samples = _tone([(1.2, 440), (0.4, 0), (0.8, 330)], rate=24000)
    fused = _k_weight_lists(samples, 24000)
    two_pass = _k_weight(samples, 24000)
    assert fused.shape == two_pass.shape
    assert float(np.max(np.abs(fused.astype(np.float64) - two_pass.astype(np.float64)))) < 1e-4


def test_plain_wav_roundtrip_duration():
    samples = _tone([(1.0, 330)], rate=16000)
    wav = pcm_to_wav_bytes(samples, 16000)
    with wave.open(io.BytesIO(wav), "rb") as handle:
        assert handle.getframerate() == 16000
        assert handle.getnchannels() == 1
    assert abs(wav_duration_s(wav) - 1.0) < 0.01
