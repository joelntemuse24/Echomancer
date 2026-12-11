"""Offline checks for the OmniVoice request rules. No GPU and no Modal."""

from __future__ import annotations

import base64
from pathlib import Path

import pytest

from omnivoice_contract import (
    BATCH_DEFAULT,
    BATCH_MAX,
    CHUNK_THRESHOLD_S,
    CONTAINER_TIMEOUT_S,
    STARTUP_TIMEOUT_S,
    GPU_DEFAULT,
    MAX_CONTAINERS_DEFAULT,
    NUM_STEP_DEFAULT,
    SCALEDOWN_DEFAULT_S,
    SCALEDOWN_MAX_S,
    SCALEDOWN_MIN_S,
    OmniVoiceRequestError,
    batch_limit,
    gpu_name,
    max_containers,
    num_step,
    is_warm_request,
    parse_batch_request,
    preprocess_prompt,
    recipe_id,
    scaledown_seconds,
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
    worker = Path(__file__).with_name("omnivoice_worker.py").read_text(encoding="utf-8")
    assert "min_containers=0" in worker
    assert "min_containers=1" not in worker
    assert "timeout=CONTAINER_TIMEOUT_S" in worker
    assert "startup_timeout=STARTUP_TIMEOUT_S" in worker
    assert gpu_name({}) == GPU_DEFAULT == "L4"
    assert gpu_name({"OMNIVOICE_GPU": "H100"}) == "L4"
    assert gpu_name({"OMNIVOICE_GPU": "A10G"}) == "A10G"
    assert max_containers({}) == MAX_CONTAINERS_DEFAULT == 2
    assert max_containers({"OMNIVOICE_MAX_CONTAINERS": "99"}) == 4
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
    assert "whl/cu129" in worker
    assert "download-kernels --sm sm89 --sm sm86" in worker
    assert "enable_cuda_graph=True" in worker
    assert "enable_memory_snapshot=True" in worker
    assert '"enable_gpu_snapshot": True' in worker
    assert worker.count("@modal.enter(snap=True)") == 1
    assert "snapshot_download('k2-fsa/OmniVoice')" in worker
    assert "HF_HUB_OFFLINE" in worker
    # A volume mount on the snapshot class fails at startup
    # ("cannot mount volume on non-empty path"). Kernels stay in the image.
    assert "kernels-community/liger-kernels" in worker
    assert "kernels-community/activation" in worker
    assert "echomancer-omnivoice-jit" not in worker
    assert 'volumes={"/jit"' not in worker
    # Reference trim is off unless asked for. There is no second correction.
    assert preprocess_prompt({}) is False
    assert preprocess_prompt({"OMNIVOICE_PREPROCESS": "1"}) is True


def test_recipe_moves_when_the_step_count_or_trim_changes():
    plain = recipe_id(num_step=16, preprocess_prompt=False)
    assert plain == "omnivoice-fp16-step16-raw"
    assert recipe_id(num_step=32, preprocess_prompt=False) != plain
    assert recipe_id(num_step=16, preprocess_prompt=True) != plain


def test_batch_requires_one_reference_and_a_transcript():
    parsed = parse_batch_request(_body())
    assert parsed["reference_transcript"] == "hello there"
    assert parsed["items"][0]["key"] == "s0"
    assert parsed["preprocess_prompt"] is False
    assert parsed["recipe"] == "omnivoice-fp16-step16-raw"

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
    assert 'if parsed["speed"] is not None:' in src
    assert 'gen_kwargs["speed"] = parsed["speed"]' in src
    assert "self.model.generate(**gen_kwargs)" in src


def test_request_preprocess_flag_is_what_the_recipe_names():
    parsed = parse_batch_request(_body(preprocess_prompt=True, num_step=32))
    assert parsed["preprocess_prompt"] is True
    assert parsed["num_step"] == 32
    assert parsed["recipe"] == "omnivoice-fp16-step32-trim"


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


def test_render_does_not_let_upstream_sub_split_a_packed_section():
    """A section is already packed, so upstream's 30s chunking must not run.

    Upstream splits a row into 15s pieces and stitches them through
    `cross_fade_chunks`, which inserts digital silence plus a fade at every
    cut (job 252d55ad heard 11-14 of them per section). The threshold is
    passed on every generate so the whole row is one piece.
    """
    worker = Path(__file__).with_name("omnivoice_worker.py").read_text(encoding="utf-8")
    assert CHUNK_THRESHOLD_S > 30
    # The value reaches the model on the render path.
    assert '"audio_chunk_threshold": CHUNK_THRESHOLD_S' in worker
    assert "from omnivoice_contract import (" in worker
    # No local 15s/30s literal re-introduces upstream's default.
    assert "audio_chunk_duration" not in worker


def test_batch_default_is_the_page_the_container_can_carry():
    assert BATCH_DEFAULT < BATCH_MAX
    assert batch_limit({}) == BATCH_MAX
    parsed = parse_batch_request(
        _body(items=[{"key": f"s{i}", "text": "Hello."} for i in range(BATCH_DEFAULT)])
    )
    assert len(parsed["items"]) == BATCH_DEFAULT
