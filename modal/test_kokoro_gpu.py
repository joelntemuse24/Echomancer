"""The Kokoro L4 class on `echomancer-sowell`.

A second class on the same app, serving the same contract as `Speaker`. The
audio has to be identical, so these tests pin the things that would change it:
fp32 only (fp16 produced non-finite audio), the same voice/pronunciation
headers, the same mastering bundle, and a short idle so an unused GPU costs
nothing.

The tests read the app source. They do not import Modal, torch, or kokoro.
"""

from __future__ import annotations

import hashlib
import importlib.util
import os
import re
import sys
import tempfile
import threading
import types
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]


def worker() -> str:
    return (ROOT / "modal" / "kokoro_gpu_worker.py").read_text()


def gpu_class_block() -> str:
    """The class body, from `class GpuSpeaker` to the end of the file."""
    text = worker()
    return text[text.index("class GpuSpeaker") :]


def test_the_l4_class_serves_the_cpu_fleet_contract() -> None:
    text = worker()
    # Its own app, on the CPU fleet's image, because `echomancer-sowell` is
    # CPU-only by construction (see `test_sowell_image.py`).
    assert 'app = modal.App(APP_NAME)' in text
    assert '"echomancer-kokoro-gpu"' in text
    assert "workers" in text and "sowell" in text and "Dockerfile" in text
    block = gpu_class_block()
    # Same bearer check as the CPU class.
    assert "if not _authorized(request):" in block
    # Same voice cap and voice allowlist.
    assert "len(text) > MAX_CHARS" in block
    assert "canonical_kokoro_voice" in block
    # Same voice, speed, runtime, and pronunciation headers so checked
    # synthesis accepts takes interchangeably with the CPU torch fleet.
    assert 'headers["x-kokoro-voice"] = str(report.get("voice") or voice)' in block
    assert 'headers["x-kokoro-speed"] = str(report.get("speed") or 1.0)' in block
    assert 'headers["x-kokoro-runtime"] = "torch"' in block
    assert 'headers["x-kokoro-engine"] = "gpu"' in block
    assert 'headers["x-kokoro-pronunciation"] = PRONUNCIATION_ID' in block
    assert 'headers["x-kokoro-arthur-prosody"] = str(report["arthurProsody"])' in block
    assert 'headers["x-kokoro-arthur-weights"] = str(report["arthurWeights"])' in block
    arthur = (Path(__file__).resolve().parents[1] / "scripts" / "sowell" / "arthur.py").read_text()
    assert 'ARTHUR_TRACK8_PROSODY = "track8p"' in arthur
    assert "ARTHUR_TRACK8_FULL_STOP_BOOST = 2.00" in arthur
    assert "ARTHUR_TRACK8_PUNCT_BOOST = 1.40" in arthur
    assert "ARTHUR_TRACK8_SPEED_SCALE = 1.06" in arthur
    # Same mastered bundle, so the app's mastering path is unchanged.
    assert "KOKORO_BUNDLE_CONTENT_TYPE" in block
    assert "master_wav" in block


def test_fp16_is_refused_at_the_source() -> None:
    text = worker()
    # The deploy env pins fp32 and nothing can override it.
    assert '"KOKORO_GPU_DTYPE": "float32"' in text
    block = gpu_class_block()
    # The class refuses to boot with anything else, rather than producing
    # non-finite audio and letting the app drop every section.
    assert 'if os.environ.get("KOKORO_GPU_DTYPE", "float32").strip() != "float32":' in block
    assert "Kokoro on the L4 runs fp32 only" in block


def test_the_l4_uses_a_gpu_memory_snapshot() -> None:
    text = worker()
    start = text.index("class GpuSpeaker")
    at = text[:start].rindex("@app.cls(")
    decorators = text[at:start]
    # CPU snapshots block GPU access. Without this flag, snap=True sees no
    # CUDA device and the class refuses to boot.
    assert "enable_memory_snapshot=True" in decorators
    assert 'experimental_options={"enable_gpu_snapshot": True}' in decorators


