"""Kokoro on an L4, for every section of a configured Kokoro book.

Why this is its own app rather than a second class on `echomancer-sowell`:
that app is CPU-only by construction. Its image asserts there are no CUDA
wheels, its Dockerfile installs CPU torch, and `modal/test_sowell_image.py`
fails if the app source mentions a GPU at all. That invariant is worth keeping
— a CPU fleet that cannot accidentally start a GPU is what makes its cost
predictable. So the L4 lives here, on the **same image** and the **same
contract**, and only the device and the Modal app name differ.

What it is for. A warm Kokoro section is well under a second on an L4 against
~18-21 s on CPU. GPU snapshot restore is a few seconds, and `@modal.enter(snap=True)`
runs a 1-word warmup so the first speak after restore does not pay CUDA kernel
init. When `KOKORO_GPU_URL` is set, the worker sends section 0 straight to this
class. That POST restores the GPU snapshot and returns section 0 audio.
Later sections follow once this tick's first L4 reply has landed. A hard miss finishes the
rest of the tick on CPU (and the local opener, if configured), unless Drew
or Arthur prosody G cannot run on the ONNX CPU fleet.

fp32 only. fp16 on this model produced non-finite audio in the L4 probe, so
the dtype is fixed here and the engine refuses to build a half graph.

The audio is **not bitwise identical** to the CPU fleet's: this image runs
torch 2.14.1+cu126 on CUDA, the CPU fleet runs torch 2.15.0+cpu, and the same
fp32 model on a different backend does not produce the same samples. What is
identical is everything that decides the narration — the Kokoro-82M weights,
the voice pack, the G2P and pronunciation lexicon, the style row, the speed
mapping, and the app-side mastering chain — so the take is the same narrator
and the same processing, and a section is interchangeable between the fleets.
Quality was confirmed identical by ear by the owner.

Deploy:

    modal deploy modal/kokoro_gpu_worker.py

It stays `min_containers=0` with a short `scaledown_window`, so a book that
does not end up using it leaves nothing running. One render at a time per
container; a second speak may share the container, which is what `max_inputs=2`
is for. That second speak waits on the gate instead of returning 429 at once, so
the occupied input slot makes Modal start another L4 rather than bouncing
the burst. Modal scales the L4 fleet to the workspace account limit. There
is no `max_containers` ceiling.

The image is the CPU fleet's Dockerfile with the three torch `ARG` defaults
rewritten to `TORCH_VERSION=2.14.1`, `TORCH_INDEX=cu126`, and `TORCH_CUDA=1`,
so `torch.cuda.is_available()` is true and the Dockerfile asserts the CUDA
wheel is present. The class refuses to boot without CUDA rather than falling
back to the CPU graph.

Modal 1.6.1's `ImageGetOrCreate` hashes `dockerfile_commands` and the context
mount, and it does not include `build_args` in that cache key. Passing the
CPU Dockerfile plus `--build-arg` therefore collides with `echomancer-sowell`
and hands this app the CPU image (`torch==2.15.0+cpu`). Rendering those
defaults into the Dockerfile text makes the cache key distinct while
`workers/sowell/Dockerfile` stays the single source of truth.

**The GPU image runs torch 2.14.1, not the CPU fleet's 2.15.0.** No CUDA
build of 2.15.0 exists on any PyTorch index (2.14.1 is the newest CUDA
wheel); the CPU build has it. The torch version is not part of any audio
cache key, so a take is interchangeable between the two fleets, and the
measured 0.525 s section was rendered on this exact stack.

The worker reaches it at `KOKORO_GPU_URL` with `KOKORO_GPU_TOKEN` (falling
back to `SOWELL_TOKEN`, since it is the same endpoint contract and the same
bearer check).
"""

from __future__ import annotations

import hashlib
import os
import queue
import re
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

import modal
from fastapi import Request

