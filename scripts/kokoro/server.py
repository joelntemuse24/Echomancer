"""Drew, Walter, Arthur, and Heart on this host, over the same HTTP contract.

This is the self-hosted twin of the `echomancer-sowell` Modal class
(`modal/sowell_worker.py`). It speaks the **same** request and response
contract, so the take-home worker changes only its four URL values:

    POST /         one JSON body, Bearer auth (the whole worker contract)
    GET  /health   operator check; the worker never calls it

The body is `{text, voice?, speed?, prosody?, master?, jobId?, sectionIndex?}`
or `{warm: true}`. The answer is `audio/wav`, or the mastered-MP3-then-WAV
bundle with `x-kokoro-mp3-bytes` / `x-kokoro-wav-bytes`, plus the same
`x-sowell-*` timing headers and the same `x-kokoro-*` identity headers,
including `x-kokoro-arthur-prosody: track8p` when Arthur's loaded ONNX
manifest records Track 8, and `x-kokoro-arthur-weights: kokoro-v1_0-denoised`
when that export is stock Kokoro plus the denoised pack. The rules live in `contract.py` so they can be
tested without a framework.

Speech is `onnx_engine.OnnxEngine.speak`, the function the Modal ONNX
container calls, so a section comes out of the identical forward: same misaki
G2P, same `pronounce.py` lexicon, same phoneme runs, same pinned style row
(Drew row 300), same `drew_speed` (0.88 applied once), same 16-bit WAV
quantisation. Nothing is post-processed here that a container would not do.

Runtime. ONNX Runtime fp32 only, no torch in the serving process
(`block_torch_import`). Models are read once at startup and stay resident:

    KOKORO_ONNX_DIR   /opt/echomancer/models/kokoro
                      kokoro-v1_0.onnx, am_sowell.npy,
                      af_heart.npy, vocab.json, manifest.json
    DREW_ONNX_DIR     /opt/echomancer/models/drew
                      drew.onnx, drew.npy, manifest.json
    ARTHUR_ONNX_DIR   /opt/echomancer/models/arthur
                      arthur.onnx, arthur.npy, manifest.json

Concurrency. One process, one `InferenceSession` per model, shared by every
request. ORT releases the GIL and one session may be run from several threads,
so `KOKORO_LOCAL_CONCURRENCY` requests run at once with `KOKORO_ONNX_THREADS`
each. Opener mode (Modal stays the fleet) defaults to one lane and four
threads: the worker sends one section-0 request. `KOKORO_LOCAL=1` keeps five
lanes of one thread. `contract.effective_workers` never exceeds `cores - 1`,
which leaves a core for the worker's own ffmpeg mastering and for Node. A
request that finds every lane busy answers 429 `{"ok": false, "deferred":
true}`, exactly like a saturated container.
"""

import os
import sys
import threading
import time
from contextlib import asynccontextmanager
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from contract import (  # noqa: E402
    DEFAULT_HOST,
    DEFAULT_PORT,
    Result,
    apply_thread_env,
    authorized,
    effective_workers,
    env_int,
    handle_speak,
    handle_warm,
    onnx_threads,
    parse_body,
    process_high_water_mb,
    token_configured,
)

# Pin BLAS/OpenMP before numpy and ONNX Runtime load with the engine.
apply_thread_env()

SCRIPTS_DIR = HERE.parent / "sowell"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))


def load_engine():
    """Assets, sessions, and Drew, all resident before the first request."""
    from onnx_engine import OnnxEngine

    engine = OnnxEngine()
    # A host without Walter's private pack still serves Drew, Arthur, and
    # Heart. A voice whose pack is absent answers a named error instead of
    # stopping the boot.
    engine.load_assets(require_all=False)
    engine.open_sessions()
    if not engine.ensure_drew():
        print(
            "[kokoro-local] Drew is unavailable: " + str(engine.drew_error),
            flush=True,
        )
    if not engine.ensure_arthur():
        print(
            "[kokoro-local] Arthur is unavailable: " + str(engine.arthur_error),
            flush=True,
        )
    return engine


