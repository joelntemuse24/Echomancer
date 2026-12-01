"""The Kokoro HTTP contract, in one place and without a web framework.

`scripts/kokoro/server.py` is a thin FastAPI wrapper over `handle_*` here, so
the rules can be tested offline with a fake engine, and so the header set the
worker validates (`x-kokoro-voice`, `-speed`, `-runtime`, `-pronunciation`,
`-mp3-bytes`, `-wav-bytes`, `x-sowell-*`) has exactly one definition.

Everything here mirrors `Speaker.speak` in `modal/sowell_worker.py`: the same
status codes, the same JSON bodies, the same header names, the same order of
checks, the same 429 `{"ok": false, "deferred": true}` when a lane is busy,
and the same mastered-bundle body. A caller cannot tell which host answered.

No fastapi, no torch, and no ONNX import at module scope, so a test can import
this with only the standard library (`pack`, `drew`, `timing`, and `master`
are already stdlib-and-numpy).
"""

from __future__ import annotations

import hmac
import json
import os
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

SCRIPTS_DIR = Path(__file__).resolve().parents[1] / "sowell"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

MAX_CHARS = 2000
#: Same string as `KOKORO_BUNDLE_CONTENT_TYPE` in src/lib/tts/kokoro-master.ts.
KOKORO_BUNDLE_CONTENT_TYPE = "application/x-echomancer-kokoro-bundle"
WAV_CONTENT_TYPE = "audio/wav"
JSON_CONTENT_TYPE = "application/json"
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8794
#: Token names the worker may present. The voice tokens are aliases of
#: `KOKORO_TOKEN`: the operator sets one value in whichever names that voice's
#: `.env.worker` already uses.
TOKEN_ENV_NAMES = ("KOKORO_TOKEN", "SOWELL_TOKEN", "DREW_TOKEN", "GEORGE_TOKEN", "HEART_TOKEN")
#: Lanes when `KOKORO_LOCAL_CONCURRENCY` is unset.
WORKERS_DEFAULT = 5
WORKERS_CEILING = 8


def env_int(env: dict | None, name: str, default: int) -> int:
    raw = str((env if env is not None else os.environ).get(name, "")).strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return default
    return value


def onnx_threads(env: dict | None = None) -> int:
    """Intra-op threads per session. One per lane is the measured shape."""
    return max(1, min(8, env_int(env, "KOKORO_ONNX_THREADS", 1)))


# OpenMP/BLAS/MKL read these at import time. Unset, they default to
# os.cpu_count() — on Cloud Run that is the node (often 10), not the
# instance quota. Eight 8×1 sessions would then oversubscribe the 8 vCPUs.
# Fill only missing names so an operator can still override.
ONNX_THREAD_ENV_NAMES = (
    "OMP_NUM_THREADS",
    "OPENBLAS_NUM_THREADS",
    "MKL_NUM_THREADS",
    "NUMEXPR_NUM_THREADS",
    "VECLIB_MAXIMUM_THREADS",
)


def pin_onnx_thread_env(env: dict | None = None) -> int:
    """Set OMP/BLAS/MKL pools to ``KOKORO_ONNX_THREADS`` (default 1).

    Must run before numpy, onnxruntime, or spaCy are imported. Returns the
    thread count that was applied.
    """
    source = env if env is not None else os.environ
    n = onnx_threads(source)
    value = str(n)
    for name in ONNX_THREAD_ENV_NAMES:
        if not str(source.get(name, "")).strip():
            source[name] = value
    if not str(source.get("KMP_BLOCKTIME", "")).strip():
        source["KMP_BLOCKTIME"] = "0"
    if not str(source.get("OMP_WAIT_POLICY", "")).strip():
        source["OMP_WAIT_POLICY"] = "PASSIVE"
    return n


#: Default lanes on a dedicated container. 8×1 (eight single-thread
#: sessions) was the fastest CPU layout; a bigger machine still starts at 8
#: and scales out by instances. ``KOKORO_CONCURRENCY`` may ask for up to
#: ``DEDICATED_CEILING`` when the machine has the cores.
DEDICATED_DEFAULT_CAP = 8
DEDICATED_CEILING = 16


