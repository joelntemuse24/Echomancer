"""Drew, Walter, George, and Heart on this host, over the same HTTP contract.

This is the self-hosted twin of the `echomancer-sowell` Modal class
(`modal/sowell_worker.py`). It speaks the **same** request and response
contract, so the take-home worker changes only its four URL values.
`serve.py` is the same app on `0.0.0.0:$PORT` for Cloud Run and any other
container host. This file's `main` stays on loopback for the Contabo box.

    POST /         one JSON body, Bearer auth (the whole worker contract)
    GET  /health   operator check; the worker never calls it

The body is `{text, voice?, speed?, prosody?, master?, jobId?, sectionIndex?}`
or `{warm: true}`. The answer is `audio/wav`, or the mastered-MP3-then-WAV
bundle with `x-kokoro-mp3-bytes` / `x-kokoro-wav-bytes`, plus the same
`x-sowell-*` timing headers and the same `x-kokoro-*` identity headers. The
rules live in `contract.py` so they can be tested without a framework.

Speech is `onnx_engine.OnnxEngine.speak`, the function the Modal ONNX
container calls, so a section comes out of the identical forward: same misaki
G2P, same `pronounce.py` lexicon, same phoneme runs, same pinned style row
(Drew row 300), same `drew_speed` (0.88 applied once), same 16-bit WAV
quantisation. Nothing is post-processed here that a container would not do.

Runtime. ONNX Runtime fp32 only, no torch in the serving process
(`block_torch_import`). Models are read once at startup and stay resident:

    KOKORO_ONNX_DIR   /opt/echomancer/models/kokoro
                      kokoro-v1_0.onnx, am_sowell.npy, bm_george.npy,
                      af_heart.npy, vocab.json, manifest.json
    DREW_ONNX_DIR     /opt/echomancer/models/drew
                      drew.onnx, drew.npy, manifest.json

Concurrency. One process, one `InferenceSession` per model, shared by every
request. ORT releases the GIL and one session may be run from several threads,
so `KOKORO_LOCAL_CONCURRENCY` requests run at once with `KOKORO_ONNX_THREADS`
(default 1) each. `contract.effective_workers` never exceeds `cores - 1`,
which leaves a core for the worker's own ffmpeg mastering and for Node. A
request that finds every lane busy answers 429 `{"ok": false, "deferred":
true}`, exactly like a saturated container.
"""

import asyncio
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
    authorized,
    container_cpus,
    cpu_platform,
    env_int,
    handle_speak,
    handle_warm,
    lane_count,
    onnx_threads,
    parse_body,
    pin_onnx_thread_env,
    process_high_water_mb,
    process_rss_mb,
    token_configured,
)

pin_onnx_thread_env()

SCRIPTS_DIR = HERE.parent / "sowell"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))


def load_engine():
    """Assets, sessions, and Drew, all resident before the first request."""
    from onnx_engine import OnnxEngine

    engine = OnnxEngine()
    # A host without Walter's private pack still serves Drew, George, and
    # Heart. A voice whose pack is absent answers a named error instead of
    # stopping the boot.
    stock = os.environ.get("KOKORO_ONNX_DIR", "").strip()
    verify = os.environ.get("KOKORO_ONNX_VERIFY", "1") != "0"
    engine.load_assets(
        Path(stock) if stock else None, verify=verify, require_all=False
    )
    engine.open_sessions()
    # Unset keeps the one shared session (Contabo and the Modal ONNX
    # container). The Cloud Run entry sets this to the lane count: one
    # single-thread session per in-flight section.
    raw_pool = os.environ.get("KOKORO_ORT_SESSIONS", "").strip()
    if raw_pool:
        try:
            pool_n = int(raw_pool)
        except ValueError:
            pool_n = 1
        if pool_n > 1:
            engine.open_session_pool(pool_n)
    if not engine.ensure_drew(verify=verify):
        print(
            "[kokoro-local] Drew is unavailable: " + str(engine.drew_error),
            flush=True,
        )
    return engine


