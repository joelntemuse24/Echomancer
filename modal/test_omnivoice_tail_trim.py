"""The trailing-tail trim in the OmniVoice worker's piece join.

`trim_trailing_tail` is imported straight from the worker, so these run the
real numpy code — the worker's Modal image is not needed, and `conftest.py`
already keeps the suite off Modal.
"""

from __future__ import annotations

import importlib.util
import math
import sys
from pathlib import Path

import numpy as np
import pytest

MODAL_DIR = Path(__file__).parent
RATE = 24_000
CROSSFADE_S = 0.1


def _ensure_modal_image():
    """The worker builds its image and ``modal.App`` at import. A sibling
    file may already have replaced ``sys.modules['modal']`` with a stub
    that has one of those and not the other, which fails only inside
    ``pytest modal``.
    """
    import types

    modal = sys.modules.get("modal")
    image = getattr(modal, "Image", None) if modal is not None else None
    if (
        modal is not None
        and hasattr(modal, "App")
        and image is not None
        and hasattr(image, "debian_slim")
        and hasattr(modal, "Secret")
        and hasattr(modal, "concurrent")
    ):
        return None

    class _Image:
        def __getattr__(self, name: str):
            if name.startswith("__"):
                raise AttributeError(name)
            return lambda *a, **k: self

    class _Secret:
        @classmethod
        def from_name(cls, *a, **k):
            return cls()

    stub = types.ModuleType("modal")
    stub.App = lambda *a, **k: types.SimpleNamespace(
        cls=lambda **kw: (lambda obj: obj),
        local_entrypoint=lambda *a, **k: (lambda fn: fn),
    )
    stub.Image = types.SimpleNamespace(
        debian_slim=staticmethod(lambda *a, **k: _Image())
    )
    stub.Secret = _Secret
    stub.enter = lambda *a, **k: (lambda fn: fn)
    stub.method = lambda *a, **k: (lambda fn: fn)
    stub.fastapi_endpoint = lambda *a, **k: (lambda fn: fn)
    stub.concurrent = lambda *a, **k: (lambda fn: fn)
    sys.modules["modal"] = stub
    return modal


def _worker_module():
    if str(MODAL_DIR) not in sys.path:
        sys.path.insert(0, str(MODAL_DIR))
    prior = _ensure_modal_image()
    spec = importlib.util.spec_from_file_location(
        "omnivoice_worker_tail", MODAL_DIR / "omnivoice_worker.py"
    )
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    try:
        spec.loader.exec_module(module)
    finally:
        if prior is not None:
            sys.modules["modal"] = prior
    return module


@pytest.fixture(scope="module")
def worker(modal_stub):
    return _worker_module()


def _voiced(seconds: float, amplitude: float = 0.5, hz: float = 180.0) -> np.ndarray:
    """A steady voiced tone. Its RMS tracks `amplitude` on any 20 ms window."""
    t = np.arange(int(seconds * RATE), dtype=np.float64) / RATE
    # A little vibrato so the frames are not a single flat number.
    return (amplitude * np.sin(2 * math.pi * hz * t) * (1 + 0.05 * np.sin(2 * math.pi * 4 * t))).astype(
        np.float32
    )


def _quiet(seconds: float, db_under: float, amplitude: float = 0.5) -> np.ndarray:
    """The same tone, `db_under` below it, plus a slow breath envelope."""
    level = amplitude * (10 ** (-db_under / 20))
    t = np.arange(int(seconds * RATE), dtype=np.float64) / RATE
    breath = 0.9 + 0.1 * np.sin(2 * math.pi * 3 * t)
    return (level * breath * np.sin(2 * math.pi * 180 * t)).astype(np.float32)


def _tail_piece(speech_s: float, tail_s: float, db_under: float = 6.0) -> np.ndarray:
    """Voiced speech, a short level dip, then the breathy tail."""
    speech = _voiced(speech_s)
    dip = np.zeros(int(0.03 * RATE), dtype=np.float32)
    tail = _quiet(tail_s, db_under)
    return np.concatenate([speech, dip, tail])


def test_a_breathy_tail_is_trimmed_to_speech_end_plus_one_crossfade(worker):
    piece = _tail_piece(speech_s=1.2, tail_s=0.35)
    trimmed = worker.trim_trailing_tail(piece, RATE)

    assert trimmed.size < piece.size, "the tail should be shortened"
    # Speech ends at 1.2 s, then a 30 ms dip that is not the breath. The cut
    # keeps that dip and one crossfade window of the tail.
    expected = (1.2 + 0.03 + CROSSFADE_S) * RATE
    assert trimmed.size == pytest.approx(expected, abs=0.02 * RATE)
    # The far end of the 0.35 s tail is gone. The kept window is the crossfade
    # at the start of the breath, so most of the tail is removed.
    removed_s = (piece.size - trimmed.size) / RATE
    assert removed_s >= 0.22
    # The kept edge is the start of the breath, still audible, not a clip of
    # the voiced body.
    edge_rms = float(np.sqrt(np.mean(np.square(trimmed[-int(0.02 * RATE) :]))))
    speech_rms = float(np.sqrt(np.mean(np.square(trimmed[int(0.5 * RATE) : int(0.6 * RATE)]))))
    assert edge_rms > speech_rms * 0.1
    assert edge_rms < speech_rms * 0.7


