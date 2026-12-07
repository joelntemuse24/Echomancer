"""Offline checks for the OmniVoice request rules. No GPU and no Modal."""

from __future__ import annotations

import ast
import base64
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from omnivoice_contract import (
    BATCH_DEFAULT,
    BATCH_MAX,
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
    assert batch_limit({}) == BATCH_DEFAULT == 6
    assert batch_limit({"OMNIVOICE_BATCH_SIZE": "99"}) == BATCH_MAX == 8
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


def test_opening_response_negotiation_uses_one_render_and_keeps_auth():
    # Execute the real handler and render orchestration without loading Modal,
    # torch, FastAPI, or ffmpeg. The lane substitutes one completed inference.
    path = Path(__file__).with_name("omnivoice_worker.py")
    tree = ast.parse(path.read_text(encoding="utf-8"))
    worker = next(node for node in tree.body if isinstance(node, ast.ClassDef)
                  and node.name == "OmniVoiceWorker")
    methods = [node for node in worker.body if isinstance(node, ast.FunctionDef)
               and node.name in ("synthesize_batch", "_render")]
    for method in methods:
        method.decorator_list = []

    from unittest.mock import patch

    reply = lambda content, **fields: SimpleNamespace(body=content, **fields)
    calls = []

    def submit(*_, **kwargs):
        calls.append(kwargs)
        return [object()]

    namespace = {
        "Any": Any,
        "Request": object,
        "parse_batch_request": parse_batch_request,
        "is_warm_request": is_warm_request,
        "OmniVoiceRequestError": OmniVoiceRequestError,
        "_token_ok": lambda token: token == "token",
        "_presented_token": lambda headers: headers.get("authorization"),
        "_load_reference": lambda _: (object(), 24000),
        "_pcm_to_mp3": lambda *_: (b"ID3demo", 1.25),
        "CONTAINER_TIMEOUT_S": CONTAINER_TIMEOUT_S,
        "GPU": "L4",
        "time": SimpleNamespace(perf_counter=lambda: 0),
        "base64": base64,
    }
    exec(compile(ast.Module(body=methods, type_ignores=[]), str(path), "exec"), namespace)
    instance = SimpleNamespace(_lane=SimpleNamespace(submit=submit),
                               model=SimpleNamespace(sampling_rate=24000), kernel="fake")
    instance._render = lambda *args, **kwargs: namespace["_render"](instance, *args, **kwargs)
    body = _body(items=[{"key": "0", "text": "A short sentence."}])
    headers = {"authorization": "token", "x-omnivoice-response": "opening-mp3-v1"}

    with patch.dict("sys.modules", {"fastapi.responses": SimpleNamespace(Response=reply, JSONResponse=reply)}):
        endpoint = namespace["synthesize_batch"]
        denied = endpoint(instance, body, SimpleNamespace(headers={**headers, "authorization": "bad"}))
        assert denied.status_code == 401 and len(calls) == 0
        invalid = endpoint(instance, {**body, "reference_transcript": ""}, SimpleNamespace(headers=headers))
        assert invalid.status_code == 422 and len(calls) == 0
        binary = endpoint(instance, body, SimpleNamespace(headers=headers))
        assert binary.media_type == "audio/mpeg" and binary.body == b"ID3demo"
        assert binary.headers["x-omnivoice-duration-s"] == "1.25"
        assert binary.headers["x-omnivoice-recipe"] == "omnivoice-fp16-step16-raw"
        assert len(calls) == 1
        legacy = endpoint(instance, body, SimpleNamespace(headers={"authorization": "token"}))
        assert base64.b64decode(legacy["items"][0]["audio_b64"]) == binary.body
        assert len(calls) == 2
