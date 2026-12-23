"""Offline checks for OmniVoice snapshot warmup, restore warm, and pace cache.

No GPU and no live Modal. The worker is imported against the Modal stub.
"""

from __future__ import annotations

import base64
import importlib.util
import io
import sys
import types
import wave
from pathlib import Path

import numpy as np
import pytest

from omnivoice_delivery import PromptLru, prompt_cache_key

MODAL_DIR = Path(__file__).resolve().parent
RATE = 24000


def _ensure_modal_image():
    """A sibling file may replace ``sys.modules['modal']`` with a thinner stub."""
    modal = sys.modules.get("modal")
    image = getattr(modal, "Image", None) if modal is not None else None
    if (
        modal is not None
        and hasattr(modal, "App")
        and image is not None
        and hasattr(image, "debian_slim")
        and hasattr(modal, "Secret")
        and hasattr(modal, "concurrent")
    ):
        return None

    class _Image:
        def __getattr__(self, name: str):
            if name.startswith("__"):
                raise AttributeError(name)
            return lambda *a, **k: self

    class _Secret:
        @classmethod
        def from_name(cls, *a, **k):
            return cls()

    stub = types.ModuleType("modal")
    stub.App = lambda *a, **k: types.SimpleNamespace(
        cls=lambda **kw: (lambda obj: obj),
        local_entrypoint=lambda *a, **k: (lambda fn: fn),
    )
    stub.Image = types.SimpleNamespace(
        debian_slim=staticmethod(lambda *a, **k: _Image())
    )
    stub.Secret = _Secret
    stub.enter = lambda *a, **k: (lambda fn: fn)
    stub.method = lambda *a, **k: (lambda fn: fn)
    stub.fastapi_endpoint = lambda *a, **k: (lambda fn: fn)
    stub.concurrent = lambda *a, **k: (lambda fn: fn)
    sys.modules["modal"] = stub
    return modal


def _worker_module(modal_stub):
    if str(MODAL_DIR) not in sys.path:
        sys.path.insert(0, str(MODAL_DIR))
    prior = _ensure_modal_image()
    spec = importlib.util.spec_from_file_location(
        "omnivoice_worker_restore", MODAL_DIR / "omnivoice_worker.py"
    )
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    try:
        spec.loader.exec_module(module)
    finally:
        if prior is not None:
            sys.modules["modal"] = prior
    return module


@pytest.fixture(scope="module")
def worker_mod(modal_stub):
    return _worker_module(modal_stub)


class _Lane:
    def submit(self, fn, timeout):
        return fn()


class _Tokens:
    def __init__(self, n: int = 12) -> None:
        self._n = n

    def size(self, _dim: int) -> int:
        return self._n


class _Prompt:
    def __init__(self, text: str) -> None:
        self.ref_text = text
        self.ref_audio_tokens = _Tokens()


class _Estimator:
    def __init__(self) -> None:
        self.calls: list[tuple] = []

    def estimate_duration(self, text, ref_text, ref_len, low_threshold=None):
        self.calls.append((text, ref_text, ref_len, low_threshold))
        return 40.0


