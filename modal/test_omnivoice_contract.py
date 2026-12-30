"""Offline checks for the OmniVoice request rules. No GPU and no Modal."""

from __future__ import annotations

import base64
from pathlib import Path

import pytest

from omnivoice_contract import (
    BATCH_DEFAULT,
    BATCH_MAX,
    CONTAINER_TIMEOUT_S,
    FALLBACK_THRESHOLD_FRAMES,
    ITEM_TEXT_MAX_CHARS,
    JOIN_CROSSFADE_S,
    PIECE_MAX_S,
    PIECE_TARGET_S,
    OPENING_SECTION_CHARS,
    SECOND_SECTION_CHARS,
    STARTUP_TIMEOUT_S,
    GPU_CHOICES,
    GPU_DEFAULT,
    GPU_FALLBACK_DEFAULT,
    NUM_STEP_DEFAULT,
    SCALEDOWN_DEFAULT_S,
    SCALEDOWN_MAX_S,
    SCALEDOWN_MIN_S,
    OmniVoiceRequestError,
    batch_limit,
    crossfade_gains,
    crossfade_samples,
    gpu_name,
    gpu_spec,
    num_step,
    is_pace_request,
    is_warm_request,
    pace_from_estimate,
    parse_batch_request,
    parse_pace_request,
    piece_recipe_id,
    plan_pieces,
    recipe_id,
    scaledown_seconds,
    sentence_units,
)


def _body(**overrides):
    raw = {
        "reference_audio_base64": base64.b64encode(b"RIFFdemo").decode("ascii"),
        "reference_transcript": "hello there",
        "items": [{"key": "s0", "text": "A short sentence."}],
    }
    raw.update(overrides)
    return raw


def test_defaults_are_a_small_scale_to_zero_gpu():
    assert CONTAINER_TIMEOUT_S == 600
    assert STARTUP_TIMEOUT_S == 90
    assert OPENING_SECTION_CHARS == 300
    assert SECOND_SECTION_CHARS == 700
    worker = Path(__file__).with_name("omnivoice_worker.py").read_text(encoding="utf-8")
    assert "min_containers=0" in worker
    assert "min_containers=1" not in worker
    assert "timeout=CONTAINER_TIMEOUT_S" in worker
    assert "startup_timeout=STARTUP_TIMEOUT_S" in worker
    assert gpu_name({}) == GPU_DEFAULT == "L4"
    assert gpu_name({"OMNIVOICE_GPU": "H100"}) == "L4"
    assert gpu_name({"OMNIVOICE_GPU": "A10G"}) == "A10G"
    assert "max_containers=" not in worker
    assert "OMNIVOICE_MAX_CONTAINERS" not in worker
    assert scaledown_seconds({}) == SCALEDOWN_DEFAULT_S == 10
    assert SCALEDOWN_MAX_S == 10
    assert scaledown_seconds({"OMNIVOICE_SCALEDOWN_SECONDS": "180"}) == 10
    assert scaledown_seconds({"OMNIVOICE_SCALEDOWN_SECONDS": "300"}) == 10
    assert scaledown_seconds({"OMNIVOICE_SCALEDOWN_SECONDS": "5"}) == 5
    assert scaledown_seconds({"OMNIVOICE_SCALEDOWN_SECONDS": "1"}) == SCALEDOWN_MIN_S
    assert num_step({}) == NUM_STEP_DEFAULT == 16
    assert batch_limit({}) == BATCH_MAX
    assert batch_limit({"OMNIVOICE_BATCH_SIZE": "99"}) == BATCH_MAX
    assert "flashinfer-python==0.7.6" in worker
    assert "scipy==1.14.1" in worker
    assert "whl/cu129" in worker
    assert "download-kernels --sm sm89 --sm sm86" in worker
    assert "enable_cuda_graph=True" in worker
    assert "enable_memory_snapshot=True" in worker
    assert "deliver_pcm" in worker
    assert "PromptLru" in worker
    assert "omnivoice_delivery" in worker
    assert '"enable_gpu_snapshot": True' in worker
    assert worker.count("@modal.enter(snap=True)") == 1
    assert "snapshot_download('k2-fsa/OmniVoice')" in worker
    assert "HF_HUB_OFFLINE" in worker
    # A volume mount on the snapshot class fails at startup
    # ("cannot mount volume on non-empty path"). Kernels stay in the image.
    assert "python /root/omnivoice_kernels.py" in worker
    assert "omnivoice_kernels" in worker
    baker = Path(__file__).with_name("omnivoice_kernels.py").read_text(encoding="utf-8")
    assert "kernels-community/liger-kernels" in baker
    assert "kernels-community/activation" in baker
    assert "kernels-community/rotary" in baker
    assert "echomancer-omnivoice-jit" not in worker
    assert 'volumes={"/jit"' not in worker
    # The reference trim is always on, and there is no switch for it.
    assert "OMNIVOICE_PREPROCESS" not in worker
    # The pace call measures a sample of any length. It must not encode the
    # whole sample (about 20 GB for 70 s on a 24 GB card), only count its tokens.
    pace = worker[worker.index("    def _pace(") : worker.index("    @modal.method()\n    def render_batch")]
    assert pace.count("create_voice_clone_prompt") == 1
    assert "_preprocessed_prompt_size(" in pace