def _parse_cpu_allocation(raw: str) -> int | None:
    """``8``, ``8.0``, or Cloud Run millicores ``8000m``."""
    text = (raw or "").strip().lower()
    if not text:
        return None
    try:
        if text.endswith("m") and text[:-1].isdigit():
            millis = int(text[:-1])
            return max(1, millis // 1000) if millis >= 1000 else 1
        value = float(text)
    except ValueError:
        return None
    if value <= 0:
        return None
    return max(1, int(value))


def _allocated_cpus(env: dict | None = None) -> int | None:
    source = env if env is not None else os.environ
    for name in ("KOKORO_CPUS", "CLOUD_RUN_CPU"):
        parsed = _parse_cpu_allocation(str(source.get(name, "")).strip())
        if parsed is not None:
            return parsed
    return None


def container_cpus(
    cores: int | None = None,
    cpu_max: str | None = None,
    env: dict | None = None,
) -> int:
    """vCPUs this container may use.

    An explicit ``cores`` is the test seam. Otherwise a cgroup v2 ``cpu.max``
    quota is the instance size. ``os.cpu_count()`` on Cloud Run can be the
    node rather than the instance, which would either start too many sessions
    or clamp an 8-vCPU service down to 2 lanes. Gen2 often exposes
    ``cpu.max`` as ``max <period>``; ``KOKORO_CPUS`` (or ``CLOUD_RUN_CPU``)
    is then the allocated size.
    """
    if cores is not None:
        return max(1, int(cores))
    total = max(1, os.cpu_count() or 1)
    text = cpu_max
    if text is None:
        try:
            text = Path("/sys/fs/cgroup/cpu.max").read_text(encoding="utf-8")
        except OSError:
            allocated = _allocated_cpus(env)
            return allocated if allocated is not None else total
    parts = text.split()
    if len(parts) != 2 or parts[0] == "max":
        allocated = _allocated_cpus(env)
        return allocated if allocated is not None else total
    try:
        quota = int(parts[0])
        period = int(parts[1])
    except ValueError:
        return total
    if quota <= 0 or period <= 0:
        return total
    return max(1, quota // period)


def dedicated_workers(env: dict | None = None, cores: int | None = None) -> int:
    """Lanes for a container that does not share the box with the worker.

    One lane per vCPU, defaulting to at most 8, and never above the core
    count or ``DEDICATED_CEILING``. The Contabo server keeps
    ``effective_workers`` (``cores - 1``) so ffmpeg and Node still have a core.
    """
    total = container_cpus(cores)
    default = min(DEDICATED_DEFAULT_CAP, total)
    requested = env_int(env, "KOKORO_CONCURRENCY", default)
    return max(1, min(DEDICATED_CEILING, total, requested))


def lane_count(env: dict | None = None, cores: int | None = None) -> int:
    """Which lane plan this process is. Dedicated only when asked."""
    source = env if env is not None else os.environ
    mode = str(source.get("KOKORO_SERVE", "")).strip().lower()
    if mode in ("dedicated", "cloudrun", "container"):
        return dedicated_workers(source, cores)
    return effective_workers(source, cores)


def effective_workers(env: dict | None = None, cores: int | None = None) -> int:
    """Lanes to serve at once, kept inside `cores - 1` for the worker's CPU.

    `threads * workers <= cores - 1`, so five one-thread lanes on the six-core
    Contabo box leave one core for ffmpeg mastering and for Node. An explicit
    `KOKORO_LOCAL_CONCURRENCY` is clamped to that budget rather than allowed
    to oversubscribe the host.
    """
    total = max(1, int(cores if cores is not None else (os.cpu_count() or 1)))
    budget = max(1, total - 1)
    threads = onnx_threads(env)
    ceiling = max(1, budget // threads)
    requested = env_int(env, "KOKORO_LOCAL_CONCURRENCY", min(WORKERS_DEFAULT, ceiling))
    return max(1, min(WORKERS_CEILING, ceiling, requested))


def token_configured(env: dict | None = None) -> bool:
    source = env if env is not None else os.environ
    return any(str(source.get(name, "")).strip() for name in TOKEN_ENV_NAMES)


def authorized(presented: str, env: dict | None = None) -> bool:
    source = env if env is not None else os.environ
    offered = presented if isinstance(presented, str) else ""
    for name in TOKEN_ENV_NAMES:
        expected = str(source.get(name, ""))
        if expected and hmac.compare_digest(offered, f"Bearer {expected}"):
            return True
    return False


# SIMD flags that change whether int8/fp16 ONNX kernels are fast or a loss.
CPU_FLAG_NAMES = (
    "avx",
    "avx2",
    "fma",
    "avx512f",
    "avx512dq",
    "avx512bw",
    "avx512vl",
    "avx512_vnni",
    "avx512_bf16",
    "avx_vnni",
    "amx_tile",
    "amx_int8",
    "amx_bf16",
)


def cpu_platform(cpuinfo: str | None = None) -> dict:
    """Host CPU model and the SIMD flags that matter for ORT CPU kernels.

    ``avx512`` / ``vnni`` / ``amxInt8`` are the short answers for whether
    a quantized graph is likely to beat fp32 on this host.
    """
    text = cpuinfo
    if text is None:
        try:
            text = Path("/proc/cpuinfo").read_text(encoding="utf-8")
        except OSError:
            text = ""
    model = ""
    flags: set[str] = set()
    for line in text.splitlines():
        if line.startswith("model name") and not model:
            model = line.split(":", 1)[1].strip()
        elif line.startswith("flags") or line.startswith("Features"):
            flags.update(line.split(":", 1)[1].split())
    present = [name for name in CPU_FLAG_NAMES if name in flags]
    return {
        "model": model,
        "flags": present,
        "avx512": "avx512f" in flags,
        "vnni": "avx512_vnni" in flags or "avx_vnni" in flags,
        "amxInt8": "amx_int8" in flags,
    }


def process_rss_mb() -> float:
    """Current RSS of this process, in MiB (not the high-water mark)."""
    try:
        for line in Path("/proc/self/status").read_text().splitlines():
            if line.startswith("VmRSS:"):
                return int(line.split()[1]) / 1024
    except (OSError, ValueError, IndexError):
        return 0.0
    return 0.0


def process_high_water_mb() -> float:
    """Peak RSS of this process, in MiB."""
    try:
        import resource

        rss_kb = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        if rss_kb > 0:
            return rss_kb / 1024
    except (OSError, ValueError, AttributeError):
        pass
    try:
        for line in Path("/proc/self/status").read_text().splitlines():
            if line.startswith("VmHWM:"):
                kb = int(line.split()[1])
                if kb > 0:
                    return kb / 1024
    except (OSError, ValueError, IndexError):
        return 0.0
    return 0.0


def cgroup_peak_mb() -> float | None:
    for path in (
        "/sys/fs/cgroup/memory.peak",
        "/sys/fs/cgroup/memory/memory.max_usage_in_bytes",
    ):
        try:
            raw = Path(path).read_text().strip()
        except OSError:
            continue
        if raw.isdigit() and int(raw) > 0:
            return int(raw) / (1024 * 1024)
    rss = process_high_water_mb()
    return rss if rss > 0 else None


@dataclass
class Result:
    """One HTTP answer, independent of any framework."""

    status: int
    body: bytes
    media_type: str
    headers: dict[str, str] = field(default_factory=dict)

    def json(self) -> dict:
        return json.loads(self.body.decode("utf-8"))


def _json(status: int, payload: dict) -> Result:
    return Result(
        status=status,
        body=json.dumps(payload).encode("utf-8"),
        media_type=JSON_CONTENT_TYPE,
    )


def unauthorized() -> Result:
    return _json(401, {"ok": False, "error": "unauthorized"})


def parse_body(raw: bytes) -> dict | Result:
    """The JSON object, or a 400 `Result`."""
    try:
        item = json.loads(raw.decode("utf-8"))
    except (json.JSONDecodeError, UnicodeDecodeError):
        return _json(400, {"ok": False, "error": "body is not JSON"})
    if not isinstance(item, dict):
        return _json(400, {"ok": False, "error": "body is not an object"})
    return item


def handle_warm(*, lane_free: bool) -> Result:
    """`{warm: true}`. No audio; startup has already loaded the models."""
    if not lane_free:
        return _json(200, {"ok": True, "state": "busy"})
    return _json(200, {"ok": True, "state": "warm"})


def handle_speak(
    engine,
    item: dict,
    *,
    lane_free: bool = True,
    release_lane: Callable[[], None] | None = None,
    stop=None,
) -> Result:
    """One synthesis request. `lane_free` is the caller's concurrency gate.

    `release_lane` is called after speech and before ffmpeg mastering, the
    same point the container frees its semaphore, so a loudnorm pass does not
    idle one of the five lanes.
    """
    text = str(item.get("text") or "")
    if not text.strip() or len(text) > MAX_CHARS:
        return _json(400, {"ok": False, "error": "text cap"})
    from pack import PackError, canonical_kokoro_voice

    try:
        voice = canonical_kokoro_voice(str(item.get("voice") or "am_sowell"))
    except PackError:
        return _json(400, {"ok": False, "error": "voice is not allowed"})
    from drew import DREW_VOICE_ID

    if voice == DREW_VOICE_ID and not engine.ensure_drew():
        return _json(
            503,
            {
                "ok": False,
                "error": "Drew weights are not mounted",
                "code": "DREW_UNAVAILABLE",
            },
        )
    # Missing means stock. Only an explicit "G" edits F0, and this server's
    # env is not consulted: the cache key lives in the worker that sent this.
    raw_prosody = item.get("prosody", None)
    if raw_prosody is None or raw_prosody == "":
        prosody = ""
    elif raw_prosody == "G":
        prosody = "G"
    else:
        return _json(400, {"ok": False, "error": "prosody is not supported"})
    if prosody:
        # Same refusal the ONNX container gives: G is a torch forward hook.
        return _json(400, {"ok": False, "error": "prosody G needs KOKORO_RUNTIME=torch"})
    recipe = item.get("master")
    if recipe is not None and not isinstance(recipe, dict):
        return _json(400, {"ok": False, "error": "master is not an object"})
    if not lane_free:
        return _json(429, {"ok": False, "deferred": True})

    try:
        wav, report = engine.speak(text, voice, item.get("speed", 1.0), stop=stop)
        if len(wav) < 1000:
            return _json(500, {"ok": False, "error": "empty audio"})
        from timing import timing_headers

        from pronounce import PRONUNCIATION_ID

        headers = timing_headers(report)
        headers["x-kokoro-voice"] = str(report.get("voice") or voice)
        headers["x-kokoro-speed"] = str(report.get("speed") or 1.0)
        # The cache key ends in this id. A server that omits it is the lexicon
        # from before it, and the worker must not store that audio.
        headers["x-kokoro-pronunciation"] = PRONUNCIATION_ID
        if report.get("prosody"):
            headers["x-kokoro-prosody"] = str(report["prosody"])
        headers["x-kokoro-runtime"] = "onnx"
        headers["x-kokoro-rss-mb"] = f"{process_high_water_mb():.0f}"
        peak = cgroup_peak_mb()
        if peak is not None:
            headers["x-kokoro-cgroup-mb"] = f"{peak:.0f}"
        if recipe is not None:
            from master import MasterError, master_wav

            # Speech is done; ffmpeg is another process. The lane goes back
            # now, as it does in the container.
            if release_lane is not None:
                release_lane()
            import subprocess
            import time

            started = time.perf_counter()
            try:
                mp3, info = master_wav(wav, float(report.get("seconds") or 0), recipe)
            except (MasterError, OSError, subprocess.SubprocessError) as err:
                # The worker masters the WAV on the CPU app, as before.
                headers["x-kokoro-master-error"] = str(err)[:200].replace("\n", " ")
            else:
                headers["x-kokoro-master"] = str(info.get("plan"))
                headers["x-kokoro-master-seconds"] = f"{time.perf_counter() - started:.3f}"
                headers["x-kokoro-mp3-bytes"] = str(len(mp3))
                headers["x-kokoro-wav-bytes"] = str(len(wav))
                return Result(
                    status=200,
                    body=mp3 + wav,
                    media_type=KOKORO_BUNDLE_CONTENT_TYPE,
                    headers=headers,
                )
        return Result(
            status=200, body=wav, media_type=WAV_CONTENT_TYPE, headers=headers
        )
    except Exception as err:  # same shape as the container's 500
        return _json(500, {"ok": False, "error": str(err)[:300]})