def test_cuda_work_stays_on_the_snapshot_thread() -> None:
    text = worker()
    block = gpu_class_block()
    # A restored GPU snapshot pins CUDA to the thread that created it.
    # FastAPI serves each request on a fresh thread, so load and speak
    # both submit to the lane started in snap=True.
    assert "class _GpuLane:" in text
    assert "self._gpu = _GpuLane()" in block
    assert "self._gpu.submit(self._load_cuda, timeout=180)" in block
    assert "spoken = self._gpu.submit(_speak, timeout=170)" in block
    # Snapshot capture happens after snap=True returns, so the 1-word
    # warmup has to run on that same lane inside `_load_cuda`.
    load = block[block.index("def _load_cuda(") : block.index("def _warmup_cuda(")]
    assert "self._warmup_cuda(" in load
    warmup = block[block.index("def _warmup_cuda(") : block.index("def open_gate(")]
    assert 'self.engine.speak(\n                "Hi",' in warmup
    assert "torch.cuda.synchronize()" in warmup
    assert "gc.collect()" in warmup
    assert "HEART_VOICE_ID" in warmup
    assert "SOWELL_VOICE_ID" in warmup
    assert "DREW_VOICE_ID" in warmup
    assert "ARTHUR_VOICE_ID" in warmup
    assert 'prosody=""' in warmup


def test_the_l4_is_never_kept_warm() -> None:
    text = worker()
    start = text.index("class GpuSpeaker")
    # The nearest @app.cls( before the class.
    at = text[:start].rindex("@app.cls(")
    decorators = text[at:start]
    assert "min_containers=0" in decorators
    assert 'gpu=["L4", "A10", "T4"]' in decorators
    assert 'gpu=["L4", "A10", "L40S"]' not in decorators
    # T4 is fp32-capable and cheaper than L4/A10, so it widens the fallback
    # pool when L4/A10 queues are congested.
    assert "T4 is fp32-capable and cheaper than L4/A10" in decorators
    # A short idle, so a book that does not use the GPU leaves nothing behind.
    assert "scaledown_window=scaledown_seconds()" in decorators


def test_gpu_warm_and_speak_report_restore_and_gpu_headers() -> None:
    text = worker()
    block = gpu_class_block()
    # Post-restore enter tracks how long the restore took and which GPU
    # Modal placed, so the caller can log queue separately from restore.
    open_gate = block[block.index("def open_gate(") : block.index("def _modal_headers(")]
    assert "self.restore_s" in open_gate
    assert "time.monotonic() - self._snap_mono" in open_gate
    assert "self._gpu_model" in open_gate
    assert "torch.cuda.get_device_name(0)" in open_gate
    assert "int(round(self.restore_s * 1000))" in text
    assert '"x-modal-restore-ms"' in block
    assert '"x-modal-gpu"' in block
    # Both the warm reply and a spoken section carry the headers.
    warm = block[block.index('if item.get("warm") is True:') :]
    warm = warm[: warm.index("text = str(item.get")]
    assert "JSONResponse(" in warm
    assert "_modal_headers()" in warm
    assert 'headers["x-modal-restore-ms"]' in block
    assert 'headers["x-modal-gpu"]' in block


def test_l4_fleet_has_no_container_ceiling() -> None:
    text = worker()
    assert "max_containers=" not in text
    assert "KOKORO_GPU_MAX_CONTAINERS" not in text
    assert "MAX_CONTAINERS_DEFAULT" not in text
    # The idle window is inside Modal's own bounds.
    assert "return max(SCALEDOWN_MIN, min(SCALEDOWN_MAX, n))" in text


def test_one_render_at_a_time_on_the_gpu() -> None:
    text = worker()
    block = gpu_class_block()
    # A probe may share the container; a second model pass may not.
    assert "GPU_MAX_INPUTS = 2" in text
    assert "@modal.concurrent(max_inputs=GPU_MAX_INPUTS)" in text
    assert "threading.BoundedSemaphore(1)" in block
    # Immediate 429 freed the input in ~100 ms, so a burst never scaled the
    # fleet and section 0 lost the race. Speak waits on the gate instead.
    assert "if not self.gate.acquire(blocking=False):" not in block
    assert "run_speak_on_render_gate(self.gate, _busy, _held)" in block
    assert "def acquire_render_gate(" in text
    assert "def run_speak_on_render_gate(" in text
    assert "GPU_GATE_WAIT_SECONDS = 45" in text
    # Still busy after the wait: the worker retries the L4.
    assert '"deferred": True' in block