def test_gpu_spec_defaults_to_l4_then_a10_fallback():
    assert "L4" in GPU_CHOICES
    assert "A10G" in GPU_CHOICES
    assert "A10" in GPU_CHOICES
    assert GPU_FALLBACK_DEFAULT == ("L4", "A10")
    # Unset or empty: Modal can fall back to A10 while L4 is congested.
    assert gpu_spec({}) == ["L4", "A10"]
    assert gpu_spec({"OMNIVOICE_GPU": ""}) == ["L4", "A10"]
    assert gpu_spec({"OMNIVOICE_GPU": "   "}) == ["L4", "A10"]
    # A single valid choice stays a single string (older single-GPU deploys).
    assert gpu_spec({"OMNIVOICE_GPU": "L4"}) == "L4"
    assert gpu_spec({"OMNIVOICE_GPU": "A10"}) == "A10"
    assert gpu_spec({"OMNIVOICE_GPU": "A10G"}) == "A10G"
    assert gpu_spec({"OMNIVOICE_GPU": "H100"}) == ["L4", "A10"]
    # Comma lists keep valid choices in order, deduped; none valid -> fallback.
    assert gpu_spec({"OMNIVOICE_GPU": "L4,A10"}) == ["L4", "A10"]
    assert gpu_spec({"OMNIVOICE_GPU": " A10 , L4 ,A10, H100 ,L4"}) == ["A10", "L4"]
    assert gpu_spec({"OMNIVOICE_GPU": "H100,foo"}) == ["L4", "A10"]
    assert gpu_spec({"OMNIVOICE_GPU": ","}) == ["L4", "A10"]
    # gpu_name is unchanged for callers that want the single pinned GPU.
    assert gpu_name({"OMNIVOICE_GPU": "A10"}) == "A10"
    assert gpu_name({"OMNIVOICE_GPU": "L4,A10"}) == "L4"
    assert gpu_name({}) == "L4"


def test_worker_uses_gpu_spec_and_reports_restore_and_gpu_headers():
    worker = Path(__file__).with_name("omnivoice_worker.py").read_text(encoding="utf-8")
    assert "gpu=gpu_spec()" in worker
    assert "gpu=GPU," not in worker
    assert "min_containers=0" in worker
    assert "self.gpu_model" in worker
    assert "torch.cuda.get_device_name(0)" in worker
    assert "int(round(self.restore_s * 1000))" in worker
    assert '"x-modal-restore-ms"' in worker
    assert '"x-modal-gpu"' in worker
    warm = worker[worker.index("if is_warm_request(body):") :]
    warm = warm[: warm.index("try:")]
    assert '"restore_ms"' in warm
    assert '"gpu"' in warm
    assert "_modal_headers()" in warm
    # The render response carries the same headers.
    assert "JSONResponse(self._render(body), headers=self._modal_headers())" in worker