APP_NAME = os.environ.get("KOKORO_GPU_APP_NAME", "echomancer-kokoro-gpu")
_ROOT = Path(__file__).resolve().parents[1]
#: The CPU fleet's image with a CUDA torch build. Same Kokoro, same packs,
#: same mastering; `TORCH_INDEX`/`TORCH_CUDA` are the one build difference,
#: and the Dockerfile asserts the CUDA wheel is present when they are set.
#: Building from the CPU image instead would give an L4 that silently runs
#: the CPU graph — the class refuses to boot in that case below.
CUDA_TORCH_INDEX = os.environ.get("KOKORO_GPU_TORCH_INDEX", "cu126")
#: No CUDA build exists for the CPU fleet's 2.15.0; 2.14.1 is the newest CUDA
#: wheel on any index. The torch version is not part of an audio cache key, so
#: the two fleets' takes are interchangeable.
CUDA_TORCH_VERSION = os.environ.get("KOKORO_GPU_TORCH_VERSION", "2.14.1")
_SOWELL_DOCKERFILE = _ROOT / "workers" / "sowell" / "Dockerfile"
#: The three ARG defaults Modal would otherwise ignore when hashing the image.
_CUDA_DOCKERFILE_ARGS = ("TORCH_VERSION", "TORCH_INDEX", "TORCH_CUDA")


def _render_cuda_dockerfile(
    source: str,
    *,
    torch_version: str = CUDA_TORCH_VERSION,
    torch_index: str = CUDA_TORCH_INDEX,
    torch_cuda: str = "1",
) -> str:
    """Rewrite the CPU Dockerfile's torch ARG defaults for the L4 image.

    Modal 1.6.1 keys `ImageGetOrCreate` on the Dockerfile text, not on
    `build_args`. Baking the CUDA defaults into that text is what keeps this
    image from colliding with the CPU fleet's cached build. A missing ARG
    line is a loud failure so a Dockerfile edit cannot silently drift back
    onto the CPU defaults.
    """
    values = {
        "TORCH_VERSION": torch_version,
        "TORCH_INDEX": torch_index,
        "TORCH_CUDA": torch_cuda,
    }
    rendered = source
    for name in _CUDA_DOCKERFILE_ARGS:
        pattern = re.compile(rf"^ARG {re.escape(name)}=.*$", re.MULTILINE)
        matches = pattern.findall(rendered)
        if len(matches) != 1:
            raise ValueError(
                f"workers/sowell/Dockerfile must contain exactly one "
                f"'ARG {name}=...' line so the CUDA image cannot reuse the "
                f"CPU defaults (found {len(matches)})"
            )
        rendered = pattern.sub(f"ARG {name}={values[name]}", rendered, count=1)
    return rendered


def _cuda_dockerfile_path(
    source_path: Path | None = None,
    *,
    torch_version: str = CUDA_TORCH_VERSION,
    torch_index: str = CUDA_TORCH_INDEX,
    torch_cuda: str = "1",
) -> Path:
    """Write the rendered CUDA Dockerfile to a deterministic temp path.

    The filename is a short sha256 of the rendered text, so two imports of
    the same content share one file and a content change gets a new path.
    The write is temp-plus-replace so a parallel import never reads a
    half-written Dockerfile.
    """
    source = (source_path or _SOWELL_DOCKERFILE).read_text(encoding="utf-8")
    rendered = _render_cuda_dockerfile(
        source,
        torch_version=torch_version,
        torch_index=torch_index,
        torch_cuda=torch_cuda,
    )
    digest = hashlib.sha256(rendered.encode("utf-8")).hexdigest()[:16]
    dest = Path(tempfile.gettempdir()) / f"echomancer-kokoro-gpu-{digest}.Dockerfile"
    if dest.is_file() and dest.read_text(encoding="utf-8") == rendered:
        return dest
    fd, tmp_name = tempfile.mkstemp(
        prefix=f"echomancer-kokoro-gpu-{digest}.",
        suffix=".tmp",
        dir=tempfile.gettempdir(),
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(rendered)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_name, dest)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise
    return dest


