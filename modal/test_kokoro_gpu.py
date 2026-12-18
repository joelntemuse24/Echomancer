"""The Kokoro L4 class on `echomancer-sowell`.

A second class on the same app, serving the same contract as `Speaker`. The
audio has to be identical, so these tests pin the things that would change it:
fp32 only (fp16 produced non-finite audio), the same voice/pronunciation
headers, the same mastering bundle, and a short idle so an unused GPU costs
nothing.

The tests read the app source. They do not import Modal, torch, or kokoro.
"""

from __future__ import annotations

import re
from pathlib import Path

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
    # Same pronunciation header, so a take is storable under the same key.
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


def test_l4_fleet_is_small_and_clamped() -> None:
    text = worker()
    assert "MAX_CONTAINERS_DEFAULT = 8" in text
    assert "MAX_CONTAINERS_CEILING = 16" in text
    # A typo cannot ask Modal for a roster this class was not sized for.
    assert "return max(1, min(MAX_CONTAINERS_CEILING, n))" in text
    # And the idle window is inside Modal's own bounds.
    assert "return max(SCALEDOWN_MIN, min(SCALEDOWN_MAX, n))" in text


def test_one_render_at_a_time_on_the_gpu() -> None:
    block = gpu_class_block()
    # A probe may share the container; a second model pass may not.
    assert "threading.BoundedSemaphore(1)" in block
    assert "if not self.gate.acquire(blocking=False):" in block
    # Busy is not cold: the worker falls back to CPU for that section.
    assert '"deferred": True' in block


def test_the_engine_moves_the_model_and_packs_to_the_device() -> None:
    engine = (ROOT / "scripts" / "sowell" / "engine.py").read_text()
    # The CPU fleet is unchanged: no device means CPU.
    assert 'self._device = "cpu"' in engine
    assert "self._device = device or \"cpu\"" in engine
    # The L4 path moves the model once, at load, in fp32.
    assert "model = model.to(device=self._device, dtype=torch.float32)" in engine
    # Packs move with it, so a render does not copy per call.
    assert ".to(self._device)" in engine


def test_a_non_finite_take_is_refused_rather_than_returned() -> None:
    engine = (ROOT / "scripts" / "sowell" / "engine.py").read_text()
    # This is what made the fp16 probe unusable; it must stay a hard error.
    assert "not bool(torch.isfinite(audio).all())" in engine