def test_recipe_moves_when_the_step_count_changes():
    plain = recipe_id(num_step=16)
    assert plain == f"omnivoice-fp16-step16-trim-{piece_recipe_id()}-edge55"
    assert recipe_id(num_step=32) != plain


def test_recipe_names_the_piece_and_join_recipe():
    """A take from a different split or join must never answer this key.

    The comma split with a fade-to-zero join, and the single 172 s pass that
    lost coherence (Whisper match 0.013 on `job 252d55ad`), are different
    audio from a sentence-split, equal-power join.
    """
    recipe = recipe_id(num_step=16)
    assert recipe.endswith("-edge55")
    assert f"-{piece_recipe_id()}-" in recipe
    # Neither the previous gate (1000 s) nor the old no-gate shape.
    assert "c1000" not in recipe
    assert not recipe.endswith("-raw")


def test_batch_requires_one_reference_and_a_transcript():
    parsed = parse_batch_request(_body())
    assert parsed["reference_transcript"] == "hello there"
    assert parsed["items"][0]["key"] == "s0"
    assert "preprocess_prompt" not in parsed
    assert parsed["recipe"] == f"omnivoice-fp16-step16-trim-{piece_recipe_id()}-edge55"
    assert parsed["pause_style"] == "normal"
    assert parse_batch_request(_body(pause_style="sparse"))["pause_style"] == "sparse"
    assert parse_batch_request(_body(pauseStyle="sparse"))["pause_style"] == "sparse"

    with pytest.raises(OmniVoiceRequestError):
        parse_batch_request(_body(reference_transcript="  "))
    with pytest.raises(OmniVoiceRequestError):
        parse_batch_request(_body(reference_audio_base64=""))
    with pytest.raises(OmniVoiceRequestError):
        parse_batch_request(
            _body(items=[{"key": f"s{i}", "text": "Hello."} for i in range(BATCH_MAX + 1)])
        )


def test_speed_is_optional_and_only_slows():
    assert parse_batch_request(_body())["speed"] is None
    assert parse_batch_request(_body(speed=0.85))["speed"] == 0.85
    assert parse_batch_request(_body(speed=1.4))["speed"] == 1.0
    assert parse_batch_request(_body(speed=0.1))["speed"] == 0.75
    with pytest.raises(OmniVoiceRequestError):
        parse_batch_request(_body(speed=True))
    src = (Path(__file__).parent / "omnivoice_worker.py").read_text()
    assert 'if speed is not None:' in src
    assert 'gen_kwargs["speed"] = speed' in src
    assert "self.model.generate(**gen_kwargs)" in src


def test_the_reference_trim_is_not_a_request_option():
    parsed = parse_batch_request(_body(preprocess_prompt=False, num_step=32))
    assert "preprocess_prompt" not in parsed
    assert parsed["num_step"] == 32
    assert parsed["recipe"] == f"omnivoice-fp16-step32-trim-{piece_recipe_id()}-edge55"
    src = (Path(__file__).parent / "omnivoice_worker.py").read_text()
    assert 'preprocess_prompt=True' in src
    assert "preprocess_prompt=False" not in src
    assert 'parsed["preprocess_prompt"]' not in src
    assert "restore_warm_s" in src
    assert "scipy.signal" in src


def _pace_body(**overrides):
    raw = {
        "pace": True,
        "reference_audio_base64": base64.b64encode(b"RIFFclip").decode("ascii"),
        "reference_transcript": "first sentence.",
        "sample_audio_base64": base64.b64encode(b"RIFFsample").decode("ascii"),
        "sample_transcript": "first sentence. and the rest of the sample.",
    }
    raw.update(overrides)
    return raw


