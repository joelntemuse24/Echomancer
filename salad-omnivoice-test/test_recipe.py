"""Offline checks for the slim Salad OmniVoice container.

No torch, no GPU, no OmniVoice, no Modal. `server.py` is not imported: it
pulls torch in at module scope, and the unit that needs checking here is the
recipe (piece planning and the equal-power join) plus its agreement with the
live Modal contract.

    python -m pytest salad-omnivoice-test -q
"""

from __future__ import annotations

import base64
import importlib.util
import math
import pathlib
import sys

import pytest

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import recipe as R  # noqa: E402

REPO = HERE.parent
CONTRACT = REPO / "modal" / "omnivoice_contract.py"


def _load_contract():
    """Load `modal/omnivoice_contract.py` without importing Modal."""
    spec = importlib.util.spec_from_file_location("live_contract", CONTRACT)
    module = importlib.util.module_from_spec(spec)
    sys.modules["live_contract"] = module
    spec.loader.exec_module(module)
    return module


needs_contract = pytest.mark.skipif(
    not CONTRACT.exists(), reason="live Modal contract not in this checkout"
)


def test_piece_window_matches_the_live_recipe():
    assert R.PIECE_TARGET_S == 15.0
    assert R.PIECE_MAX_S == 25.0
    assert R.JOIN_CROSSFADE_S == 0.1
    assert R.BATCH_MAX == 8
    assert R.SAMPLE_RATE == 24_000
    assert R.UPSTREAM_COMMIT == "4d5ed0f0621507e8aebd4560bde316549e85c553"


@needs_contract
def test_recipe_constants_agree_with_modal_contract():
    live = _load_contract()
    assert R.PIECE_TARGET_S == live.PIECE_TARGET_S
    assert R.PIECE_MAX_S == live.PIECE_MAX_S
    assert R.JOIN_CROSSFADE_S == live.JOIN_CROSSFADE_S
    assert R.BATCH_MAX == live.BATCH_MAX
    assert R.SAMPLE_RATE == live.SAMPLE_RATE
    assert R.UPSTREAM_COMMIT == live.UPSTREAM_COMMIT
    assert R.NUM_STEP_DEFAULT == live.NUM_STEP_DEFAULT
    assert R.ITEM_TEXT_MAX_CHARS == live.ITEM_TEXT_MAX_CHARS
    assert R.REFERENCE_MAX_BYTES == live.REFERENCE_MAX_BYTES
    assert R.FALLBACK_THRESHOLD_FRAMES == live.FALLBACK_THRESHOLD_FRAMES
    assert R.piece_recipe_id() == live.piece_recipe_id()
    assert R.recipe_id(num_step=16, preprocess_prompt=False) == live.recipe_id(
        num_step=16, preprocess_prompt=False
    )


@needs_contract
@pytest.mark.parametrize(
    "text",
    [
        "One short sentence.",
        "Dr. King spoke at 3.50 p.m. and then left. Nobody followed him!",
        "She said \"stop.\" He did not. They walked on… and on.",
        " ".join(["A clause, with a comma; and a colon: inside one sentence."] * 40),
    ],
)
def test_sentence_units_match_the_live_contract(text):
    live = _load_contract()
    assert R.sentence_units(text) == live.sentence_units(text)


@needs_contract
def test_plan_pieces_matches_the_live_contract():
    live = _load_contract()
    paragraph = (
        "The harbour was quiet that morning. Gulls turned above the nets, and "
        "the water held the colour of tin. Nobody had told the fishermen what "
        "the letter said. They would learn it soon enough, and then the whole "
        "town would argue about it for a week."
    )
    text = " ".join([paragraph] * 4)
    for cps in (12.0, 18.5, 33.0):
        assert R.plan_pieces(text, chars_per_second=cps) == live.plan_pieces(
            text, chars_per_second=cps
        ), f"chars_per_second={cps}"


def test_plan_pieces_is_sentence_aligned_and_bounded():
    text = (
        "First sentence is short. Second sentence carries a little more weight "
        "than the first one did, and it keeps going. Third is short again."
    )
    pieces = R.plan_pieces(text, chars_per_second=40.0)
    assert pieces, "a non-empty text must plan at least one piece"
    for piece in pieces:
        assert piece.strip() == piece
    assert all(piece.endswith((".", "!", "?")) for piece in pieces)


def test_oversized_sentence_is_cut_below_the_ceiling():
    sentence = ", ".join(["a clause that runs on"] * 30) + "."
    pieces = R.split_oversized(sentence, max_chars=120)
    assert len(pieces) > 1
    assert all(len(piece) <= 120 for piece in pieces)


def test_crossfade_gains_keep_constant_power():
    outgoing, incoming = R.crossfade_gains(2401)
    assert len(outgoing) == len(incoming) == 2401
    assert outgoing[0] == pytest.approx(1.0)
    assert incoming[-1] == pytest.approx(1.0, abs=1e-6)
    for out, inc in zip(outgoing, incoming):
        assert out * out + inc * inc == pytest.approx(1.0, abs=1e-9)
    assert max(outgoing) == pytest.approx(1.0)


