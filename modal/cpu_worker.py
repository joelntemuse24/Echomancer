"""CPU workers on Modal: extract, text prep, section master, local Whisper,
final concat, and the OmniVoice clone reference cut (Cohere Transcribe 2
Nano, baked into the image).

This is a separate app from OmniVoice and Kokoro. Deploying it does not
reset the GPU autoscaler. There is no GPU on this app.

    modal deploy modal/cpu_worker.py

The container runs `src/worker/cpu-once.ts`, which claims the `cpu_tasks`
row and reads and writes object storage. It does not share a temp
directory with the take-home VM.

Scale to zero: `min_containers` is 0. Modal scales the fleet to the
workspace account limit. There is no container-count ceiling.
`CPU_FUNCTION_CPU` and `CPU_FUNCTION_MEMORY_MB` are the
per-container billing dimensions. `CPU_SCALEDOWN_SECONDS` (default 10,
clamped to Modal's 2..1200) is how long an idle container stays up. Idle
cost is zero once the container is gone. A create-flow warm that must
outlive this window is refreshed by the take-home worker
(`CPU_SCALEDOWN_SECONDS` on that process); this file does not record a
measured dollar figure. A body of `{"warm": true}` spawns the work container and returns
without a task.

The image does not download Whisper weights. The first QA task on a
deployed container fetches the `base` model into that container. That
fetch is a deploy-smoke step, not part of building this file.

Modal refuses a Function image when `python -VV` cannot see an
interpreter (`unable to determine the version of Python`). The
Dockerfile therefore puts `python` and `pip` on PATH as the apt
interpreter that also has faster-whisper. `add_python` is not used:
it would install a second Python over `/usr/local` and the QA child
(`python3`) would miss faster-whisper. `.pip_install` is the next
Dockerfile layer (`RUN python -m pip install ...`) on that same
interpreter. It does not pass `--break-system-packages`. Debian's
PEP 668 marker rejected that layer on image im-dGus2sr59aVrvZXCXtfKyK.
The Dockerfile removes the marker and sets `PIP_BREAK_SYSTEM_PACKAGES`
and `UV_BREAK_SYSTEM_PACKAGES`, so this FastAPI layer and Modal's
later `uv pip install --system` client layer both install here. A venv
would not: `--system` still targets apt Python.

The web endpoint returns 202 after `work.spawn`. The child runs in that
spawned function, so cancelling the HTTP input does not cancel the work.

Extract does not start a new Node process per task. The container keeps
one `cpu-once.ts --serve` process and sends it the task id. Master,
prep, concat, whisper, and the reference cut still spawn
`cpu-once.ts <taskId>` and wait for that process to exit. A
`{"warm": true}` body starts the extract process so the next extract on
this container does not pay the tsx load. `min_containers` stays 0.
There is no concurrency ceiling here: Modal scales one container per
placed task (prep dispatches included) to the workspace account limit.

Secret `echomancer-cpu` (create it in Modal; do not commit the values):
    TURSO_DATABASE_URL, TURSO_AUTH_TOKEN
    R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME
    MODAL_CPU_TOKEN
    WORKER=1
    CPU_RUNNER=local
"""

from __future__ import annotations

import os
import select
import signal
import subprocess
import threading
import time
from pathlib import Path

import modal
from fastapi import Request
from fastapi.responses import JSONResponse

APP_NAME = os.environ.get("CPU_APP_NAME", "echomancer-cpu")
CPU = float(os.environ.get("CPU_FUNCTION_CPU", "2"))
MEMORY_MB = int(os.environ.get("CPU_FUNCTION_MEMORY_MB", "4096"))
# Section work (master, whisper, extract). Concat has its own longer budget.
TIMEOUT_S = int(os.environ.get("CPU_FUNCTION_TIMEOUT_S", "900"))
CONCAT_TIMEOUT_S = int(os.environ.get("CPU_CONCAT_TIMEOUT_S", "3600"))
# Modal's allowed scaledown_window, in seconds. 10s is the idle tail after
# real work. The 5-minute New Book warm is a keepalive on the worker, not a
# longer window on every extract, master, and concat container.
SCALEDOWN_MIN = 2
SCALEDOWN_MAX = 1200
SCALEDOWN_DEFAULT = 10


def scaledown_seconds(env: dict | None = None) -> int:
    """Deploy-time `scaledown_window`, clamped to Modal's 2..1200. Default 10."""
    raw = (env or os.environ).get("CPU_SCALEDOWN_SECONDS", "")
    try:
        n = int(str(raw).strip())
    except (TypeError, ValueError):
        n = SCALEDOWN_DEFAULT
    return max(SCALEDOWN_MIN, min(SCALEDOWN_MAX, n))