def test_pace_request_carries_the_clip_and_the_whole_sample_and_no_items():
    assert is_pace_request(_pace_body())
    assert not is_pace_request(_pace_body(items=[{"key": "s0", "text": "Hi."}]))
    assert not is_pace_request(_body())
    parsed = parse_pace_request(_pace_body())
    assert parsed["reference_audio"] == b"RIFFclip"
    assert parsed["sample_audio"] == b"RIFFsample"
    assert parsed["sample_transcript"].startswith("first sentence.")
    for field in ("sample_audio_base64", "reference_transcript", "sample_transcript"):
        with pytest.raises(OmniVoiceRequestError):
            parse_pace_request(_pace_body(**{field: " "}))


def test_pace_is_the_clip_length_over_its_words_at_the_sample_pace():
    # The sample paces the clip's words at 100 tokens; the clip is 92 long.
    assert pace_from_estimate(92, 100.0) == pytest.approx(0.92)
    # The clip is the whole sample, so the two estimates agree.
    assert pace_from_estimate(300, 300.0) == 1.0
    # A clip slower than its sample is not sped up; the request range ends at 1.
    assert pace_from_estimate(110, 100.0) == 1.0
    assert pace_from_estimate(10, 100.0) == 0.75
    # Nothing to compare: the clip's own pace.
    assert pace_from_estimate(0, 100.0) == 1.0
    assert pace_from_estimate(100, 0.0) == 1.0


def test_endpoint_annotates_request_so_fastapi_reads_headers_not_a_query_param():
    """An unannotated `request` becomes a required query param and every POST 422s."""
    src = (Path(__file__).parent / "omnivoice_worker.py").read_text()
    assert "from fastapi import Request" in src
    assert "def synthesize_batch(self, body: dict, request: Request):" in src
    # A warm body returns before _render. It does not call generate.
    assert "if is_warm_request(body):" in src


def test_warm_request_carries_no_speech():
    assert is_warm_request({"warm": True}) is True
    assert is_warm_request({"warm": True, "items": [{"key": "0", "text": "Hi."}]}) is False
    assert is_warm_request({"warm": True, "reference_audio_base64": "YQ=="}) is False
    assert is_warm_request({"warm": False}) is False
    assert is_warm_request("warm") is False
    with pytest.raises(OmniVoiceRequestError):
        parse_batch_request({"warm": True})


def test_render_splits_at_sentences_and_joins_without_a_dip():
    """A long row is rendered as short pieces, joined without a digital-zero dip.

    Upstream would do this itself, but `chunk_text_punctuation` splits on
    commas and `cross_fade_chunks` ramps each piece to zero before inserting
    0.1 s of digital zeros — the 0.09–0.12 s / −180 dB seam a listener hears
    (11–14 per section on `job 252d55ad`). The worker does the split and the
    join itself, so neither upstream behaviour is reachable.
    """
    worker = Path(__file__).with_name("omnivoice_worker.py").read_text(encoding="utf-8")
    # Upstream still must not re-split a piece we already made coherent. The
    # gate is derived per call from this group's own estimate, because
    # upstream's estimate is relative to the reference and a fixed number can
    # fall under a long piece on some clone.
    assert "audio_chunk_threshold" in worker
    assert "_no_split_threshold(" in worker
    assert "from omnivoice_contract import (" in worker
    # Per-piece fade/pad off, or the join would multiply two ramps to zero.
    assert '"fade_duration": 0.0' in worker
    assert '"edge_trim": EDGE_TRIM_ID' in worker
    delivery = (Path(__file__).parent / "omnivoice_delivery.py").read_text()
    assert 'EDGE_TRIM_ID = "edge55"' in delivery
    contract = (Path(__file__).parent / "omnivoice_contract.py").read_text()
    assert 'EDGE_TRIM_ID = "edge55"' in contract
    assert recipe_id(num_step=16).endswith("-edge55")
    assert '"pad_duration": 0.0' in worker
    # The pieces are planned by the contract, and joined by our own code
    # using the contract's equal-power gain curve (never a per-piece ramp).
    assert "plan_pieces" in worker
    assert "join_pieces" in worker
    assert "crossfade_gains(k)" in worker
    # Upstream's own sub-splitter is never invoked with its defaults.
    assert "audio_chunk_duration" not in worker