def test_a_piece_without_a_tail_is_unchanged(worker):
    piece = _voiced(1.2)
    assert worker.trim_trailing_tail(piece, RATE) is not None
    trimmed = worker.trim_trailing_tail(piece, RATE)
    np.testing.assert_array_equal(trimmed, piece)


def test_a_soft_consonant_in_front_of_the_breath_is_kept(worker):
    """The breath is what gets trimmed. A final "s" before it stays whole.

    The release is ~12 dB under speech and quieter than the 6 dB breath, so
    a walk that treats every sub-speech frame as tail would eat it and leave
    only the 0.1 s crossfade. The cut has to start in the breath.
    """
    body = _voiced(1.0)
    t = np.arange(int(0.12 * RATE), dtype=np.float64) / RATE
    release = (0.12 * np.exp(-t / 0.05) * np.sin(2 * math.pi * 4200 * t)).astype(np.float32)
    breath = _quiet(0.35, 6.0)
    piece = np.concatenate([body, release, breath])

    trimmed = worker.trim_trailing_tail(piece, RATE)
    kept = body.size + release.size
    assert trimmed.size >= kept
    np.testing.assert_array_equal(trimmed[:kept], piece[:kept])
    assert trimmed.size < piece.size
    # The crossfade window is breath, not a second cut into the release.
    assert (trimmed.size - kept) / RATE == pytest.approx(CROSSFADE_S, abs=0.02)


def test_a_shallow_ending_is_not_a_tail(worker):
    """2 dB under speech is not the 4-8 dB breath. The piece stays whole."""
    piece = np.concatenate([_voiced(1.2), _quiet(0.4, 2.0)])
    trimmed = worker.trim_trailing_tail(piece, RATE)
    np.testing.assert_array_equal(trimmed, piece)


def test_a_word_ending_in_a_soft_consonant_is_not_clipped(worker):
    # A soft "s" fades out over its own ~120 ms — quieter than speech, but it
    # is the word's release, so the crossfade window must cover it whole.
    body = _voiced(1.0)
    t = np.arange(int(0.12 * RATE), dtype=np.float64) / RATE
    release = (0.12 * np.exp(-t / 0.05) * np.sin(2 * math.pi * 4200 * t)).astype(np.float32)
    piece = np.concatenate([body, release])

    trimmed = worker.trim_trailing_tail(piece, RATE)
    # Nothing after the release is removed: the whole release survives.
    assert trimmed.size >= body.size
    assert trimmed.size == pytest.approx(piece.size, abs=0.02 * RATE)


def test_the_final_piece_is_untouched(worker):
    first = _tail_piece(speech_s=1.0, tail_s=0.35)
    last = _tail_piece(speech_s=1.0, tail_s=0.35)
    joined = worker.join_pieces([first, last], RATE)

    # Trim only the first piece, join against an untrimmed last piece.
    trimmed_first = worker.trim_trailing_tail(first, RATE)
    expected = worker.join_pieces([trimmed_first, last], RATE, trim_tails=False)
    np.testing.assert_array_equal(joined, expected)
    # The last piece's tail is still there, at the very end of the row.
    tail_rms = float(np.sqrt(np.mean(np.square(joined[-int(0.05 * RATE) :]))))
    assert tail_rms > 0.0


def test_the_outer_fade_is_a_de_click_not_the_join_window(worker):
    """A 0.1 s outer fade would still be ramping 20 ms into the row."""
    assert worker.OUTER_EDGE_FADE_S == pytest.approx(0.008)
    assert worker.JOIN_CROSSFADE_S == pytest.approx(0.1)
    tone = np.full(RATE, 0.2, dtype=np.float32)
    joined = worker.join_pieces([tone], RATE)
    assert abs(float(joined[0])) < 0.02
    assert abs(float(joined[-1])) < 0.02
    # 20 ms in, an 8 ms fade has finished. A 0.1 s fade would still be at 20%.
    assert abs(float(joined[int(0.02 * RATE)])) > 0.18
    assert abs(float(joined[-int(0.02 * RATE)])) > 0.18