SCALEDOWN_S = scaledown_seconds()
# The function stays alive for the longest task. Section children are
# killed at TIMEOUT_S. This number is not a dollar cap.
FUNCTION_TIMEOUT_S = max(TIMEOUT_S, CONCAT_TIMEOUT_S)

# Context is the repository root, not workers/cpu/. The Dockerfile copies
# package.json and the app from that root. Modal otherwise uses the
# Dockerfile's own directory, and the image would not contain the worker.
# FastAPI is the next image layer. Pin matches the other Modal web images. The
# Dockerfile has already made this apt interpreter accept that pip
# (and a later uv --system install) without a per-layer flag.
_ROOT = Path(__file__).resolve().parents[1]
image = modal.Image.from_dockerfile(
    _ROOT / "workers" / "cpu" / "Dockerfile",
    context_dir=_ROOT,
).pip_install("fastapi[standard]==0.115.6")

app = modal.App(APP_NAME)

# The web function returns 202 and spawns `work`. The stitch runs on
# that input, so cancelling the HTTP call does not stop it.
def _child_budget(task_id: str) -> int:
    if task_id.startswith("concat:"):
        return CONCAT_TIMEOUT_S
    return TIMEOUT_S


def _authorized(request: Request) -> bool:
    expected = os.environ.get("MODAL_CPU_TOKEN", "")
    if not expected:
        return False
    header = request.headers.get("authorization", "")
    return header == f"Bearer {expected}"


_FUNCTION = dict(
    image=image,
    cpu=CPU,
    memory=MEMORY_MB,
    timeout=FUNCTION_TIMEOUT_S,
    min_containers=0,
    scaledown_window=SCALEDOWN_S,
    secrets=[modal.Secret.from_name("echomancer-cpu")],
)


def _child_env(owner: str, task_id: str) -> dict:
    env = os.environ.copy()
    env["CPU_RUNNER"] = "local"
    env["CPU_HOST_ID"] = os.environ.get("MODAL_TASK_ID") or "modal-cpu"
    env["CPU_TASK_OWNER"] = owner
    env["CPU_TASK_DEADLINE_S"] = str(_child_budget(task_id))
    env["WORKER"] = "1"
    return env


def _oneshot_argv(task_id: str) -> list[str]:
    return [
        "node",
        "--import",
        "tsx",
        "/opt/echomancer/src/worker/cpu-once.ts",
        task_id,
    ]


def _serve_argv() -> list[str]:
    return [
        "node",
        "--import",
        "tsx",
        "/opt/echomancer/src/worker/cpu-once.ts",
        "--serve",
    ]


def _execute(task_id: str, owner: str, popen=subprocess.Popen) -> dict:
    env = _child_env(owner, task_id)
    budget = _child_budget(task_id)
    proc = popen(
        _oneshot_argv(task_id),
        cwd="/opt/echomancer",
        env=env,
        start_new_session=True,
    )
    try:
        code = proc.wait(timeout=max(30, budget - 30))
    except subprocess.TimeoutExpired:
        os.killpg(proc.pid, signal.SIGKILL)
        proc.wait(timeout=10)
        return {"ok": False, "deferred": True}
    if code == 75:
        return {"ok": False, "deferred": True}
    if code != 0:
        return {"ok": False, "code": code}
    return {"ok": True, "taskId": task_id}