class _Model:
    def __init__(self) -> None:
        self.sampling_rate = RATE
        self.duration_estimator = _Estimator()
        self.prompt_calls: list[dict] = []
        self.generate_calls: list[dict] = []

        class _Config:
            frame_rate = 25.0
            hop_length = 320

        class _Tokenizer:
            config = _Config()

        self.audio_tokenizer = _Tokenizer()

    def create_voice_clone_prompt(self, ref_audio, ref_text, preprocess_prompt=True):
        self.prompt_calls.append(
            {
                "ref_text": ref_text,
                "preprocess_prompt": preprocess_prompt,
            }
        )
        return _Prompt(ref_text)

    def generate(self, **kwargs):
        self.generate_calls.append(kwargs)
        rows = kwargs.get("text") or ["Hi"]
        return [np.zeros(RATE // 5, dtype=np.float32) for _ in rows]


def _wav_bytes(seconds: float = 0.25) -> bytes:
    samples = (0.1 * np.sin(2 * np.pi * 180 * np.arange(int(RATE * seconds)) / RATE)).astype(
        np.float32
    )
    pcm = (np.clip(samples, -1.0, 1.0) * 32767.0).astype(np.int16)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(RATE)
        handle.writeframes(pcm.tobytes())
    return buf.getvalue()


def _pace_body(clip: bytes, sample: bytes) -> dict:
    return {
        "pace": True,
        "reference_audio_base64": base64.b64encode(clip).decode("ascii"),
        "reference_transcript": "first sentence.",
        "sample_audio_base64": base64.b64encode(sample).decode("ascii"),
        "sample_transcript": "first sentence. and the rest of the sample.",
    }


def _render_body(clip: bytes) -> dict:
    return {
        "reference_audio_base64": base64.b64encode(clip).decode("ascii"),
        "reference_transcript": "first sentence.",
        "items": [{"key": "s0", "text": "A short sentence."}],
    }


def _install_fake_torch(monkeypatch) -> None:
    torch = types.ModuleType("torch")
    torch.manual_seed = lambda seed: None
    torch.cuda = types.SimpleNamespace(
        is_available=lambda: False,
        manual_seed_all=lambda seed: None,
    )
    monkeypatch.setitem(sys.modules, "torch", torch)


def _ready_worker(worker_mod, model: _Model | None = None):
    worker = worker_mod.OmniVoiceWorker.__new__(worker_mod.OmniVoiceWorker)
    worker._lane = _Lane()
    worker.model = model or _Model()
    worker.kernel = "pytorch"
    worker.load_s = 1.0
    worker.restore_s = 0.0
    worker.restore_warm_s = 0.0
    worker.boot = "created"
    worker._prompt_cache = PromptLru()
    return worker


def test_pace_stores_the_clip_prompt_under_the_render_cache_key(worker_mod, monkeypatch):
    clip = _wav_bytes()
    sample = _wav_bytes(0.4)
    model = _Model()
    worker = _ready_worker(worker_mod, model)
    _install_fake_torch(monkeypatch)
    monkeypatch.setattr(
        worker_mod,
        "_load_reference",
        lambda raw: (np.zeros(RATE // 4, dtype=np.float32), RATE),
    )
    monkeypatch.setattr(
        worker,
        "_preprocessed_prompt_size",
        lambda waveform, sr, transcript: (transcript, 20),
    )

    result = worker._pace(_pace_body(clip, sample))
    assert result["ok"] is True
    key = prompt_cache_key(clip, "first sentence.")
    cached = worker._prompt_cache.get(key)
    assert cached is not None
    assert cached.ref_text == "first sentence."
    assert model.prompt_calls == [
        {"ref_text": "first sentence.", "preprocess_prompt": True}
    ]

    rendered = worker._render(_render_body(clip))
    assert rendered["ok"] is True
    assert len(model.prompt_calls) == 1
    assert worker._prompt_cache.hits >= 1
    assert model.generate_calls[-1]["voice_clone_prompt"] is cached
    assert model.generate_calls[-1]["preprocess_prompt"] is True


def test_restore_warm_keeps_the_synthetic_clip_out_of_the_prompt_cache(
    worker_mod, monkeypatch, capsys
):
    model = _Model()
    worker = _ready_worker(worker_mod, model)
    worker._keep_warmup(
        {
            "wave": np.zeros(RATE // 4, dtype=np.float32),
            "sr": RATE,
            "text": "Hello.",
        }
    )
    monkeypatch.setattr(worker_mod, "_GPU_SNAPSHOT", True)
    monkeypatch.setattr(worker_mod, "_touch_cuda", lambda: None)

    def _no_espeak(*args, **kwargs):
        cmd = args[0] if args else kwargs.get("args")
        if isinstance(cmd, (list, tuple)) and cmd and cmd[0] == "espeak-ng":
            raise AssertionError("restore warm must not call espeak-ng")
        raise AssertionError(f"unexpected subprocess {cmd}")

    monkeypatch.setattr(worker_mod.subprocess, "run", _no_espeak)
    delivered: list[tuple] = []
    monkeypatch.setattr(
        worker_mod,
        "deliver_pcm",
        lambda samples, sample_rate, pause_style=None: delivered.append(
            (int(np.asarray(samples).reshape(-1).size), sample_rate, pause_style)
        )
        or {
            "mp3": b"ID3",
            "duration_s": 0.25,
            "duration_ms": 250,
            "premastered": True,
            "pauses_capped": True,
        },
    )

    worker.open_after_restore()
    assert len(worker._prompt_cache) == 0
    assert worker._prompt_cache.get(prompt_cache_key(b"Hello.", "Hello.")) is None
    assert [call["preprocess_prompt"] for call in model.prompt_calls] == [True]
    assert [call["text"] for call in model.generate_calls] == [["Hi"], ["Hi"]]
    assert delivered == [(RATE // 4, RATE, "normal")]
    log = capsys.readouterr().out
    assert "restore_warm_s=" in log
    assert worker_mod.is_warm_request({"warm": True}) is True
    source = (MODAL_DIR / "omnivoice_worker.py").read_text(encoding="utf-8")
    warm_branch = source[
        source.index("if is_warm_request(body):") : source.index("try:\n            if is_pace_request")
    ]
    assert "return {\"ok\": True, \"warm\": True" in warm_branch
    assert "generate" not in warm_branch
    assert "_restore_warm" not in warm_branch


def test_restore_warm_failure_logs_and_still_opens(worker_mod, monkeypatch, capsys):
    worker = _ready_worker(worker_mod)
    worker._keep_warmup(
        {
            "wave": np.zeros(RATE // 4, dtype=np.float32),
            "sr": RATE,
            "text": "Hello.",
        }
    )
    monkeypatch.setattr(worker_mod, "_GPU_SNAPSHOT", True)
    monkeypatch.setattr(worker_mod, "_touch_cuda", lambda: None)

    def _boom() -> None:
        raise RuntimeError("warmup graphs missing")

    monkeypatch.setattr(worker, "_restore_warm", _boom)
    worker.open_after_restore()
    assert len(worker._prompt_cache) == 0
    assert "restore warm failed: warmup graphs missing" in capsys.readouterr().out


def test_cpu_snapshot_restore_still_warms_without_caching_the_clip(
    worker_mod, monkeypatch
):
    model = _Model()
    worker = _ready_worker(worker_mod, model)
    kept = {
        "wave": np.zeros(RATE // 4, dtype=np.float32),
        "sr": RATE,
        "text": "Hello.",
    }
    monkeypatch.setattr(worker_mod, "_GPU_SNAPSHOT", False)
    monkeypatch.setattr(
        worker_mod,
        "_move_to_gpu",
        lambda current: (current, "pytorch", kept),
    )
    monkeypatch.setattr(
        worker_mod,
        "deliver_pcm",
        lambda samples, sample_rate, pause_style=None: {
            "mp3": b"ID3",
            "duration_s": 0.25,
            "duration_ms": 250,
            "premastered": True,
            "pauses_capped": True,
        },
    )

    worker.open_after_restore()
    assert worker.kernel == "pytorch"
    assert worker._warmup_text == "Hello."
    assert len(worker._prompt_cache) == 0
    assert model.generate_calls
    assert all(call["preprocess_prompt"] is True for call in model.generate_calls)


def test_warmup_graphs_uses_production_preprocess_and_pages_delivery(
    worker_mod, monkeypatch
):
    model = _Model()
    wave = np.zeros(RATE // 4, dtype=np.float32)
    monkeypatch.setattr(
        worker_mod, "_warmup_reference", lambda: (wave, RATE, "Hello.")
    )
    delivered: list[int] = []
    monkeypatch.setattr(
        worker_mod,
        "deliver_pcm",
        lambda samples, sample_rate, pause_style=None: delivered.append(sample_rate)
        or {
            "mp3": b"ID3",
            "duration_s": 0.2,
            "duration_ms": 200,
            "premastered": True,
            "pauses_capped": True,
        },
    )

    kept = worker_mod._warmup_graphs(model)
    assert kept["text"] == "Hello."
    assert kept["sr"] == RATE
    assert model.prompt_calls == [{"ref_text": "Hello.", "preprocess_prompt": True}]
    assert model.generate_calls[0]["preprocess_prompt"] is True
    assert model.duration_estimator.calls
    assert delivered == [RATE]


def test_bake_snapshot_modules_imports_the_first_book_paths(worker_mod, monkeypatch):
    scipy = types.ModuleType("scipy")
    signal = types.ModuleType("scipy.signal")
    scipy.signal = signal
    torchaudio = types.ModuleType("torchaudio")
    omnivoice = types.ModuleType("omnivoice")
    utils = types.ModuleType("omnivoice.utils")
    audio = types.ModuleType("omnivoice.utils.audio")
    text = types.ModuleType("omnivoice.utils.text")
    audio.remove_silence = lambda *a, **k: None
    text.add_punctuation = lambda value: value
    monkeypatch.setitem(sys.modules, "scipy", scipy)
    monkeypatch.setitem(sys.modules, "scipy.signal", signal)
    monkeypatch.setitem(sys.modules, "torchaudio", torchaudio)
    monkeypatch.setitem(sys.modules, "omnivoice", omnivoice)
    monkeypatch.setitem(sys.modules, "omnivoice.utils", utils)
    monkeypatch.setitem(sys.modules, "omnivoice.utils.audio", audio)
    monkeypatch.setitem(sys.modules, "omnivoice.utils.text", text)

    worker_mod._bake_snapshot_modules()
    source = (MODAL_DIR / "omnivoice_worker.py").read_text(encoding="utf-8")
    load = source[source.index("    def load(self)") : source.index("    def open_after_restore")]
    assert "_bake_snapshot_modules()" in load
