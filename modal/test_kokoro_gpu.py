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
import os
import re
import tempfile
import threading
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


def test_the_l4_is_never_kept_warm() -> None:
    text = worker()
    start = text.index("class GpuSpeaker")
    # The nearest @app.cls( before the class.
    at = text[:start].rindex("@app.cls(")
    decorators = text[at:start]
    assert "min_containers=0" in decorators
    assert 'gpu="L4"' in decorators
    # A short idle, so a book that does not use the GPU leaves nothing behind.
    assert "scaledown_window=scaledown_seconds()" in decorators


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
    # Modal 1.6.1 does not hash build_args, so the GPU app builds from a
    # rendered Dockerfile whose ARG defaults are the CUDA values.
    assert "_cuda_dockerfile_path()" in text
    assert "def _render_cuda_dockerfile(" in text
    assert "def _cuda_dockerfile_path(" in text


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


def _load_cuda_dockerfile_helpers() -> dict:
    """Load the CUDA Dockerfile helpers without importing Modal or FastAPI."""
    text = worker()
    start = text.index("def _arg_default_pattern(")
    end = text.index("\nimage = modal.Image.from_dockerfile(", start)
    namespace: dict = {
        "hashlib": hashlib,
        "os": os,
        "re": re,
        "tempfile": tempfile,
        "Path": Path,
        "_ROOT": ROOT,
        "_SOWELL_DOCKERFILE": ROOT / "workers" / "sowell" / "Dockerfile",
        "_CUDA_DOCKERFILE_ARGS": ("TORCH_VERSION", "TORCH_INDEX", "TORCH_CUDA"),
        "CUDA_TORCH_INDEX": "cu126",
        "CUDA_TORCH_VERSION": "2.14.1",
    }
    exec(text[start:end], namespace)
    return namespace


def test_the_rendered_cuda_dockerfile_differs_from_the_cpu_source() -> None:
    helpers = _load_cuda_dockerfile_helpers()
    cpu = (ROOT / "workers" / "sowell" / "Dockerfile").read_text()
    rendered_path = helpers["_cuda_dockerfile_path"]()
    rendered = rendered_path.read_text()
    assert rendered != cpu
    assert "ARG TORCH_VERSION=2.14.1" in rendered
    assert "ARG TORCH_INDEX=cu126" in rendered
    assert "ARG TORCH_CUDA=1" in rendered
    assert "ARG TORCH_VERSION=2.15.0" not in rendered
    assert "ARG TORCH_INDEX=cpu" not in rendered
    assert "ARG TORCH_CUDA=0" not in rendered
    # The CPU source stays the single file in git.
    assert "ARG TORCH_VERSION=2.15.0" in cpu
    assert "ARG TORCH_INDEX=cpu" in cpu
    assert "ARG TORCH_CUDA=0" in cpu
    digest = hashlib.sha256(rendered.encode("utf-8")).hexdigest()[:16]
    assert rendered_path.name == f"kokoro-gpu-cuda-{digest}.Dockerfile"
    assert rendered_path.parent == Path(tempfile.gettempdir())
    # A second render hits the same path, so parallel deploys share one file.
    assert helpers["_cuda_dockerfile_path"]() == rendered_path


@pytest.mark.parametrize("missing", ["TORCH_VERSION", "TORCH_INDEX", "TORCH_CUDA"])
def test_a_missing_torch_arg_line_fails_loudly(missing: str) -> None:
    helpers = _load_cuda_dockerfile_helpers()
    cpu = (ROOT / "workers" / "sowell" / "Dockerfile").read_text()
    stripped = "\n".join(
        line
        for line in cpu.splitlines()
        if not line.startswith(f"ARG {missing}=")
    )
    with pytest.raises(ValueError, match=rf"ARG {missing}="):
        helpers["_render_cuda_dockerfile"](stripped)


def test_the_engine_moves_the_model_and_packs_to_the_device() -> None:
    engine = (ROOT / "scripts" / "sowell" / "engine.py").read_text()
    # The CPU fleet is unchanged: no device means CPU.
    assert 'self._device = "cpu"' in engine
    assert "self._device = device or \"cpu\"" in engine
    # Both the stock kmodel and Drew's kmodel move once, at load, in fp32.
    assert engine.count("model = model.to(device=self._device, dtype=torch.float32)") == 3
    # Packs move with it, so a render does not copy per call.
    assert ".to(self._device)" in engine


def test_a_non_finite_take_is_refused_rather_than_returned() -> None:
    engine = (ROOT / "scripts" / "sowell" / "engine.py").read_text()
    # This is what made the fp16 probe unusable; it must stay a hard error.
    assert "not bool(torch.isfinite(audio).all())" in engine
    drew_load = engine.split("def _load_drew_locked", 1)[1].split("def speak", 1)[0]
    assert "install_pronunciations" in drew_load
    assert "cover_empty_word_phonemes" in engine
