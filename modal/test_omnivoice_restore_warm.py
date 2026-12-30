"""Offline checks for OmniVoice snapshot warmup, restore warm, and pace cache.

No GPU and no live Modal. The worker is imported against the Modal stub.
"""

from __future__ import annotations

import base64
import importlib
import importlib.util
import io
import shutil
import subprocess
import sys
import types
import wave
from pathlib import Path

import numpy as np
import pytest

import omnivoice_delivery
from omnivoice_delivery import PromptLru, deliver_pcm, prompt_cache_key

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
        rows = kwargs.get("text") or ["Hello."]
        count = int(RATE * 0.6)
        t = np.arange(count, dtype=np.float32) / float(RATE)
        tone = (0.2 * np.sin(2 * np.pi * 220 * t)).astype(np.float32)
        return [tone.copy() for _ in rows]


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
    kept_sr = 22050
    kept = (
        0.2 * np.sin(2 * np.pi * 180 * np.arange(int(kept_sr * 0.6)) / kept_sr)
    ).astype(np.float32)
    worker._keep_warmup({"wave": kept, "sr": kept_sr, "text": "Hello."})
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
    assert [call["text"] for call in model.generate_calls] == [["Hello."], ["Hello."]]
    assert delivered == [(int(RATE * 0.6), RATE, "normal")]
    log = capsys.readouterr().out
    assert "restore_warm_s=" in log
    assert worker_mod.is_warm_request({"warm": True}) is True
    source = (MODAL_DIR / "omnivoice_worker.py").read_text(encoding="utf-8")
    warm_branch = source[
        source.index("if is_warm_request(body):") : source.index("try:\n            if is_pace_request")
    ]
    assert '"ok": True' in warm_branch
    assert '"warm": True' in warm_branch
    assert "JSONResponse(" in warm_branch
    assert '"restore_ms"' in warm_branch
    assert '"gpu"' in warm_branch
    assert "_modal_headers()" in warm_branch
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


def test_cpu_snapshot_restore_skips_the_second_warm(worker_mod, monkeypatch):
    model = _Model()
    worker = _ready_worker(worker_mod, model)
    kept = {
        "wave": np.zeros(int(RATE * 0.6), dtype=np.float32),
        "sr": RATE,
        "text": "Hello.",
    }
    moved: list[str] = []
    monkeypatch.setattr(worker_mod, "_GPU_SNAPSHOT", False)

    def _move(current):
        moved.append("gpu")
        return current, "pytorch", kept

    monkeypatch.setattr(worker_mod, "_move_to_gpu", _move)
    restore_calls: list[str] = []
    monkeypatch.setattr(worker, "_restore_warm", lambda: restore_calls.append("warm"))

    worker.open_after_restore()
    assert moved == ["gpu"]
    assert restore_calls == []
    assert worker.kernel == "pytorch"
    assert worker._warmup_text == "Hello."
    assert len(worker._prompt_cache) == 0
    assert model.generate_calls == []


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


def test_restore_warm_falls_back_to_the_kept_clip_when_generate_is_short(
    worker_mod, monkeypatch
):
    model = _Model()

    def _short(**kwargs):
        model.generate_calls.append(kwargs)
        return [np.zeros(RATE // 10, dtype=np.float32)]

    model.generate = _short  # type: ignore[method-assign]
    worker = _ready_worker(worker_mod, model)
    kept_sr = 22050
    kept = (
        0.2 * np.sin(2 * np.pi * 180 * np.arange(int(kept_sr * 0.6)) / kept_sr)
    ).astype(np.float32)
    worker._keep_warmup({"wave": kept, "sr": kept_sr, "text": "Hello."})
    delivered: list[tuple[int, int]] = []
    monkeypatch.setattr(
        worker_mod,
        "deliver_pcm",
        lambda samples, sample_rate, pause_style=None: delivered.append(
            (int(np.asarray(samples).reshape(-1).size), int(sample_rate))
        )
        or {
            "mp3": b"ID3",
            "duration_s": 0.6,
            "duration_ms": 600,
            "premastered": True,
            "pauses_capped": True,
        },
    )

    worker._restore_warm()
    assert [call["text"] for call in model.generate_calls] == [["Hello."], ["Hello."]]
    assert len(delivered) == 1
    samples, sample_rate = delivered[0]
    assert sample_rate == RATE
    assert samples >= int(RATE * 0.4)


def test_deliver_pcm_warmup_runs_ffmpeg_and_sosfilt_when_available(monkeypatch):
    if shutil.which("ffmpeg") is None:
        pytest.skip("ffmpeg is not on PATH")

    rate = 24000
    seconds = 0.6
    t = np.arange(int(rate * seconds), dtype=np.float32) / float(rate)
    samples = (0.2 * np.sin(2 * np.pi * 220 * t)).astype(np.float32)

    ffmpeg_calls: list[object] = []
    real_run = subprocess.run

    def _run(cmd, *args, **kwargs):
        head = cmd[0] if isinstance(cmd, (list, tuple)) and cmd else cmd
        if isinstance(head, str) and head.endswith("ffmpeg"):
            ffmpeg_calls.append(cmd)
        return real_run(cmd, *args, **kwargs)

    monkeypatch.setattr(omnivoice_delivery.subprocess, "run", _run)

    sosfilt_calls: list[int] = []
    try:
        import scipy.signal as signal
    except ImportError:
        signal = None
    if signal is not None:
        real_sosfilt = signal.sosfilt

        def _sosfilt(*args, **kwargs):
            sosfilt_calls.append(1)
            return real_sosfilt(*args, **kwargs)

        monkeypatch.setattr(signal, "sosfilt", _sosfilt)

    delivered = deliver_pcm(samples, rate, "normal")
    assert delivered["pauses_capped"] is True
    assert delivered["premastered"] is True
    assert delivered["duration_s"] >= 0.4
    assert ffmpeg_calls
    if signal is not None:
        assert sosfilt_calls


def test_bake_snapshot_modules_imports_the_first_book_paths(worker_mod):
    source = (MODAL_DIR / "omnivoice_worker.py").read_text(encoding="utf-8")
    load = source[source.index("    def load(self)") : source.index("    def open_after_restore")]
    assert "_bake_snapshot_modules()" in load
    expected = {
        "scipy.signal": "import scipy.signal",
        "torchaudio": "import torchaudio",
        "omnivoice.utils.audio": "from omnivoice.utils.audio import remove_silence",
        "omnivoice.utils.text": "from omnivoice.utils.text import add_punctuation",
    }
    for statement in expected.values():
        assert statement in source

    imported: dict[str, object] = {}
    missing: list[str] = []
    for name in expected:
        try:
            imported[name] = importlib.import_module(name)
        except ImportError:
            missing.append(name)

    for name, module in imported.items():
        assert module is not None
        assert sys.modules[name] is module

    if missing:
        return

    worker_mod._bake_snapshot_modules()
    for name in expected:
        assert name in sys.modules
    assert hasattr(sys.modules["omnivoice.utils.audio"], "remove_silence")
    assert hasattr(sys.modules["omnivoice.utils.text"], "add_punctuation")