def create_app(engine=None, *, env: dict | None = None):
    """Build the FastAPI app. `engine` is a test seam."""
    from fastapi import FastAPI, Request
    from fastapi.responses import JSONResponse, Response
    from starlette.concurrency import run_in_threadpool

    env = env if env is not None else os.environ
    workers = lane_count(env)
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
        eng = state["engine"]
        drew_sessions = 0
        if eng is not None:
            if getattr(eng, "_drew_pool", None) is not None:
                drew_sessions = int(getattr(eng, "_pool_size", 0) or 0)
            elif getattr(eng, "_drew", None) is not None:
                drew_sessions = 1
        try:
            from onnx_engine import session_option_values

            opts = session_option_values()
        except Exception:
            opts = {}
        cpu = cpu_platform()
        print(
            "[kokoro-local] "
            f"cores={container_cpus()} host_cpus={os.cpu_count()} "
            f"threads={threads} workers={workers} "
            f"omp={os.environ.get('OMP_NUM_THREADS')} "
            f"torch_blocked={getattr(eng, 'torch_blocked', None)} "
            f"drew_sessions={drew_sessions} "
            f"load_s={time.perf_counter() - started:.2f} "
            f"drew={bool(getattr(eng, 'drew_loaded', False))} "
            f"rss_mb={process_high_water_mb():.1f} "
            f"rss_now={process_rss_mb():.1f} "
            f"cpu_model={cpu.get('model', '')!r} "
            f"cpu_flags={','.join(cpu.get('flags') or ())} "
            f"avx512={cpu.get('avx512')} vnni={cpu.get('vnni')} "
            f"amx_int8={cpu.get('amxInt8')} "
            f"session_opts={opts}",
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
        packs = getattr(current, "_packs", {}) if current is not None else {}
        drew_sessions = 0
        if current is not None:
            if getattr(current, "_drew_pool", None) is not None:
                drew_sessions = int(getattr(current, "_pool_size", 0) or 0)
            elif getattr(current, "_drew", None) is not None:
                drew_sessions = 1
        try:
            from onnx_engine import session_option_values

            opts = session_option_values()
        except Exception:
            opts = {}
        cpu = cpu_platform()
        return {
            # Ready means the models are resident and a request can be served.
            "ok": current is not None and getattr(current, "_stock", None) is not None,
            "runtime": "onnx",
            "threads": threads,
            "workers": workers,
            "sessions": int(getattr(current, "_pool_size", 1) or 1) if current is not None else 1,
            "drewSessions": drew_sessions,
            "cores": container_cpus(),
            "hostCpus": os.cpu_count(),
            "ompNumThreads": os.environ.get("OMP_NUM_THREADS"),
            "torchBlocked": bool(getattr(current, "torch_blocked", False)) if current is not None else False,
            "voices": sorted(name for name in packs if name != "drew"),
            "drew": drew,
            "drewError": None if drew else drew_error,
            "rssMb": round(process_high_water_mb(), 1),
            "rssCurrentMb": round(process_rss_mb(), 1),
            "cpuModel": cpu.get("model") or None,
            "cpuFlags": cpu.get("flags") or [],
            "avx512": bool(cpu.get("avx512")),
            "vnni": bool(cpu.get("vnni")),
            "amxInt8": bool(cpu.get("amxInt8")),
            "sessionOptions": opts,
        }

    def run(item: dict, stop: threading.Event | None = None) -> Response:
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
        # a loudnorm pass never idles one of the five lanes. `hand_back` is
        # idempotent because the same release also runs in the finally here.
        handed_back = False

        def hand_back() -> None:
            nonlocal handed_back
            if handed_back:
                return
            handed_back = True
            release_lane()

        try:
            return answer(
                handle_speak(
                    engine_now(),
                    item,
                    lane_free=True,
                    release_lane=hand_back,
                    stop=stop,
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
        # A closed client sets ``stop`` so this instance drops the section
        # and the worker's spillover is the only synthesis that finishes.
        stop = threading.Event()

        async def watch_disconnect() -> None:
            try:
                while not stop.is_set():
                    if await request.is_disconnected():
                        stop.set()
                        return
                    await asyncio.sleep(0.2)
            except asyncio.CancelledError:
                return

        watcher = asyncio.create_task(watch_disconnect())
        try:
            return await run_in_threadpool(run, item, stop)
        finally:
            stop.set()
            watcher.cancel()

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