def test_sentence_units_do_not_split_on_commas_or_abbreviations():
    text = "Dr. King paid $3.50 for 2 books, then left. He was tired; he slept! Was he?"
    units = sentence_units(text)
    assert units == [
        "Dr. King paid $3.50 for 2 books, then left.",
        "He was tired; he slept!",
        "Was he?",
    ]
    # A comma or an abbreviation period must not end a unit on its own.
    assert all(not unit.endswith(",") for unit in units)
    assert "Dr. King" in units[0]


def test_sentence_units_keep_a_closing_quote_with_its_sentence():
    assert sentence_units('He said "go now." Then he left.') == [
        'He said "go now."',
        "Then he left.",
    ]


def test_plan_pieces_stays_inside_the_coherent_window():
    # The measured rate for job 252d55ad section 1: 2,482 chars over ~172 s.
    rate = 2482 / 172.0
    text = "A sentence of moderate length here. " * 64
    pieces = plan_pieces(text, chars_per_second=rate)
    assert len(pieces) > 1
    for piece in pieces:
        # Every piece is a whole sentence boundary, never a mid-sentence cut.
        assert piece.rstrip().endswith((".", "!", "?", "…"))
        assert len(piece) / rate <= PIECE_MAX_S + 0.5
    # The text survives in order, with nothing dropped or reordered.
    assert " ".join(pieces).split() == text.split()


def test_plan_pieces_leaves_a_short_row_whole():
    text = "One short sentence."
    assert plan_pieces(text, chars_per_second=14.0) == [text]


def test_plan_pieces_reproduces_upstreams_chunk_width():
    """The window must match the run that scored 0.981, not approximate it.

    Upstream derives its chunk width from the model's own estimate:
    `audio_chunk_duration * frame_rate / avg_tokens_per_char`, i.e.
    `audio_chunk_duration * chars / estimated_seconds`. `plan_pieces` is fed
    exactly that rate, so each piece lands within that same width — only the
    cut position and the join change, not how much audio one pass speaks.

    This holds whatever the estimate's calibration is, because both sides use
    the same estimate. That matters: upstream's estimate is relative to the
    reference clip (2.24x wall clock on this job), so a width derived from wall
    clock instead would not line up.
    """
    chars = 2482  # job 252d55ad section 1
    text = ("Mara stopped at the bridge and listened to the water as it passed "
            "through the reeds. ") * 26
    text = text[:chars]
    frame_rate = 75.0
    for estimated_seconds in (172.0, 385.3):
        rate = chars / estimated_seconds
        avg_tokens_per_char = (estimated_seconds * frame_rate) / chars
        upstream_width = int(PIECE_TARGET_S * frame_rate / avg_tokens_per_char)
        pieces = plan_pieces(text, chars_per_second=rate)
        assert len(pieces) > 1
        # Every piece is within one upstream chunk width of the target, never
        # past the hard ceiling, and the full text survives in order.
        for piece in pieces:
            assert len(piece) <= upstream_width + 8, (len(piece), upstream_width)
            assert len(piece) / rate <= PIECE_MAX_S + 0.5
        assert " ".join(pieces).split() == text.split()
    # With the wall-clock estimate this row splits into the observed seam count.
    assert 10 <= round(chars / (PIECE_TARGET_S * (chars / 172.0))) <= 14


