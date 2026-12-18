"""The CPU image must be an interpreter Modal can see, without replacing Whisper's.

Modal runs `python -VV` on a Dockerfile image and refuses the Function
when that command is missing (`unable to determine the version of Python`).
`add_python` would satisfy that probe by copying a second Python onto
`/usr/local`, which is ahead of apt on PATH, so `python3` would no longer
be the interpreter that has `faster-whisper`. This test imports the app
against a fake Modal client and checks the image recipe. It does not build
or deploy an image.
"""

from __future__ import annotations

import importlib
import sys
import types
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class _Image:
    def __init__(self) -> None:
        self.from_dockerfile_calls: list[tuple] = []
        self.pip_calls: list[tuple] = []

    def pip_install(self, *args, **kwargs):
        self.pip_calls.append((args, kwargs))
        return self


def test_cpu_worker_image_keeps_apt_python_and_installs_fastapi_for_modal():
    dockerfile = (ROOT / "workers" / "cpu" / "Dockerfile").read_text()
    assert "FROM node:22-bookworm-slim" in dockerfile
    assert "ffmpeg" in dockerfile
    assert (
        "releases/download/autobuild-2026-11-30-12-45/ffmpeg-n8.1.3-1018-g945159fc5b-linux64-gpl-8.1.tar.xz" in dockerfile
    )
    # Pinned to the month-end autobuild, which FFmpeg-Builds keeps for two years.
    assert "releases/download/autobuild-" in dockerfile
    # The digest is in the image, not only in the release's checksum file.
    assert (
        "FFMPEG_SHA256=3bd3f0fbc19de29dc1ab395ca8539cd4f202d6a95be6a7ff7a8e2ddb966f92da"
        in dockerfile
    )
    assert 'grep -qx "${FFMPEG_SHA256}  ffmpeg-n8.1.3-1018-g945159fc5b-linux64-gpl-8.1.tar.xz"' in dockerfile
    assert "sha256sum -c ffmpeg-one.sha256" in dockerfile
    assert ">= (6, 1)" in dockerfile
    assert "python3" in dockerfile
    assert "python-is-python3" in dockerfile
    assert "workers/cpu/requirements.txt" in dockerfile
    assert "from faster_whisper import WhisperModel" in dockerfile
    reqs = (ROOT / "workers" / "cpu" / "requirements.txt").read_text()
    assert "faster-whisper==1.1.1" in reqs
    assert "requests==2.34.2" in reqs
    assert "huggingface-hub==0.36.2" in reqs
    assert "pip3 install --break-system-packages -r /tmp/cpu-python-requirements.txt" in dockerfile
    assert "--no-deps" not in dockerfile
    assert "python3 -m venv" not in dockerfile
    pip_at = dockerfile.index("pip3 install --break-system-packages -r /tmp/cpu-python-requirements.txt")
    assert dockerfile.index("PIP_BREAK_SYSTEM_PACKAGES=1") < pip_at
    assert dockerfile.index("UV_BREAK_SYSTEM_PACKAGES=1") < pip_at
    assert dockerfile.index("break-system-packages = true") < pip_at
    assert dockerfile.index("find /usr -name EXTERNALLY-MANAGED -delete") < pip_at
    assert "pip config get" not in dockerfile
    assert (
        "python3 -m pip install --disable-pip-version-check --dry-run --no-index 'requests==2.34.2'"
        in dockerfile
    )
    assert "python -VV" in dockerfile
    assert "TTS_QA_WHISPER_PYTHON=/usr/bin/python3" in dockerfile
    # The clone reference cut runs here: the worker's own pinned Cohere install.
    assert "COPY scripts/install-cohere-nano.sh" in dockerfile
    assert "ENV TTS_COHERE_NANO_DIR=/opt/cohere-transcribe-2-nano" in dockerfile
    assert dockerfile.index("install-cohere-nano.sh") < dockerfile.index("COPY . .")
    assert "fastapi==" not in dockerfile

    built = _Image()

    def from_dockerfile(*args, **kwargs):
        built.from_dockerfile_calls.append((args, kwargs))
        return built

    modal = types.ModuleType("modal")

    class Image:
        pass

    Image.from_dockerfile = staticmethod(from_dockerfile)

    class App:
        def __init__(self, name):
            self.name = name

        def function(self, **kwargs):
            def decorate(fn):
                fn.image = kwargs.get("image")
                return fn

            return decorate

    modal.Image = Image
    modal.App = App
    modal.Secret = types.SimpleNamespace(from_name=lambda name: name)
    modal.fastapi_endpoint = lambda *a, **k: (lambda fn: fn)
    sys.modules["modal"] = modal

    fastapi = types.ModuleType("fastapi")

    class Request:
        headers: dict = {}

    fastapi.Request = Request
    sys.modules["fastapi"] = fastapi
    responses = types.ModuleType("fastapi.responses")
    responses.JSONResponse = lambda *a, **k: None
    sys.modules["fastapi.responses"] = responses

    sys.path.insert(0, str(ROOT / "modal"))
    sys.modules.pop("cpu_worker", None)
    try:
        worker = importlib.import_module("cpu_worker")
    finally:
        sys.path.remove(str(ROOT / "modal"))
    assert worker.APP_NAME == "echomancer-cpu"
    assert worker.SCALEDOWN_DEFAULT == 10
    assert worker.scaledown_seconds({}) == 10
    assert worker.scaledown_seconds({"CPU_SCALEDOWN_SECONDS": "60"}) == 60
    assert worker.scaledown_seconds({"CPU_SCALEDOWN_SECONDS": "1"}) == 2
    assert worker.scaledown_seconds({"CPU_SCALEDOWN_SECONDS": "nope"}) == 10
    assert worker.image is built
    assert built.from_dockerfile_calls, "from_dockerfile was not called"
    args, kwargs = built.from_dockerfile_calls[0]
    assert args[0].name == "Dockerfile"
    assert kwargs["context_dir"] == ROOT
    assert "add_python" not in kwargs
    assert built.pip_calls == [(("fastapi[standard]==0.115.6",), {})]
    assert "node" in dockerfile
    assert "ffmpeg" in dockerfile


