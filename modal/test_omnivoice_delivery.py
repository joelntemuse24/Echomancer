"""Offline checks for OmniVoice pause-cap, fast-encode, and the prompt LRU."""

from __future__ import annotations

import io
import wave

import numpy as np

from omnivoice_delivery import (
    PROMPT_CACHE_SIZE,
    PromptLru,
    _k_weight,
    _k_weight_lists,
    cap_pauses_wav,
    deliver_pcm,
    pause_keep_sec,
    pcm_to_wav_bytes,
    prompt_cache_key,
    silence_filter,
    wav_duration_s,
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


def test_silence_filter_matches_the_typescript_keep():
    assert pause_keep_sec(None) == 0.65
    assert pause_keep_sec("normal") == 0.65
    assert pause_keep_sec("sparse") == 0.5
    assert "stop_duration=0.65" in silence_filter("normal")
    assert "stop_duration=0.5" in silence_filter("sparse")
    assert "stop_threshold=-40dB" in silence_filter()
    assert "detection=rms" in silence_filter()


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
    assert 1.2 < duration < 2.1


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