def test_plan_pieces_cuts_a_single_over_long_sentence():
    rate = 14.0
    long_sentence = ("word " * 900).strip() + "."
    pieces = plan_pieces(long_sentence, chars_per_second=rate)
    assert len(pieces) > 1
    assert all(len(piece) <= PIECE_MAX_S * rate + 1 for piece in pieces)
    assert " ".join(pieces).split() == long_sentence.split()


def test_every_piece_fits_the_item_character_cap():
    rate = 2482 / 172.0
    text = "A sentence of moderate length here. " * 200
    pieces = plan_pieces(text, chars_per_second=rate)
    assert all(len(piece) <= ITEM_TEXT_MAX_CHARS for piece in pieces)


def test_no_split_threshold_is_derived_above_the_longest_piece():
    """The gate must be computed per call, not fixed.

    Upstream compares `estimate(row)` against `audio_chunk_threshold *
    frame_rate`, and that estimate is relative to the reference clip, so a
    constant cannot be trusted to clear every clone's pieces. The worker
    derives it from the pieces it is about to send; a fixed value would let a
    long piece reach upstream's comma splitter and fade-to-zero join.
    """
    worker = Path(__file__).with_name("omnivoice_worker.py").read_text(encoding="utf-8")
    assert "def _no_split_threshold(" in worker
    # One frame of headroom, because upstream truncates with `int()`.
    assert "(longest + 1) / frame_rate" in worker
    # A degenerate group still gets a gate that cannot fire.
    assert FALLBACK_THRESHOLD_FRAMES > 0


def test_piece_recipe_is_what_the_cache_key_names():
    """Only the piece window, the join, and the tail trim change the audio."""
    recipe = piece_recipe_id()
    assert recipe == "p15-25j0.1-t"
    # The derived gate is not identity: any value above the longest piece
    # makes upstream's splitter a no-op, so those all render identical audio.
    assert "-c" not in recipe


def test_join_window_is_the_overlap_upstream_already_used():
    """No invented window length: 0.1 s is `cross_fade_chunks`' own fade size."""
    assert JOIN_CROSSFADE_S == 0.1
    assert crossfade_samples(24_000) == 2_400
    assert crossfade_samples(24_000) / 24_000 == JOIN_CROSSFADE_S


def test_crossfade_gains_hold_constant_power_with_no_zero_dip():
    """The join must sum, not ramp to silence.

    Upstream's `cross_fade_chunks` ramps the outgoing tail to zero and then
    inserts `silence/3` of digital zeros — a ~100 ms hole at −180 dB. An
    equal-power join keeps `out**2 + in**2 == 1` throughout, so the seam has
    no gap and no level collapse.
    """
    count = crossfade_samples(24_000)
    outgoing, incoming = crossfade_gains(count)
    assert len(outgoing) == len(incoming) == count
    # Endpoints: fully outgoing at the start, fully incoming at the end.
    assert outgoing[0] == pytest.approx(1.0)
    assert incoming[0] == pytest.approx(0.0)
    assert outgoing[-1] == pytest.approx(0.0, abs=1e-9)
    assert incoming[-1] == pytest.approx(1.0)
    # Constant power at every sample of the overlap.
    for out_gain, in_gain in zip(outgoing, incoming):
        assert out_gain**2 + in_gain**2 == pytest.approx(1.0, abs=1e-9)
    # No sample of the overlap is silent: the incoming piece is already
    # singing by the time the outgoing one hands over.
    assert all(in_gain > 0.0 for in_gain in incoming[1:])
    # Monotone hand-over, no oscillation.
    assert outgoing == sorted(outgoing, reverse=True)
    assert incoming == sorted(incoming)


def test_crossfade_gains_degenerate_sizes():
    assert crossfade_gains(0) == ([], [])
    assert crossfade_gains(1) == ([1.0], [0.0])


