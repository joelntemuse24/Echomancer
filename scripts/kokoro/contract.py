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
TOKEN_ENV_NAMES = (
    "KOKORO_TOKEN",
    "SOWELL_TOKEN",
    "DREW_TOKEN",
    "ARTHUR_TOKEN",
    "HEART_TOKEN",
)
#: Lanes when `KOKORO_LOCAL_CONCURRENCY` is unset and `KOKORO_LOCAL=1`.
WORKERS_DEFAULT = 5
WORKERS_CEILING = 8
#: Opener mode (Modal stays the fleet; only section 0 uses this daemon).
#: One request at a time, so the spare cores go to ORT intra-op threads.
OPENER_WORKERS_DEFAULT = 1
OPENER_THREADS_DEFAULT = 4
LOCAL_FLEET_THREADS_DEFAULT = 1
THREAD_ENV_NAMES = (
    "OMP_NUM_THREADS",
    "OPENBLAS_NUM_THREADS",
    "MKL_NUM_THREADS",
    "NUMEXPR_NUM_THREADS",
)


def env_int(env: dict | None, name: str, default: int) -> int:
    raw = str((env if env is not None else os.environ).get(name, "")).strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return default
    return value


def worker_env_path() -> Path:
    """`.env.worker` beside the checkout, or `WORKER_ENV_FILE` when set."""
    override = str(os.environ.get("WORKER_ENV_FILE", "")).strip()
    if override:
        return Path(override)
    return Path(__file__).resolve().parents[2] / ".env.worker"


def dotenv_value(path: Path, name: str) -> str:
    """Read one key from a dotenv file. Missing files and other keys are empty."""
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return ""
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if stripped.startswith("export "):
            stripped = stripped[7:].strip()
        if "=" not in stripped:
            continue
        key, _, value = stripped.partition("=")
        if key.strip() != name:
            continue
        return value.strip().strip("'").strip('"')
    return ""


def local_fleet_mode(env: dict | None = None) -> bool:
    """True when this host speaks every Kokoro section, not just the opener.

    The take-home worker loads `KOKORO_LOCAL` from `.env.worker`. The daemon
    is a separate pm2 process, so an unset process value still reads that
    file. An explicit map passed by a test does not.
    """
    source = env if env is not None else os.environ
    raw = str(source.get("KOKORO_LOCAL", "")).strip()
    if raw:
        return raw == "1"
    if env is None or env is os.environ:
        return dotenv_value(worker_env_path(), "KOKORO_LOCAL") == "1"
    return False


def onnx_threads(env: dict | None = None) -> int:
    """Intra-op threads per session.

    Opener mode defaults to 4: the worker sends one section-0 request, so the
    six-core Contabo box can spend four cores on that forward. Local-fleet
    mode (`KOKORO_LOCAL=1`) keeps one thread per lane. An explicit
    `KOKORO_ONNX_THREADS` always wins.
    """
    default = LOCAL_FLEET_THREADS_DEFAULT if local_fleet_mode(env) else OPENER_THREADS_DEFAULT
    return max(1, min(8, env_int(env, "KOKORO_ONNX_THREADS", default)))


def apply_thread_env(env: dict | None = None) -> int:
    """Pin BLAS/OpenMP pools to the ORT intra-op count before the graph loads.

    ONNX Runtime reads `intra_op_num_threads` from SessionOptions. NumPy and
    the BLAS underneath it read these process env vars at import, so they
    have to be set before `onnx_engine` is imported. An already-set value is
    left alone.
    """
    threads = onnx_threads(env)
    target = env if env is not None else os.environ
    value = str(threads)
    # The engine reads this name. Leaving it unset would keep ORT at its
    # own default of 1 even after the BLAS pools were widened.
    if not str(target.get("KOKORO_ONNX_THREADS", "")).strip():
        target["KOKORO_ONNX_THREADS"] = value
    for name in THREAD_ENV_NAMES:
        if not str(target.get(name, "")).strip():
            target[name] = value
    return threads