class _NodeServe:
    """One Node process for every extract on this container."""

    def __init__(
        self,
        argv: list[str] | None = None,
        popen=subprocess.Popen,
        cwd: str = "/opt/echomancer",
    ):
        self._argv = argv if argv is not None else _serve_argv()
        self._popen = popen
        self._cwd = cwd
        self._lock = threading.RLock()
        self.proc: subprocess.Popen | None = None
        self._read_fd: int | None = None
        self._pending = b""
        self.starts = 0

    def stop(self) -> None:
        proc = self.proc
        self.proc = None
        self._pending = b""
        if self._read_fd is not None:
            os.close(self._read_fd)
            self._read_fd = None
        if proc is None or proc.poll() is not None:
            return
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            proc.kill()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            pass

    def _read_mark(self, timeout: float) -> str:
        fd = self._read_fd
        if fd is None:
            raise EOFError("cpu serve closed")
        deadline = time.monotonic() + timeout
        while True:
            while b"\n" in self._pending:
                line, self._pending = self._pending.split(b"\n", 1)
                text = line.decode("utf-8", "replace")
                if text.startswith("CPU_SERVE "):
                    return text[len("CPU_SERVE ") :].strip()
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("cpu serve")
            ready, _, _ = select.select([fd], [], [], remaining)
            if not ready:
                raise TimeoutError("cpu serve")
            chunk = os.read(fd, 4096)
            if not chunk:
                raise EOFError("cpu serve closed")
            self._pending += chunk

    def ensure(self, timeout: float) -> subprocess.Popen:
        with self._lock:
            if self.proc is not None and self.proc.poll() is None and self._read_fd is not None:
                return self.proc
            self.stop()
            read_fd, write_fd = os.pipe()
            os.set_inheritable(write_fd, True)
            env = _child_env("", "extract:serve")
            env["CPU_SERVE_FD"] = str(write_fd)
            try:
                proc = self._popen(
                    self._argv,
                    cwd=self._cwd,
                    env=env,
                    stdin=subprocess.PIPE,
                    stdout=None,
                    stderr=None,
                    start_new_session=True,
                    pass_fds=(write_fd,),
                )
            except Exception:
                os.close(read_fd)
                os.close(write_fd)
                raise
            os.close(write_fd)
            self.proc = proc
            self._read_fd = read_fd
            self._pending = b""
            self.starts += 1
            try:
                status = self._read_mark(timeout)
            except Exception:
                self.stop()
                raise
            if status != "ready":
                self.stop()
                raise RuntimeError(f"cpu serve {status}")
            return proc

    def run(self, task_id: str, owner: str, timeout: float | None = None) -> dict:
        budget = timeout if timeout is not None else max(30, _child_budget(task_id) - 30)
        with self._lock:
            try:
                proc = self.ensure(budget)
            except Exception:
                return {"ok": False, "deferred": True}
            if proc.stdin is None:
                self.stop()
                return {"ok": False, "deferred": True}
            try:
                proc.stdin.write(f"{task_id}\t{owner}\n".encode())
                proc.stdin.flush()
                status = self._read_mark(budget)
            except Exception:
                self.stop()
                return {"ok": False, "deferred": True}
            if status == "deferred":
                return {"ok": False, "deferred": True}
            if status == "done":
                return {"ok": True, "taskId": task_id}
            return {"ok": False, "code": 1}


_SERVE = _NodeServe()


def _run_extract(task_id: str, owner: str) -> dict:
    return _SERVE.run(task_id, owner)


@app.function(**_FUNCTION)
def work(item: dict) -> dict:
    """Run one placed cpu_tasks row. This input is not the HTTP request."""
    if item.get("warm") is True:
        # Load tsx once, while this container is already up, so the next
        # extract does not boot a Node process of its own.
        try:
            _SERVE.ensure(TIMEOUT_S)
        except Exception:
            return {"ok": False, "state": "warm"}
        return {"ok": True, "state": "warm"}
    task_id = str(item.get("taskId") or "")
    owner = str(item.get("ownerToken") or "")
    if not task_id or "/" in task_id or ".." in task_id or len(task_id) > 200:
        return {"ok": False, "error": "bad task"}
    if not owner or len(owner) > 80 or any(ch not in "0123456789abcdef" for ch in owner):
        return {"ok": False, "error": "bad owner"}
    # Extract reuses the process started above. Every other kind still
    # exits a fresh cpu-once, so mastering and concat are unchanged.
    if task_id.startswith("extract:"):
        return _run_extract(task_id, owner)
    return _execute(task_id, owner)


@app.function(**_FUNCTION)
@modal.fastapi_endpoint(method="POST", docs=False)
def run(item: dict, request: Request):
    """Accept one placement and hand it to `work`. Returns before the child exits."""
    if not _authorized(request):
        return JSONResponse({"ok": False, "error": "unauthorized"}, status_code=401)
    if item.get("warm") is True:
        work.spawn({"warm": True})
        return {"ok": True, "state": "warm"}
    task_id = str(item.get("taskId") or "")
    owner = str(item.get("ownerToken") or "")
    if not task_id or "/" in task_id or ".." in task_id or len(task_id) > 200:
        return JSONResponse({"ok": False, "error": "bad task"}, status_code=400)
    if not owner or len(owner) > 80 or any(ch not in "0123456789abcdef" for ch in owner):
        return JSONResponse({"ok": False, "error": "bad owner"}, status_code=400)
    work.spawn({"taskId": task_id, "ownerToken": owner})
    return JSONResponse(
        {"ok": True, "accepted": True, "taskId": task_id},
        status_code=202,
    )