def _load_speak_gate_helpers():
    """Load the speak gate helpers without importing Modal or FastAPI."""
    text = worker()
    start = text.index("def acquire_render_gate(")
    end = text.index("\n#: Modal's allowed", start)
    namespace: dict = {
        "threading": threading,
        "GPU_GATE_WAIT_SECONDS": 45,
    }
    exec(text[start:end], namespace)
    return namespace["acquire_render_gate"], namespace["run_speak_on_render_gate"]


def test_a_waiting_speak_does_not_429_while_the_gate_is_held() -> None:
    """A second speak waits on the same gate path GpuSpeaker.speak uses."""
    _acquire_render_gate, run_speak_on_render_gate = _load_speak_gate_helpers()
    gate = threading.BoundedSemaphore(1)
    assert gate.acquire(blocking=False) is True
    started = threading.Event()
    spoke = threading.Event()
    busy: list[int] = []
    result: list[int] = []

    def waiter() -> None:
        started.set()
        result.append(
            run_speak_on_render_gate(
                gate,
                on_busy=lambda: busy.append(429) or 429,
                on_held=lambda _release: spoke.set() or 200,
                timeout=1,
            )
        )

    thread = threading.Thread(target=waiter)
    thread.start()
    try:
        assert started.wait(1)
        # Immediate 429 would have run on_busy while the gate was still held.
        assert spoke.wait(0.05) is False
        assert busy == []
        gate.release()
        assert spoke.wait(1)
        thread.join(timeout=2)
        assert result == [200]
        assert busy == []
    finally:
        if thread.is_alive():
            gate.release()
            thread.join(timeout=2)

    held = threading.BoundedSemaphore(1)
    assert held.acquire(blocking=False) is True
    timed_out = run_speak_on_render_gate(
        held,
        on_busy=lambda: 429,
        on_held=lambda _release: 200,
        timeout=0.05,
    )
    assert timed_out == 429
    held.release()
    block = gpu_class_block()
    assert "return run_speak_on_render_gate(self.gate, _busy, _held)" in block
    speak = block[block.index("def speak(") :]
    held = speak[speak.index("def _held(") : speak.index("return run_speak_on_render_gate")]
    assert "self.engine.speak(" in held
    assert "release()" in held


def test_the_l4_refuses_to_boot_without_cuda() -> None:
    block = gpu_class_block()
    # No silent CPU fallback. An L4 billed for a GPU must run on it: a CPU
    # graph here would be slower than the fleet this feature exists to beat
    # while looking like it worked.
    assert "if not torch.cuda.is_available():" in block
    assert "needs a CUDA torch build" in block
    assert 'self.device = "cuda"' in block
    # And it must not quietly degrade to "cpu".
    assert 'self.device = "cuda" if torch.cuda.is_available() else "cpu"' not in block


def test_the_l4_image_is_built_with_a_cuda_torch() -> None:
    text = worker()
    # The CPU image asserts no CUDA wheels, so building from it unchanged
    # would give an L4 that runs the CPU graph.
    assert '"TORCH_INDEX": CUDA_TORCH_INDEX' in text
    assert '"TORCH_CUDA": "1"' in text
    assert '"TORCH_VERSION": CUDA_TORCH_VERSION' in text
    assert 'CUDA_TORCH_INDEX = os.environ.get("KOKORO_GPU_TORCH_INDEX", "cu126")' in text
    # No CUDA wheel exists for the CPU fleet's 2.15.0, so the GPU image pins
    # 2.14.1. The torch version is not in an audio cache key, so a take is
    # interchangeable between the fleets.
    assert 'CUDA_TORCH_VERSION = os.environ.get("KOKORO_GPU_TORCH_VERSION", "2.14.1")' in text
    # Modal 1.6.1 hashes dockerfile_commands, not build_args, so the L4
    # image is built from the rendered CUDA Dockerfile rather than the CPU
    # file plus --build-arg.
    assert "_cuda_dockerfile_path()" in text
    assert "modal.is_local()" in text
    assert "modal.Image.from_dockerfile(\n        _cuda_dockerfile_path()," in text
    assert "modal.Image.debian_slim()" in text