def _load_cpu_worker():
    if "cpu_worker" in sys.modules and hasattr(sys.modules["cpu_worker"], "_NodeServe"):
        return sys.modules["cpu_worker"]
    modal = types.ModuleType("modal")

    class Image:
        @staticmethod
        def from_dockerfile(*_args, **_kwargs):
            image = types.SimpleNamespace()

            def pip_install(*_a, **_k):
                return image

            image.pip_install = pip_install
            return image

    class App:
        def __init__(self, name):
            self.name = name

        def function(self, **kwargs):
            def decorate(fn):
                fn.image = kwargs.get("image")
                return fn

            return decorate

    modal.Image = Image
    modal.App = App
    modal.Secret = types.SimpleNamespace(from_name=lambda name: name)
    modal.fastapi_endpoint = lambda *a, **k: (lambda fn: fn)
    sys.modules["modal"] = modal
    fastapi = types.ModuleType("fastapi")
    fastapi.Request = type("Request", (), {})
    sys.modules["fastapi"] = fastapi
    responses = types.ModuleType("fastapi.responses")
    responses.JSONResponse = lambda *a, **k: None
    sys.modules["fastapi.responses"] = responses
    sys.path.insert(0, str(ROOT / "modal"))
    sys.modules.pop("cpu_worker", None)
    try:
        return importlib.import_module("cpu_worker")
    finally:
        sys.path.remove(str(ROOT / "modal"))


def test_extract_reuses_one_node_process_and_master_still_spawns(tmp_path):
    """Extract talks to one resident process. Master still exits its own."""
    worker = _load_cpu_worker()
    peer = tmp_path / "peer.py"
    peer.write_text(
        "import os, sys\n"
        "fd = int(os.environ['CPU_SERVE_FD'])\n"
        "sys.stdout.write('node boot log\\n')\n"
        "sys.stdout.flush()\n"
        "os.write(fd, b'CPU_SERVE ready\\n')\n"
        "while True:\n"
        "    line = sys.stdin.buffer.readline()\n"
        "    if not line:\n"
        "        break\n"
        "    sys.stdout.write('ran ' + line.decode())\n"
        "    sys.stdout.flush()\n"
        "    os.write(fd, b'CPU_SERVE done\\n')\n"
    )
    serve = worker._NodeServe(argv=[sys.executable, str(peer)], cwd=str(tmp_path))
    try:
        first = serve.run("extract:one", "ab" * 16, timeout=5)
        second = serve.run("extract:two", "cd" * 16, timeout=5)
        assert first == {"ok": True, "taskId": "extract:one"}
        assert second == {"ok": True, "taskId": "extract:two"}
        assert serve.starts == 1
    finally:
        serve.stop()

    recorded: list[list[str]] = []

    def popen(cmd, **_kwargs):
        recorded.append(list(cmd))

        class Done:
            pid = 1

            def wait(self, timeout=None):
                return 0

            def poll(self):
                return 0

        return Done()

    master = worker._execute("master:job:0", "ab" * 16, popen=popen)
    concat = worker._execute("concat:job", "cd" * 16, popen=popen)
    assert master["ok"] is True
    assert concat["ok"] is True
    assert recorded[0][-1] == "master:job:0"
    assert recorded[1][-1] == "concat:job"
    assert all("--serve" not in cmd for cmd in recorded)
    assert worker._serve_argv()[-1] == "--serve"
    assert "extract:" not in " ".join(worker._oneshot_argv("master:job:0"))


def test_web_handler_spawns_the_child_and_returns_202():
    source = (ROOT / "modal" / "cpu_worker.py").read_text()
    assert "disconnect" not in source
    run_at = source.index("def run(")
    handler = source[run_at:]
    assert "proc.wait" not in handler
    assert "work.spawn(" in handler
    assert "status_code=202" in handler
    assert "proc.wait" in source[:run_at]