def test_join_has_no_zero_dip_and_keeps_length():
    try:
        import numpy as np
    except ImportError:  # pragma: no cover - CI installs numpy
        pytest.skip("numpy not installed")
    sr = R.SAMPLE_RATE
    tone = 0.4 * np.sin(2 * np.pi * 220.0 * np.arange(sr) / sr).astype(np.float32)
    first = tone.copy()
    second = tone.copy()
    joined = _join_like_server([first, second], sr)
    assert joined.size == first.size + second.size - R.crossfade_samples(sr)
    seam = R.crossfade_samples(sr)
    middle = joined[first.size - seam // 2 : first.size + seam // 2]
    # Equal power: the seam stays near the tone's own RMS instead of a
    # fade-to-zero notch.
    assert float(np.sqrt(np.mean(middle**2))) > 0.2


def _join_like_server(audios, sample_rate):
    """Copy of `server.join_pieces`, so numpy is not needed in server for tests."""
    import numpy as np

    out = np.asarray(audios[0], dtype=np.float32).reshape(-1)
    overlap = R.crossfade_samples(sample_rate)
    for nxt in audios[1:]:
        piece = np.asarray(nxt, dtype=np.float32).reshape(-1)
        k = min(overlap, out.size, piece.size)
        outgoing, incoming = R.crossfade_gains(k)
        mixed = out[-k:] * np.asarray(outgoing, dtype=np.float32) + piece[
            :k
        ] * np.asarray(incoming, dtype=np.float32)
        out = np.concatenate([out[:-k], mixed, piece[k:]])
    edge = min(overlap, out.size // 2)
    if edge > 0:
        out[:edge] *= np.linspace(0.0, 1.0, edge, dtype=np.float32)
        out[-edge:] *= np.linspace(1.0, 0.0, edge, dtype=np.float32)
    return out


def _wav_b64(seconds: float = 1.0) -> str:
    import io
    import wave

    import numpy as np

    sr = R.SAMPLE_RATE
    tone = (0.2 * np.sin(2 * np.pi * 200.0 * np.arange(int(sr * seconds)) / sr)).astype(
        np.float32
    )
    pcm = (tone * 32767).astype(np.int16)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(sr)
        handle.writeframes(pcm.tobytes())
    return base64.b64encode(buf.getvalue()).decode("ascii")


def _body(**overrides):
    body = {
        "reference_audio_base64": _wav_b64(),
        "reference_transcript": "Hello there.",
        "items": [{"key": "a", "text": "One sentence."}],
    }
    body.update(overrides)
    return body


def test_parse_accepts_the_live_item_shape():
    parsed = R.parse_synthesize_request(_body())
    assert parsed["items"] == [{"key": "a", "text": "One sentence."}]
    assert parsed["reference_audio"].startswith(b"RIFF")
    assert parsed["num_step"] == R.NUM_STEP_DEFAULT
    assert parsed["preprocess_prompt"] is False
    assert parsed["recipe"].startswith("omnivoice-fp16-step16-raw-p15-25j0.1")


def test_parse_accepts_a_single_text_shim():
    parsed = R.parse_synthesize_request(
        _body(items=None, text="A single row of speech.")
    )
    assert parsed["items"] == [{"key": "single", "text": "A single row of speech."}]


def test_parse_accepts_batch_up_to_the_cap():
    items = [{"key": f"r{i}", "text": f"Sentence number {i}."} for i in range(8)]
    parsed = R.parse_synthesize_request(_body(items=items))
    assert len(parsed["items"]) == 8


def test_parse_rejects_a_batch_over_the_cap():
    items = [{"key": f"r{i}", "text": f"Sentence number {i}."} for i in range(9)]
    with pytest.raises(R.RecipeError):
        R.parse_synthesize_request(_body(items=items))


def test_parse_rejects_a_missing_transcript():
    with pytest.raises(R.RecipeError):
        R.parse_synthesize_request(_body(reference_transcript="   "))


def test_parse_rejects_bad_base64():
    with pytest.raises(R.RecipeError):
        R.parse_synthesize_request(_body(reference_audio_base64="not base64 !!"))


def test_parse_clamps_num_step_and_speed():
    parsed = R.parse_synthesize_request(_body(num_step=999, speed=0.2))
    assert parsed["num_step"] == R.NUM_STEP_MAX
    assert parsed["speed"] == R.SPEED_MIN


def test_wav_header_is_dual_checkable():
    """The generated WAV must be a mono 24 kHz 16-bit RIFF file."""
    import io
    import wave

    import numpy as np

    samples = (0.1 * np.sin(np.arange(2400) / 20.0)).astype(np.float32)
    # Mirror server._wav_bytes without importing torch.
    clipped = np.clip(samples, -1.0, 1.0)
    pcm = (clipped * 32767.0).astype(np.int16)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(R.SAMPLE_RATE)
        handle.writeframes(pcm.tobytes())
    with wave.open(io.BytesIO(buf.getvalue()), "rb") as handle:
        assert handle.getnchannels() == 1
        assert handle.getsampwidth() == 2
        assert handle.getframerate() == R.SAMPLE_RATE
        assert handle.getnframes() == 2400