def test_batch_default_is_the_page_the_container_can_carry():
    assert BATCH_DEFAULT < BATCH_MAX
    assert batch_limit({}) == BATCH_MAX
    parsed = parse_batch_request(
        _body(items=[{"key": f"s{i}", "text": "Hello."} for i in range(BATCH_DEFAULT)])
    )
    assert len(parsed["items"]) == BATCH_DEFAULT


def _worker_methods(*names: str) -> dict[str, object]:
    """Compile the worker's own methods against only its `omnivoice_contract` imports.

    The worker module imports `modal`, which this suite does not install, so it
    cannot be imported. The methods are lifted out of its source instead and run
    in a namespace holding exactly what the worker imports from the contract. A
    name the method uses but the worker never imports is then a `NameError`
    here, not a 500 on the GPU (the `PIECE_MAX_S` import that #414 missed).
    """

    import ast

    tree = ast.parse(Path(__file__).with_name("omnivoice_worker.py").read_text(encoding="utf-8"))
    imports = [
        node
        for node in tree.body
        if isinstance(node, ast.ImportFrom) and node.module == "omnivoice_contract"
    ]
    assert imports, "worker no longer imports omnivoice_contract"
    cls = next(
        node for node in tree.body if isinstance(node, ast.ClassDef) and node.name == "OmniVoiceWorker"
    )
    funcs = [node for node in cls.body if isinstance(node, ast.FunctionDef) and node.name in names]
    assert {f.name for f in funcs} == set(names)
    module = ast.Module(body=[*imports, *funcs], type_ignores=[])
    namespace: dict[str, object] = {"Any": object}
    exec(compile(ast.fix_missing_locations(module), "omnivoice_worker.py", "exec"), namespace)
    return {name: namespace[name] for name in names}


class _Tensor:
    def __init__(self, n: int) -> None:
        self._n = n

    def size(self, _dim: int) -> int:
        return self._n


class _StubModel:
    """Duration estimator at a fixed rate, so a piece plan is deterministic."""

    def __init__(self, seconds_per_char: float, frame_rate: float = 25.0) -> None:
        self._spc = seconds_per_char
        outer = self

        class _Config:
            pass

        class _Tokenizer:
            config = _Config()

        _Tokenizer.config.frame_rate = frame_rate
        self.audio_tokenizer = _Tokenizer()

        class _Estimator:
            def estimate_duration(self, text, ref_text, ref_len, low_threshold=None):
                return len(text) * outer._spc * frame_rate

        self.duration_estimator = _Estimator()


class _StubPrompt:
    ref_text = "Hello there."
    ref_audio_tokens = _Tensor(50)


def _stub_worker(seconds_per_char: float):
    methods = _worker_methods("_plan_pieces", "_no_split_threshold")

    class _Worker:
        model = _StubModel(seconds_per_char)
        _plan_pieces = methods["_plan_pieces"]
        _no_split_threshold = methods["_no_split_threshold"]

    return _Worker()


def test_worker_plans_one_piece_inside_the_window_and_several_past_it():
    worker = _stub_worker(seconds_per_char=0.05)
    short = "A short sentence. " * 5
    assert worker._plan_pieces(short, _StubPrompt, None) == [short]
    # 2,000 chars at 0.05 s/char is 100 s: well past PIECE_MAX_S.
    long_text = "This is one full sentence of narration. " * 50
    pieces = worker._plan_pieces(long_text, _StubPrompt, None)
    assert len(pieces) > 1
    assert "".join(pieces).replace(" ", "") == long_text.replace(" ", "")


def test_worker_no_split_gate_sits_above_every_piece():
    worker = _stub_worker(seconds_per_char=0.05)
    pieces = ["One sentence here.", "Another sentence follows it."]
    assert worker._no_split_threshold(pieces, _StubPrompt, None) > 0
    assert worker._no_split_threshold([], _StubPrompt, None) > 0
