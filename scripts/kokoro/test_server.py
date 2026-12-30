"""The FastAPI app answers the worker contract, with a fake engine.

`test_contract.py` pins the rules without a framework. This file checks that
`server.create_app` actually routes them: the same path, the same auth, the
same status codes, and the same header set, through a real ASGI client. No
ONNX graph and no model files, so it runs anywhere FastAPI does.

The real ONNX forward is not exercised here; `modal/test_kokoro_onnx.py` and
the deployed container already cover it, and this server calls the same
`OnnxEngine.speak`.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts" / "kokoro"))
sys.path.insert(0, str(ROOT / "scripts" / "sowell"))

pytest.importorskip("fastapi")
pytest.importorskip("httpx")

from fastapi.testclient import TestClient  # noqa: E402

from contract import KOKORO_BUNDLE_CONTENT_TYPE  # noqa: E402
from server import create_app  # noqa: E402

WAV = b"RIFF" + b"\x00" * 1600
ENV = {
    "KOKORO_TOKEN": "local-token",
    "KOKORO_LOCAL_CONCURRENCY": "1",
    "KOKORO_ONNX_THREADS": "1",
}


class FakeEngine:
    def __init__(self, drew: bool = True, arthur: bool = True) -> None:
        self.drew = drew
        self.arthur = arthur
        self.drew_error = None if drew else "no export"
        self.arthur_error = None if arthur else "no export"
        self.speaks: list[tuple[str, str, float]] = []
        # `health` reads these; the real OnnxEngine sets them at load.
        self._stock = object()
        self._packs = {"af_heart": object()}

    def ensure_drew(self) -> bool:
        return self.drew

    def ensure_arthur(self) -> bool:
        return self.arthur

    @property
    def drew_loaded(self) -> bool:
        return self.drew

    @property
    def arthur_loaded(self) -> bool:
        return self.arthur

    def speak(self, text: str, voice: str, speed: float, prosody: str | None = None):
        self.speaks.append((text, voice, speed))
        return WAV, {
            "voice": voice,
            "speed": 0.88 if voice == "drew" else 1.0,
            "seconds": 1.0,
            "chars": len(text),
            "prosody": None,
            "arthurProsody": "track8p" if voice == "arthur" else None,
            "arthurWeights": "kokoro-v1_0-denoised" if voice == "arthur" else None,
        }


@pytest.fixture()
def client() -> TestClient:
    app = create_app(FakeEngine(), env=dict(ENV))
    return TestClient(app)


def post(client: TestClient, payload: dict, token: str = "local-token"):
    return client.post(
        "/",
        json=payload,
        headers={"authorization": f"Bearer {token}"},
    )


def test_a_token_is_required(client: TestClient) -> None:
    body = client.post("/", json={"text": "hello"})
    assert body.status_code == 401
    assert body.json() == {"ok": False, "error": "unauthorized"}
    wrong = post(client, {"text": "hello"}, token="nope")
    assert wrong.status_code == 401


def test_speech_returns_wav_with_the_container_headers(client: TestClient) -> None:
    res = post(
        client,
        {"text": "The harbor was quiet.", "voice": "drew", "speed": 1, "prosody": ""},
    )
    assert res.status_code == 200
    assert res.headers["content-type"].startswith("audio/wav")
    assert res.content == WAV
    assert res.headers["x-kokoro-runtime"] == "onnx"
    assert res.headers["x-kokoro-voice"] == "drew"
    assert res.headers["x-kokoro-speed"] == "0.88"
    assert res.headers["x-kokoro-pronunciation"] == "lex1"
    assert "x-sowell-wall-ms" in res.headers


def test_warm_answers_without_audio(client: TestClient) -> None:
    res = post(client, {"warm": True})
    assert res.status_code == 200
    assert res.json() == {"ok": True, "state": "warm"}


def test_a_bad_body_is_json_400(client: TestClient) -> None:
    res = client.post(
        "/",
        content=b"{not json",
        headers={"authorization": "Bearer local-token", "content-type": "application/json"},
    )
    assert res.status_code == 400
    assert res.json()["error"] == "body is not JSON"


def test_the_single_lane_refuses_a_second_request_while_busy() -> None:
    """A five-lane host defers the sixth call instead of stacking it."""
    import threading

    release = threading.Event()
    started = threading.Event()

    class Slow(FakeEngine):
        def speak(self, text: str, voice: str, speed: float, prosody: str | None = None):
            started.set()
            release.wait(5)
            return super().speak(text, voice, speed, prosody)

    app = create_app(Slow(), env=dict(ENV))
    client = TestClient(app)
    results: dict = {}

    def first() -> None:
        results["first"] = post(client, {"text": "one"})

    worker = threading.Thread(target=first)
    worker.start()
    assert started.wait(5)
    second = post(client, {"text": "two"})
    assert second.status_code == 429
    assert second.json() == {"ok": False, "deferred": True}
    release.set()
    worker.join(5)
    assert results["first"].status_code == 200


def test_health_reports_the_lane_plan(client: TestClient) -> None:
    res = client.get("/health")
    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is True
    assert body["runtime"] == "onnx"
    assert body["workers"] == 1
    assert body["threads"] == 1
    assert body["drew"] is True
    assert body["arthur"] is True
    # The voice list is what the operator checks against setup-models.sh.
    assert body["voices"] == ["af_heart"]


def test_a_mastered_take_is_the_bundle(monkeypatch: pytest.MonkeyPatch) -> None:
    import master

    mp3 = b"ID3" + b"m" * 200
    monkeypatch.setattr(
        master, "master_wav", lambda wav, seconds, recipe: (mp3, {"plan": "fast-encode"})
    )
    client = TestClient(create_app(FakeEngine(), env=dict(ENV)))
    res = post(
        client,
        {"text": "hello", "master": {"encode": "fast", "sampleRate": 44100, "bitrate": "128k", "targetTp": -1.5}},
    )
    assert res.status_code == 200
    assert res.headers["content-type"].startswith(KOKORO_BUNDLE_CONTENT_TYPE)
    assert res.content == mp3 + WAV
    assert int(res.headers["x-kokoro-mp3-bytes"]) == len(mp3)
    assert int(res.headers["x-kokoro-wav-bytes"]) == len(WAV)