def _l4_image():
    """Assemble the CUDA image on the deploy host only.

    A Modal container re-imports this file from `/root/kokoro_gpu_worker.py`.
    `Path(__file__).parents[1]` is then `/`, and `workers/sowell/Dockerfile`
    is not in the image: the Dockerfile copies scripts and packs, not itself.
    Reading that path at import crash-loops every L4 with `FileNotFoundError`.
    `modal.is_local()` is true only on the machine that runs `modal deploy`,
    which is the only place the Dockerfile exists. The container already has
    the baked image, so a placeholder is enough for `@app.cls(image=image)`.
    """
    if not modal.is_local():
        return modal.Image.debian_slim()
    return modal.Image.from_dockerfile(
        _cuda_dockerfile_path(),
        context_dir=_ROOT,
        build_args={
            "TORCH_INDEX": CUDA_TORCH_INDEX,
            "TORCH_CUDA": "1",
            "TORCH_VERSION": CUDA_TORCH_VERSION,
        },
    ).pip_install("fastapi[standard]==0.115.6")


image = _l4_image()

DREW_VOLUME_NAME = os.environ.get("DREW_VOLUME_NAME", "andrew-distill")
DREW_VOLUME_MOUNT = os.environ.get("DREW_VOLUME_MOUNT", "/andrew-distill")

SOWELL_SECRET_NAME = os.environ.get("SOWELL_SECRET_NAME", "echomancer-sowell")

PACK = os.environ.get("SOWELL_PACK", "/opt/sowell/voices/am_sowell_avg.pt")
MANIFEST = os.environ.get("SOWELL_MANIFEST", "/opt/sowell/voices/manifest.json")
MAX_CHARS = 2000

#: Same string as `KOKORO_BUNDLE_CONTENT_TYPE` in src/lib/tts/kokoro-master.ts.
KOKORO_BUNDLE_CONTENT_TYPE = "application/x-echomancer-kokoro-bundle"

#: Two speaks may share a container. A second render may not:
#: the model is not reentrant, and the gate below serialises it.
GPU_MAX_INPUTS = 2
#: A second speak waits this long for the in-flight render. Returning 429
#: immediately freed the input slot in ~100 ms, so Modal barely autoscaled
#: and a 17-lane burst 429-thrashed section 0. Waiting keeps the slot busy.
GPU_GATE_WAIT_SECONDS = 45


def acquire_render_gate(
    gate: threading.BoundedSemaphore,
    timeout: float = GPU_GATE_WAIT_SECONDS,
) -> bool:
    """Wait for the single render slot. False means speak should 429."""
    return bool(gate.acquire(timeout=timeout))


def run_speak_on_render_gate(
    gate: threading.BoundedSemaphore,
    on_busy,
    on_held,
    timeout: float = GPU_GATE_WAIT_SECONDS,
):
    """Speak's gate: wait, run the held body, then release.

    `on_busy` is the 429 path. `on_held` receives an idempotent release so
    mastering can drop the slot before the model-pass `finally`.
    """
    if not acquire_render_gate(gate, timeout=timeout):
        return on_busy()
    released = False

    def release() -> None:
        nonlocal released
        if released:
            return
        released = True
        gate.release()

    try:
        return on_held(release)
    finally:
        release()

#: Modal's allowed `scaledown_window` range, in seconds.
SCALEDOWN_MIN = 2
SCALEDOWN_MAX = 1200
#: 5 s of idle. An unused GPU is the cost this feature must not create.
SCALEDOWN_DEFAULT = 5