def _load_cuda_dockerfile_helpers():
    """Load the CUDA Dockerfile helpers without importing Modal or FastAPI."""
    text = worker()
    start = text.index("def _render_cuda_dockerfile(")
    end = text.index("\ndef _l4_image(", start)
    namespace: dict = {
        "hashlib": hashlib,
        "os": os,
        "re": re,
        "tempfile": tempfile,
        "Path": Path,
        "CUDA_TORCH_VERSION": "2.14.1",
        "CUDA_TORCH_INDEX": "cu126",
        "_ROOT": ROOT,
        "_SOWELL_DOCKERFILE": ROOT / "workers" / "sowell" / "Dockerfile",
        "_CUDA_DOCKERFILE_ARGS": ("TORCH_VERSION", "TORCH_INDEX", "TORCH_CUDA"),
    }
    exec(text[start:end], namespace)
    return namespace["_render_cuda_dockerfile"], namespace["_cuda_dockerfile_path"]


def test_rendered_cuda_dockerfile_differs_from_the_cpu_file() -> None:
    render, dockerfile_path = _load_cuda_dockerfile_helpers()
    cpu = (ROOT / "workers" / "sowell" / "Dockerfile").read_text(encoding="utf-8")
    rendered = render(cpu)
    assert rendered != cpu
    assert "ARG TORCH_VERSION=2.14.1" in rendered
    assert "ARG TORCH_INDEX=cu126" in rendered
    assert "ARG TORCH_CUDA=1" in rendered
    assert "ARG TORCH_VERSION=2.15.0" not in rendered
    assert "ARG TORCH_INDEX=cpu" not in rendered
    assert "ARG TORCH_CUDA=0" not in rendered
    path = dockerfile_path()
    assert path.parent == Path(tempfile.gettempdir())
    assert path.read_text(encoding="utf-8") == rendered
    digest = hashlib.sha256(rendered.encode("utf-8")).hexdigest()[:16]
    assert digest in path.name
    assert dockerfile_path() == path


@pytest.mark.parametrize(
    "missing",
    (
        "ARG TORCH_VERSION=2.15.0\n",
        "ARG TORCH_INDEX=cpu\n",
        "ARG TORCH_CUDA=0\n",
    ),
)
def test_missing_cuda_arg_line_raises(missing: str) -> None:
    render, _dockerfile_path = _load_cuda_dockerfile_helpers()
    cpu = (ROOT / "workers" / "sowell" / "Dockerfile").read_text(encoding="utf-8")
    assert missing in cpu
    with pytest.raises(ValueError):
        render(cpu.replace(missing, "", 1))


def test_the_dockerfile_installs_cuda_torch_only_when_asked() -> None:
    dockerfile = (ROOT / "workers" / "sowell" / "Dockerfile").read_text()
    # Default stays the CPU build the fleet already ships.
    assert "ARG TORCH_INDEX=cpu" in dockerfile
    assert "ARG TORCH_CUDA=0" in dockerfile
    # The CUDA branch pulls from the CUDA index and asserts the wheel landed.
    assert "whl/${TORCH_INDEX}" in dockerfile
    assert "torch.version.cuda" in dockerfile
    # And the CPU branch keeps its own invariant.
    assert "assert not torch.cuda.is_available()" in dockerfile