def effective_workers(env: dict | None = None, cores: int | None = None) -> int:
    """Lanes to serve at once, kept inside `cores - 1` for the worker's CPU.

    `threads * workers <= cores - 1`. Opener mode on the six-core Contabo box
    is one lane of four threads. Local-fleet mode is five one-thread lanes.
    An explicit `KOKORO_LOCAL_CONCURRENCY` is clamped to that budget rather
    than allowed to oversubscribe the host.
    """
    total = max(1, int(cores if cores is not None else (os.cpu_count() or 1)))
    budget = max(1, total - 1)
    threads = onnx_threads(env)
    ceiling = max(1, budget // threads)
    default = WORKERS_DEFAULT if local_fleet_mode(env) else OPENER_WORKERS_DEFAULT
    requested = env_int(env, "KOKORO_LOCAL_CONCURRENCY", min(default, ceiling))
    return max(1, min(WORKERS_CEILING, ceiling, requested))


def token_configured(env: dict | None = None) -> bool:
    source = env if env is not None else os.environ
    return any(str(source.get(name, "")).strip() for name in TOKEN_ENV_NAMES)


def authorized(presented: str, env: dict | None = None) -> bool:
    source = env if env is not None else os.environ
    for name in TOKEN_ENV_NAMES:
        expected = str(source.get(name, ""))
        if expected and presented == f"Bearer {expected}":
            return True
    return False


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
) -> Result:
    """One synthesis request. `lane_free` is the caller's concurrency gate.

    `release_lane` is called after speech and before the MP3 encode, the
    same point the container frees its semaphore, so that encode does not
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
    from arthur import ARTHUR_VOICE_ID
    from drew import DREW_VOICE_ID
    from prosody_rules import fujisaki_request_prosody

    if voice == DREW_VOICE_ID and not engine.ensure_drew():
        return _json(
            503,
            {
                "ok": False,
                "error": "Drew weights are not mounted",
                "code": "DREW_UNAVAILABLE",
            },
        )
    if voice == ARTHUR_VOICE_ID and not engine.ensure_arthur():
        return _json(
            503,
            {
                "ok": False,
                "error": "Arthur weights are not mounted",
                "code": "ARTHUR_UNAVAILABLE",
            },
        )
    # Missing means stock, except Drew: a missing field or a leftover
    # fujisaki-v1 request is remapped to G. Fujisaki is Arthur-only, so a
    # leftover fujisaki-v1 for Heart or Walter becomes stock. `prosody: ""`
    # still forces the stock forward. This server's env is not consulted:
    # the cache key lives in the worker that sent this.
    raw_prosody = item.get("prosody", None)
    if raw_prosody is None or raw_prosody == "":
        prosody = ""
    elif raw_prosody == "G":
        prosody = "G"
    elif raw_prosody == "fujisaki-v1":
        prosody = "fujisaki-v1"
    else:
        return _json(400, {"ok": False, "error": "prosody is not supported"})
    remapped = fujisaki_request_prosody(voice, None if raw_prosody is None else prosody)
    prosody = "" if remapped is None else remapped
    if prosody and not (prosody == "G" and voice == DREW_VOICE_ID):
        # Drew G runs on ONNX via the two-stage export (F0 edited between
        # the pre and dec graphs). Arthur's Fujisaki, and G on any other
        # voice, still need the torch forward.
        needed = (
            "prosody fujisaki-v1 needs KOKORO_RUNTIME=torch"
            if prosody == "fujisaki-v1"
            else "prosody G needs KOKORO_RUNTIME=torch"
        )
        return _json(400, {"ok": False, "error": needed})
    recipe = item.get("master")
    if recipe is not None and not isinstance(recipe, dict):
        return _json(400, {"ok": False, "error": "master is not an object"})
    if not lane_free:
        return _json(429, {"ok": False, "deferred": True})

    try:
        wav, report = engine.speak(text, voice, item.get("speed", 1.0), prosody=prosody)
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
        # Track 8 proof. An older Arthur export omits this, and the worker
        # must not store that audio under the `-t8p` cache key.
        if report.get("arthurProsody"):
            headers["x-kokoro-arthur-prosody"] = str(report["arthurProsody"])
        # Stock Kokoro plus the denoised pack. A blend export omits this,
        # and the worker must not store that audio under the new key.
        if report.get("arthurWeights"):
            headers["x-kokoro-arthur-weights"] = str(report["arthurWeights"])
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
