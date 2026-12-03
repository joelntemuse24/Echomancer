"""Kokoro HTTP server for a dedicated container (Cloud Run, Koyeb, Scaleway).

Same app as ``server.py``. This entry binds ``0.0.0.0`` and ``$PORT`` (Cloud
Run's contract), sizes one single-thread ORT session per vCPU lane, and
loads weights from a mount or ``KOKORO_WEIGHTS_URL`` before it listens.

The Contabo process keeps ``python scripts/kokoro/server.py``, which refuses
any bind that is not loopback.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from contract import dedicated_workers, env_int, pin_onnx_thread_env  # noqa: E402

# Before weights/numpy/ORT: OpenMP and MKL size their pools at import.
pin_onnx_thread_env()

from weights import WeightError, prepare_models  # noqa: E402


def listen_address(env: dict | None = None) -> tuple[str, int]:
    """Cloud Run sets ``PORT`` and sends traffic to ``0.0.0.0``."""
    source = env if env is not None else os.environ
    host = str(source.get("KOKORO_HOST", "")).strip() or "0.0.0.0"
    if str(source.get("PORT", "")).strip():
        port = env_int(source, "PORT", 8080)
    else:
        port = env_int(source, "KOKORO_PORT", 8080)
    return host, port


def configure(env: dict | None = None) -> tuple[str, int, int]:
    """Weights, lane count, and the session pool. Returns host, port, lanes."""
    source = env if env is not None else os.environ
    source["KOKORO_SERVE"] = "dedicated"
    source.setdefault("KOKORO_STAGE_WEIGHTS", "1")
    source.setdefault("KOKORO_ONNX_THREADS", "1")
    pin_onnx_thread_env(source)
    prepare_models(source)
    workers = dedicated_workers(source)
    source["KOKORO_CONCURRENCY"] = str(workers)
    source.setdefault("KOKORO_ORT_SESSIONS", str(workers))
    host, port = listen_address(source)
    return host, port, workers


def main() -> int:
    try:
        host, port, workers = configure(os.environ)
    except WeightError as err:
        print(f"[kokoro] {err}", flush=True)
        return 1
    # Import after configure: ``server.app`` is built at import from the env.
    # Block torch before server/misaki/spaCy import so thinc cannot load it.
    from onnx_engine import block_torch_import

    block_torch_import()
    from server import create_app

    import uvicorn

    print(
        f"[kokoro] listen={host}:{port} lanes={workers} "
        f"sessions={os.environ.get('KOKORO_ORT_SESSIONS', '1')}",
        flush=True,
    )
    uvicorn.run(
        create_app(),
        host=host,
        port=port,
        log_level="warning",
        access_log=False,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