def test_the_engine_moves_the_model_and_packs_to_the_device() -> None:
    engine = (ROOT / "scripts" / "sowell" / "engine.py").read_text()
    # The CPU fleet is unchanged: no device means CPU.
    assert 'self._device = "cpu"' in engine
    assert "self._device = device or \"cpu\"" in engine
    # The stock kmodel and Drew's kmodel move once, at load, in fp32.
    # Arthur shares the stock graph, so his load does not move a third model.
    assert engine.count("model = model.to(device=self._device, dtype=torch.float32)") == 2
    arthur_load = engine.split("def _load_arthur_locked", 1)[1].split("def speak", 1)[0]
    assert "load_arthur_kmodel" not in arthur_load
    assert 'model = self._pipelines["a"].model' in arthur_load
    assert "model = model.to(device=self._device, dtype=torch.float32)" not in arthur_load
    # Packs move with it, so a render does not copy per call.
    assert ".to(self._device)" in engine


def test_a_non_finite_take_is_refused_rather_than_returned() -> None:
    engine = (ROOT / "scripts" / "sowell" / "engine.py").read_text()
    # This is what made the fp16 probe unusable; it must stay a hard error.
    assert "not bool(torch.isfinite(audio).all())" in engine
    drew_load = engine.split("def _load_drew_locked", 1)[1].split("def speak", 1)[0]
    assert "install_pronunciations" in drew_load
    assert "cover_empty_word_phonemes" in engine


def test_container_import_skips_the_missing_cpu_dockerfile(tmp_path) -> None:
    """A deployed L4 re-imports this file from `/root`, where the Dockerfile is absent.

    `__file__` is `/root/kokoro_gpu_worker.py`, so `_ROOT` is `/` and
    `workers/sowell/Dockerfile` does not exist. Import must not raise
    `FileNotFoundError` when `modal.is_local()` is false.
    """
    container_dir = tmp_path / "root"
    container_dir.mkdir()
    worker_path = container_dir / "kokoro_gpu_worker.py"
    worker_path.write_text(worker(), encoding="utf-8")
    missing = tmp_path / "workers" / "sowell" / "Dockerfile"
    assert not missing.exists()

    class _Image:
        def pip_install(self, *args, **kwargs):
            return self

        def env(self, *args, **kwargs):
            return self

    from_dockerfile_calls: list[tuple] = []
    debian_slim_calls: list[tuple] = []

    def from_dockerfile(*args, **kwargs):
        from_dockerfile_calls.append((args, kwargs))
        raise AssertionError("container import must not read workers/sowell/Dockerfile")

    def debian_slim(*args, **kwargs):
        debian_slim_calls.append((args, kwargs))
        return _Image()

    class _App:
        def __init__(self, *args, **kwargs):
            pass

        def cls(self, **kwargs):
            def decorate(obj):
                return obj

            return decorate

        def function(self, *args, **kwargs):
            def decorate(fn):
                return fn

            return decorate

        def local_entrypoint(self, *args, **kwargs):
            def decorate(fn):
                return fn

            return decorate

    modal = types.ModuleType("modal")
    modal.is_local = lambda: False
    modal.Image = types.SimpleNamespace(
        from_dockerfile=staticmethod(from_dockerfile),
        debian_slim=staticmethod(debian_slim),
    )
    modal.App = _App
    modal.Volume = types.SimpleNamespace(from_name=lambda *a, **k: object())
    modal.Secret = types.SimpleNamespace(from_name=lambda *a, **k: object())
    modal.enter = lambda *a, **k: (lambda fn: fn)
    modal.exit = lambda *a, **k: (lambda fn: fn)
    modal.method = lambda *a, **k: (lambda fn: fn)
    modal.fastapi_endpoint = lambda *a, **k: (lambda fn: fn)
    modal.concurrent = lambda *a, **k: (lambda fn: fn)

    fastapi = types.ModuleType("fastapi")

    class Request:
        headers: dict = {}

    fastapi.Request = Request

    saved = {
        name: sys.modules.get(name)
        for name in ("modal", "fastapi", "kokoro_gpu_worker_container")
    }
    sys.modules["modal"] = modal
    sys.modules["fastapi"] = fastapi
    try:
        spec = importlib.util.spec_from_file_location(
            "kokoro_gpu_worker_container", worker_path
        )
        assert spec is not None and spec.loader is not None
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
    finally:
        for name, previous in saved.items():
            if previous is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = previous

    assert from_dockerfile_calls == []
    assert debian_slim_calls
    assert module.image is not None