def create_app(engine=None, *, env: dict | None = None):
    """Build the FastAPI app. `engine` is a test seam."""
    from fastapi import FastAPI, Request
    from fastapi.responses import JSONResponse, Response
    from starlette.concurrency import run_in_threadpool

    env = env if env is not None else os.environ
    workers = effective_workers(env)
    threads = onnx_threads(env)
    state: dict = {"engine": engine, "gate": threading.BoundedSemaphore(workers)}

    @asynccontextmanager
    async def lifespan(_app):
        # Models load once, before the first request. A bad model directory
        # fails startup loudly instead of answering 500 per call.
        if not token_configured(env):
            print(
                "[kokoro-local] no token set (KOKORO_TOKEN); every request will be "
                "refused until one is",
                flush=True,
            )
        started = time.perf_counter()
        engine_now()
        print(
            "[kokoro-local] "
            f"cores={os.cpu_count()} threads={threads} workers={workers} "
            f"load_s={time.perf_counter() - started:.2f} "
            f"drew={bool(getattr(state['engine'], 'drew_loaded', False))} "
            f"arthur={bool(getattr(state['engine'], 'arthur_loaded', False))}",
            flush=True,
        )
        yield

    app = FastAPI(
        title="echomancer-kokoro-local",
        docs_url=None,
        redoc_url=None,
        lifespan=lifespan,
    )

    def engine_now():
        if state["engine"] is None:
            state["engine"] = load_engine()
        return state["engine"]

    def answer(result: Result) -> Response:
        return Response(
            content=result.body,
            status_code=result.status,
            media_type=result.media_type,
            headers=result.headers,
        )

    def take_lane() -> bool:
        return bool(state["gate"].acquire(blocking=False))

    def release_lane() -> None:
        try:
            state["gate"].release()
        except ValueError:  # a double release is a caller bug, not a 500
            pass

    @app.get("/health")
    def health() -> dict:
        current = state["engine"]
        drew = current is not None and bool(getattr(current, "drew_loaded", False))
        drew_error = getattr(current, "drew_error", None) if current is not None else None
        arthur = current is not None and bool(getattr(current, "arthur_loaded", False))
        arthur_error = getattr(current, "arthur_error", None) if current is not None else None
        packs = getattr(current, "_packs", {}) if current is not None else {}
        return {
            # Ready means the models are resident and a request can be served.
            "ok": current is not None and getattr(current, "_stock", None) is not None,
            "runtime": "onnx",
            "threads": threads,
            "workers": workers,
            "voices": sorted(name for name in packs if name not in ("drew", "arthur")),
            "drew": drew,
            "drewError": None if drew else drew_error,
            "arthur": arthur,
            "arthurError": None if arthur else arthur_error,
            "rssMb": round(process_high_water_mb(), 1),
        }

    def run(item: dict) -> Response:
        if item.get("warm") is True:
            free = take_lane()
            try:
                return answer(handle_warm(lane_free=free))
            finally:
                if free:
                    release_lane()
        if not take_lane():
            # Every lane is busy: 429 `deferred`, exactly like a container,
            # so the worker retries on another lane instead of stacking calls.
            return answer(handle_speak(engine_now(), item, lane_free=False))
        # `handle_speak` hands the lane back after speech, before ffmpeg, so
        # the MP3 encode never idles one of the five lanes. `hand_back` is
        # idempotent because the same release also runs in the finally here.
        handed_back = False

        def hand_back() -> None:
            nonlocal handed_back
            if handed_back:
                return
            handed_back = True
            release_lane()

        try:
            # Identity headers, including Arthur's Track 8 proof, are set
            # in `handle_speak` from the engine report.
            return answer(
                handle_speak(
                    engine_now(), item, lane_free=True, release_lane=hand_back
                )
            )
        finally:
            hand_back()

    @app.post("/")
    async def speak_endpoint(request: Request) -> Response:
        if not authorized(request.headers.get("authorization", ""), env):
            return JSONResponse(
                {"ok": False, "error": "unauthorized"}, status_code=401
            )
        item = parse_body(await request.body())
        if isinstance(item, Result):
            return JSONResponse(item.json(), status_code=item.status)
        # The forward is CPU work, so it runs off the event loop; the gate in
        # `run` is what bounds it, exactly like a container's streams.
        return await run_in_threadpool(run, item)

    return app


app = create_app()


def main(argv: list[str] | None = None) -> int:
    import uvicorn

    host = (os.environ.get("KOKORO_HOST") or DEFAULT_HOST).strip()
    port = env_int(os.environ, "KOKORO_PORT", DEFAULT_PORT)
    if host not in ("127.0.0.1", "localhost", "::1"):
        print(
            f"[kokoro-local] refusing to bind {host}: this endpoint is loopback only",
            flush=True,
        )
        return 2
    uvicorn.run(app, host=host, port=port, log_level="warning", access_log=False)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
