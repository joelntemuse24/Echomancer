"""Shared fixtures for the remaining Modal suites.

Kokoro, CPU, and OmniVoice tests must not authenticate to Modal. The
autouse guard strips credentials and fails a socket to modal.com or
modal.run.
"""

from __future__ import annotations

import importlib
import sys
import types

import pytest

# Load by path so this works whether pytest's rootdir is `modal/` or the repo.
_guard_spec = importlib.util.spec_from_file_location(
    "no_live_modal",
    __import__("pathlib").Path(__file__).with_name("no_live_modal.py"),
)
assert _guard_spec and _guard_spec.loader
_no_live_modal_mod = importlib.util.module_from_spec(_guard_spec)
_guard_spec.loader.exec_module(_no_live_modal_mod)
install_guard = _no_live_modal_mod.install_guard


def _install_modal_stub() -> None:
    """A minimal Modal module so image tests can import worker files."""
    if "modal" in sys.modules and hasattr(sys.modules["modal"], "App"):
        return

    import contextlib

    class _Object:
        @classmethod
        def from_name(cls, *args, **kwargs):
            return cls()

        def __getattr__(self, name):
            if name.startswith("__"):
                raise AttributeError(name)
            return lambda *a, **k: self

    class _Image:
        def __init__(self, *a, **k):
            pass

        def __getattr__(self, name):
            if name.startswith("__"):
                raise AttributeError(name)
            return lambda *a, **k: self

        @staticmethod
        def imports():
            @contextlib.contextmanager
            def ctx():
                try:
                    yield
                except ImportError:
                    pass

            return ctx()

    modal = types.ModuleType("modal")
    modal.App = lambda *a, **k: types.SimpleNamespace(
        cls=lambda **kw: (lambda obj: obj),
        function=lambda **kw: (lambda obj: obj),
        local_entrypoint=lambda *a, **k: (lambda fn: fn),
    )
    modal.Image = types.SimpleNamespace(
        Image=_Image, debian_slim=staticmethod(lambda *a, **k: _Image())
    )
    modal.Volume = type("Volume", (_Object,), {})
    modal.Dict = type(
        "Dict", (_Object,), {"items": lambda self: [], "pop": lambda self, k, d=None: d}
    )
    modal.Secret = type("Secret", (_Object,), {})
    modal.enter = lambda *a, **k: (lambda fn: fn)
    modal.exit = lambda *a, **k: (lambda fn: fn)
    modal.method = lambda *a, **k: (lambda fn: fn)
    modal.fastapi_endpoint = lambda *a, **k: (lambda fn: fn)
    modal.concurrent = lambda *a, **k: (lambda fn: fn)
    modal.Cron = lambda *a, **k: None
    sys.modules.setdefault("modal", modal)


@pytest.fixture(scope="session")
def modal_stub():
    _install_modal_stub()
    return sys.modules["modal"]


@pytest.fixture(autouse=True)
def _no_live_modal(monkeypatch):
    """Tests and their subprocesses must not authenticate to Modal.

    ``MODAL_TOKEN_ID``, ``MODAL_TOKEN_SECRET``, and ``MODAL_PROFILE`` are
    removed. ``MODAL_CONFIG_PATH`` points at an empty file so the SDK does
    not read ``~/.modal.toml``. A socket to ``modal.com`` / ``modal.run``
    fails the test.
    """
    install_guard(monkeypatch)