class _GpuLane:
    """Run every CUDA call on one dedicated thread, and nowhere else.

    A GPU memory snapshot restores the CUDA context onto the thread that
    created it. Modal serves a synchronous FastAPI endpoint from a fresh
    worker thread per request, and that thread has no handle for a context
    created elsewhere, so the first CUDA call on it fails. Load, Drew's
    lazy load, and speak all go through `submit`.
    """

    def __init__(self) -> None:
        self._requests: queue.Queue = queue.Queue()
        self._thread = threading.Thread(target=self._loop, name="kokoro-gpu", daemon=True)
        self._thread.start()

    def _loop(self) -> None:
        while True:
            item = self._requests.get()
            if item is None:
                return
            fn, box, done = item
            try:
                box["value"] = fn()
            except BaseException as err:
                box["error"] = err
            finally:
                done.set()

    def submit(self, fn: Callable[[], Any], timeout: float) -> Any:
        box: dict[str, Any] = {}
        done = threading.Event()
        self._requests.put((fn, box, done))
        if not done.wait(timeout):
            raise TimeoutError("kokoro gpu thread timed out")
        if "error" in box:
            raise box["error"]
        return box.get("value")


def scaledown_seconds(env: dict | None = None) -> int:
    """Idle before the L4 scales away. Default 5 s, clamped to Modal's 2..1200."""
    raw = str((env or os.environ).get("KOKORO_GPU_SCALEDOWN_SECONDS", "")).strip()
    try:
        n = int(raw)
    except (TypeError, ValueError):
        n = SCALEDOWN_DEFAULT
    return max(SCALEDOWN_MIN, min(SCALEDOWN_MAX, n))


#: Baked into every container. fp16 is not an option: it produced non-finite
#: audio on this model, and the engine rejects non-finite output rather than
#: returning it, so a half graph would fail every section instead of sounding
#: wrong — still a fleet-wide outage, which is why the dtype is pinned.
_BAKED_ENV = {
    "KOKORO_GPU_DTYPE": "float32",
    "KOKORO_RUNTIME": "torch",
}
image = image.env(_BAKED_ENV)

app = modal.App(APP_NAME)

drew_volume = modal.Volume.from_name(DREW_VOLUME_NAME, create_if_missing=True)


def _authorized(request: Request) -> bool:
    """The same bearer check the CPU fleet uses. Same token, same secret."""
    presented = request.headers.get("authorization", "")
    for name in ("SOWELL_TOKEN", "DREW_TOKEN", "ARTHUR_TOKEN", "KOKORO_GPU_TOKEN"):
        expected = os.environ.get(name, "")
        if expected and presented == f"Bearer {expected}":
            return True
    return False


