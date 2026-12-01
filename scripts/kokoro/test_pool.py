"""One ORT session per in-flight section. Fakes stand in for InferenceSession."""

from __future__ import annotations

import sys
import threading
from pathlib import Path
from types import SimpleNamespace

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts" / "sowell"))

from onnx_engine import OnnxEngine, OnnxEngineError  # noqa: E402


class Session:
    def __init__(self, name: str, barrier: threading.Barrier, seen: list[str]) -> None:
        self.name = name
        self.barrier = barrier
        self.seen = seen

    def get_inputs(self):
        return [SimpleNamespace(name=name) for name in ("input_ids", "style", "speed")]

    def run(self, *_args, **_kwargs):
        self.seen.append(self.name)
        self.barrier.wait(timeout=3)
        return [np.ones(2400, dtype=np.float32)]


def _engine() -> OnnxEngine:
    engine = OnnxEngine()
    engine._vocab = {"h": 1}
    engine._packs = {"am_sowell": np.zeros((4, 8), dtype=np.float32)}
    engine.phoneme_runs = lambda _text, _lang: [("hi", "h")]  # type: ignore[method-assign]
    return engine


def test_two_calls_hold_two_sessions() -> None:
    barrier = threading.Barrier(2)
    seen: list[str] = []
    engine = _engine()
    engine.use_session_pool([Session("a", barrier, seen), Session("b", barrier, seen)])
    errors: list[BaseException] = []

    def speak() -> None:
        try:
            wav, report = engine.speak("hello", "am_sowell", 1.0)
            assert wav[:4] == b"RIFF"
            assert report["voice"] == "am_sowell"
            assert report["speed"] == 1.0
        except BaseException as err:  # the barrier raises BrokenBarrierError
            errors.append(err)

    threads = [threading.Thread(target=speak) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(5)
    assert errors == []
    assert sorted(seen) == ["a", "b"]
    # Both sessions are back in the pool for the next section.
    assert engine._stock_pool is not None
    assert engine._stock_pool.qsize() == 2


def test_a_disconnect_does_not_start_the_next_run() -> None:
    stop = threading.Event()
    calls: list[int] = []

    class Once:
        def get_inputs(self):
            return [SimpleNamespace(name=name) for name in ("input_ids", "style", "speed")]

        def run(self, *_args, **_kwargs):
            calls.append(1)
            stop.set()
            return [np.ones(2400, dtype=np.float32)]

    engine = _engine()
    engine.phoneme_runs = lambda _text, _lang: [("hi", "h"), ("yo", "h")]  # type: ignore[method-assign]
    engine.use_session_pool([Once(), Once()])
    try:
        engine.speak("hello there", "am_sowell", 1.0, stop=stop)
    except OnnxEngineError as err:
        assert "disconnected" in str(err)
    else:
        raise AssertionError("disconnect should stop the section")
    assert calls == [1]
    assert engine._stock_pool is not None
    assert engine._stock_pool.qsize() == 2


def test_a_single_session_stays_shared() -> None:
    engine = _engine()
    only = Session("only", threading.Barrier(1), [])
    assert engine.use_session_pool([only]) == 1
    assert engine._stock_pool is None
    assert engine._stock is only