@app.cls(
    image=image,
    # Prefer an L4. A cold start on 2026-12-29 waited 482 s in Modal's queue
    # before any container log appeared, which is capacity, not snapshot
    # restore. A10 runs the same fp32 graph. Staging takes of Drew Prosody G,
    # Arthur denoised with Fujisaki, Heart, and Walter on A10 sit inside the
    # same GPU's own run-to-run waveform spread versus L4. L40S matches that
    # spread too, and it costs 2.68x an L4, so it stays off the list. Each
    # GPU type keeps its own memory snapshot; the first A10 boot may load
    # rather than restore, and that is still shorter than an empty L4 queue.
    # T4 is fp32-capable and cheaper than L4/A10, expanding the fallback pool
    # when L4/A10 queues are congested.
    gpu=["L4", "A10", "T4"],
    cpu=2,
    memory=8192,
    timeout=180,
    min_containers=0,
    scaledown_window=scaledown_seconds(),
    # The model load is the cold start. Section 0 is the first POST, and that
    # request restores the snapshot and returns the opening audio. A snapshot
    # restores the load and the 1-word CUDA warmup instead of reading the
    # checkpoint and compiling kernels again.
    # CPU snapshots block GPU access, and
    # `torch.cuda.is_available()` inside snap=True is False without a GPU
    # snapshot, so the class would refuse to boot. GPU snapshots keep the
    # CUDA weights and context across restore.
    enable_memory_snapshot=True,
    experimental_options={"enable_gpu_snapshot": True},
    secrets=[modal.Secret.from_name(SOWELL_SECRET_NAME)],
    volumes={DREW_VOLUME_MOUNT: drew_volume},
)
@modal.concurrent(max_inputs=GPU_MAX_INPUTS)
class GpuSpeaker:
    """The CPU fleet's contract, on an L4. fp32, one render at a time."""

    @modal.enter(snap=True)
    def load(self) -> None:
        # CUDA is first touched on this lane, so the snapshot pins the
        # context to the same thread that will serve every later speak.
        self._gpu = _GpuLane()
        self._gpu.submit(self._load_cuda, timeout=180)

    def _load_cuda(self) -> None:
        sys.path.insert(0, "/opt/sowell/scripts")
        import torch

        from engine import SowellEngine

        # fp16 is refused at the source: it produced non-finite audio on this
        # model in the L4 probe, so the dtype is fixed rather than a knob.
        if os.environ.get("KOKORO_GPU_DTYPE", "float32").strip() != "float32":
            raise RuntimeError("Kokoro on the L4 runs fp32 only")
        # No silent CPU fallback. An L4 billed for a GPU must run on it, and a
        # CPU graph here would be slower than the fleet this feature exists to
        # beat — while looking like it worked. Failing the boot is the honest
        # answer. A failed boot is a hard miss, and the worker finishes
        # the book on CPU unless Drew or Arthur prosody G cannot run there.
        if not torch.cuda.is_available():
            raise RuntimeError(
                "Kokoro on the L4 needs a CUDA torch build; this image has none"
            )
        self.device = "cuda"
        self._gpu_model = str(torch.cuda.get_device_name(0) or "")
        self._snap_mono = time.monotonic()
        self.engine = SowellEngine()
        self.engine.load(Path(PACK), Path(MANIFEST), device=self.device)
        drew_ready = self.engine.load_drew()
        if not drew_ready:
            print(
                "[drew] weights unavailable at boot; the next Drew request loads them",
                flush=True,
            )
        # Arthur is captured in the same GPU snapshot as Drew, so a restore
        # does not pay his disk read on the first British section.
        arthur_ready = self.engine.load_arthur()
        if not arthur_ready:
            print(
                "[arthur] weights unavailable at boot; the next Arthur request loads them",
                flush=True,
            )
        # Load alone leaves CUDA kernels uncompiled. A 1-word forward on this
        # lane bakes that init into the GPU memory snapshot.
        self._warmup_cuda(drew_ready=drew_ready, arthur_ready=arthur_ready)

    def _warmup_cuda(self, *, drew_ready: bool, arthur_ready: bool) -> None:
        """Speak one word on each loaded kmodel, then drop the temporary take.

        Heart, Walter, and Arthur share the stock graph. Drew has his own
        checkpoint, so each loaded graph runs once. `prosody=""` keeps Arthur
        on Track 8 when Fujisaki is off.
        """
        import gc

        import torch

        from arthur import ARTHUR_VOICE_ID
        from drew import DREW_VOICE_ID
        from pack import HEART_VOICE_ID, SOWELL_VOICE_ID

        voices = [HEART_VOICE_ID, SOWELL_VOICE_ID]
        if drew_ready:
            voices.append(DREW_VOICE_ID)
        if arthur_ready:
            voices.append(ARTHUR_VOICE_ID)
        for voice in voices:
            wav, report = self.engine.speak(
                "Hi",
                Path(PACK),
                Path(MANIFEST),
                voice=voice,
                speed=1.0,
                prosody="",
            )
            del wav
            del report
        torch.cuda.synchronize()
        gc.collect()

    @modal.enter()
    def open_gate(self) -> None:
        # One render at a time. A second speak may share the container, which
        # is what `max_inputs=2` is for, but it must not start a second model pass.
        # A second speak waits on this gate so the input stays in flight.
        snap = getattr(self, "_snap_mono", None)
        now = time.monotonic()
        self.boot = "restored" if isinstance(snap, float) and now + 0.5 < snap else "unknown"
        # Post-restore timing for the response headers: the caller subtracts
        # this from its wall clock, so queue time is logged separately.
        self.restore_s = (
            max(0.0, time.monotonic() - self._snap_mono)
            if isinstance(snap, float)
            else 0.0
        )
        self._gpu_model = getattr(self, "_gpu_model", "") or ""
        self.gate = threading.BoundedSemaphore(1)

        def _touch_cuda() -> None:
            import torch

            try:
                self._gpu_model = (
                    str(torch.cuda.get_device_name(0) or "")
                    if torch.cuda.is_available()
                    else ""
                )
            except Exception:
                self._gpu_model = getattr(self, "_gpu_model", "") or ""
            torch.cuda.synchronize()

        self._gpu.submit(_touch_cuda, timeout=60)
        print(
            f"[kokoro-gpu] boot={self.boot} device={self.device} "
            f"restore_s={self.restore_s} gpu={self._gpu_model}",
            flush=True,
        )

    def _modal_headers(self) -> dict[str, str]:
        """Restore time and placed GPU for the HTTP response."""
        try:
            restore_ms = int(round(self.restore_s * 1000))
        except (AttributeError, TypeError, ValueError):
            restore_ms = 0
        return {
            "x-modal-restore-ms": str(restore_ms),
            "x-modal-gpu": str(getattr(self, "_gpu_model", "") or ""),
        }

    @modal.fastapi_endpoint(method="POST", docs=False)
    def speak(self, item: dict, request: Request):
        """One section. Synchronous and not interruptible.

        There is no cancellation point inside `engine.speak`: it is a
        synchronous loop under the gate, and Modal's sync endpoint does not
        surface a client disconnect to it. So a worker that stops waiting does
        not stop this render — the section finishes, its result is discarded,
        and the container idles out. Interrupting a model pass mid-flight is
        not supported, and a discarded take costs one section of GPU time
        rather than risking a corrupted one. See `providers/kokoro-gpu.ts`.
        """
        from fastapi.responses import JSONResponse, Response

        if not _authorized(request):
            return JSONResponse({"ok": False, "error": "unauthorized"}, status_code=401)
        # `{warm:true}` answers without audio. Page open, voice pick, and
        # job create send that ping so a cold queue starts before section 0.
        # Section 0 joins an in-flight warm and then posts the opening text.
        if item.get("warm") is True:
            return JSONResponse(
                {"ok": True, "state": "warm", "device": self.device},
                headers=self._modal_headers(),
            )
        text = str(item.get("text") or "")
        if not text.strip() or len(text) > MAX_CHARS:
            return JSONResponse({"ok": False, "error": "text cap"}, status_code=400)
        sys.path.insert(0, "/opt/sowell/scripts")
        from pack import PackError, canonical_kokoro_voice

        try:
            voice = canonical_kokoro_voice(str(item.get("voice") or "am_sowell"))
        except PackError:
            return JSONResponse({"ok": False, "error": "voice is not allowed"}, status_code=400)
        from arthur import ARTHUR_VOICE_ID
        from drew import DREW_VOICE_ID

        raw_prosody = item.get("prosody", None)
        if raw_prosody is None or raw_prosody == "":
            prosody = ""
        elif raw_prosody == "G":
            prosody = "G"
        elif raw_prosody == "fujisaki-v1":
            prosody = "fujisaki-v1"
        else:
            return JSONResponse(
                {"ok": False, "error": "prosody is not supported"},
                status_code=400,
            )
        from prosody_rules import fujisaki_request_prosody

        remapped = fujisaki_request_prosody(voice, None if raw_prosody is None else prosody)
        prosody = "" if remapped is None else remapped
        recipe = item.get("master")
        if recipe is not None and not isinstance(recipe, dict):
            return JSONResponse({"ok": False, "error": "master is not an object"}, status_code=400)

        def _busy():
            # Still busy after the wait. The worker retries this section on
            # the L4 rather than spilling it back to CPU.
            return JSONResponse({"ok": False, "deferred": True}, status_code=429)

        def _held(release):
            try:
                def _speak() -> tuple[bytes, dict] | str:
                    # Drew's lazy load and the forward both touch CUDA, so they
                    # stay on the snapshot thread with the rest of the model.
                    if voice == DREW_VOICE_ID and not self.engine.load_drew():
                        return "drew"
                    if voice == ARTHUR_VOICE_ID and not self.engine.load_arthur():
                        return "arthur"
                    return self.engine.speak(
                        text,
                        Path(PACK),
                        Path(MANIFEST),
                        voice=voice,
                        speed=item.get("speed", 1.0),
                        prosody=prosody,
                    )

                spoken = self._gpu.submit(_speak, timeout=170)
                if spoken == "drew":
                    return JSONResponse(
                        {"ok": False, "error": "Drew weights are not mounted", "code": "DREW_UNAVAILABLE"},
                        status_code=503,
                    )
                if spoken == "arthur":
                    return JSONResponse(
                        {"ok": False, "error": "Arthur weights are not mounted", "code": "ARTHUR_UNAVAILABLE"},
                        status_code=503,
                    )
                wav, report = spoken
                if len(wav) < 1000:
                    return JSONResponse({"ok": False, "error": "empty audio"}, status_code=500)
                from timing import timing_headers

                from pronounce import PRONUNCIATION_ID

                headers = timing_headers(report)
                headers["x-kokoro-voice"] = str(report.get("voice") or voice)
                headers["x-kokoro-speed"] = str(report.get("speed") or 1.0)
                # The cache key ends in this id. A take without it is not stored,
                # on either fleet, so this header is part of the contract.
                headers["x-kokoro-pronunciation"] = PRONUNCIATION_ID
                if report.get("prosody"):
                    headers["x-kokoro-prosody"] = str(report["prosody"])
                # Track 8 proof. The L4 torch engine reports `track8p` only
                # when `arthur_track8_forward` ran. A G take stays on stock
                # infer and omits this header.
                if report.get("arthurProsody"):
                    headers["x-kokoro-arthur-prosody"] = str(report["arthurProsody"])
                # Stock Kokoro plus the denoised pack. A blend container that
                # has not been redeployed omits this, and the worker must not store that WAV.
                if report.get("arthurWeights"):
                    headers["x-kokoro-arthur-weights"] = str(report["arthurWeights"])
                # The L4 runs the torch graph; reporting "torch" keeps the header
                # contract identical to the CPU fleet so checked synthesis accepts it.
                headers["x-kokoro-runtime"] = "torch"
                headers["x-kokoro-engine"] = "gpu"
                modal_headers = self._modal_headers()
                headers["x-modal-restore-ms"] = modal_headers["x-modal-restore-ms"]
                headers["x-modal-gpu"] = modal_headers["x-modal-gpu"]
                job_id = str(item.get("jobId") or "")[:80]
                section = item.get("sectionIndex")
                print(
                    "[kokoro-gpu] "
                    + str(
                        {
                            "jobId": job_id,
                            "section": section if isinstance(section, int) else None,
                            **headers,
                            "bytes": len(wav),
                        }
                    ),
                    flush=True,
                )
                if recipe is not None:
                    from master import MasterError, master_wav

                    # The permit is the speech lane. Mastering is another process,
                    # so release before it and let the next speak in.
                    release()
                    started = time.perf_counter()
                    try:
                        mp3, info = master_wav(wav, float(report.get("seconds") or 0), recipe)
                    except (MasterError, OSError, subprocess.SubprocessError) as err:
                        headers["x-kokoro-master-error"] = str(err)[:200].replace("\n", " ")
                    else:
                        headers["x-kokoro-master"] = str(info.get("plan"))
                        headers["x-kokoro-master-seconds"] = f"{time.perf_counter() - started:.3f}"
                        headers["x-kokoro-mp3-bytes"] = str(len(mp3))
                        headers["x-kokoro-wav-bytes"] = str(len(wav))
                        return Response(
                            content=mp3 + wav,
                            media_type=KOKORO_BUNDLE_CONTENT_TYPE,
                            headers=headers,
                        )
                return Response(content=wav, media_type="audio/wav", headers=headers)
            except Exception as err:
                return JSONResponse({"ok": False, "error": str(err)[:300]}, status_code=500)

        return run_speak_on_render_gate(self.gate, _busy, _held)
