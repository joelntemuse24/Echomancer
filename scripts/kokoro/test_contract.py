"""Contract parity for the self-hosted Kokoro server.

These tests do not need Modal, torch, ONNX Runtime, or a model. They compare
`scripts/kokoro/contract.py` against the deployed container's answers as the
worker sees them (`src/lib/tts/providers/{drew,sowell,arthur,heart}.ts` and
`src/lib/tts/kokoro-master.ts`), using a fake engine.

What is pinned here is the part a URL swap must not change:

* status codes and JSON bodies for a bad token, a bad body, a bad voice, a
  text over the cap, prosody G, and every lane busy;
* the 200 header set, including `x-kokoro-runtime: onnx`, which
  `drewTakeMismatch` refuses when it differs from the worker's own
  `KOKORO_RUNTIME`;
* the mastered bundle: MP3 then WAV, with lengths that add up to the body;
* that the request body for Drew carries `voice: "drew"` and the app speed,
  so the server multiplies by 0.88 once.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts" / "kokoro"))
sys.path.insert(0, str(ROOT / "scripts" / "sowell"))

import contract  # noqa: E402
from contract import (  # noqa: E402
    KOKORO_BUNDLE_CONTENT_TYPE,
    Result,
    authorized,
    apply_thread_env,
    effective_workers,
    handle_speak,
    handle_warm,
    onnx_threads,
    parse_body,
    unauthorized,
)


class FakeEngine:
    """The shape `handle_speak` uses, and nothing more."""

    def __init__(
        self,
        wav: bytes = b"RIFF" + b"x" * 1600,
        drew: bool = True,
        arthur: bool = True,
    ) -> None:
        self.wav = wav
        self.drew = drew
        self.arthur = arthur
        self.drew_error = None if drew else "no export"
        self.arthur_error = None if arthur else "no export"
        self.calls: list[tuple[str, str, float]] = []
        self.prosodies: list[str | None] = []

    def ensure_drew(self) -> bool:
        return self.drew

    def ensure_arthur(self) -> bool:
        return self.arthur

    @property
    def drew_loaded(self) -> bool:
        return self.drew

    def speak(self, text: str, voice: str, speed: float, prosody: str | None = None):
        self.calls.append((text, voice, speed))
        self.prosodies.append(prosody)
        return self.wav, {
            "voice": voice,
            "speed": 0.88 if voice == "drew" else 1.0,
            "seconds": 1.5,
            "chars": len(text),
            "prosody": "G" if prosody == "G" and voice == "drew" else None,
            "arthurProsody": "track8p" if voice == "arthur" else None,
            "arthurWeights": "kokoro-v1_0-denoised" if voice == "arthur" else None,
        }


def test_unauthorized_body_matches_the_container() -> None:
    result = unauthorized()
    assert result.status == 401
    assert result.json() == {"ok": False, "error": "unauthorized"}
    assert authorized("Bearer secret", {"KOKORO_TOKEN": "secret"}) is True
    # Every voice token is an alias for the one shared value.
    for name in ("SOWELL_TOKEN", "DREW_TOKEN", "ARTHUR_TOKEN", "HEART_TOKEN"):
        assert authorized("Bearer secret", {name: "secret"}) is True
    assert authorized("Bearer wrong", {"KOKORO_TOKEN": "secret"}) is False
    # An unset token never authorizes, so an unconfigured host fails closed.
    assert authorized("Bearer ", {"KOKORO_TOKEN": ""}) is False


def test_a_bad_body_is_a_400_like_fastapi() -> None:
    parsed = parse_body(b"{not json")
    assert isinstance(parsed, Result) and parsed.status == 400
    assert parsed.json() == {"ok": False, "error": "body is not JSON"}
    parsed = parse_body(b"[]")
    assert isinstance(parsed, Result) and parsed.status == 400
    assert parse_body(b'{"text":"hi"}') == {"text": "hi"}


def test_text_cap_and_voice_allowlist_match_the_container() -> None:
    engine = FakeEngine()
    over = handle_speak(engine, {"text": "a" * 2001})
    assert over.status == 400 and over.json() == {"ok": False, "error": "text cap"}
    blank = handle_speak(engine, {"text": "   "})
    assert blank.status == 400 and blank.json()["error"] == "text cap"
    bad = handle_speak(engine, {"text": "hello", "voice": "../etc/passwd"})
    assert bad.status == 400 and bad.json()["error"] == "voice is not allowed"
    assert engine.calls == []


def test_prosody_g_for_drew_runs_on_the_onnx_runtime() -> None:
    engine = FakeEngine()
    result = handle_speak(engine, {"text": "hello", "voice": "drew", "prosody": "G"})
    assert result.status == 200
    assert result.headers["x-kokoro-prosody"] == "G"
    assert engine.prosodies == ["G"]
    # A missing field and a leftover fujisaki-v1 request both mean G for Drew.
    missing = handle_speak(engine, {"text": "hello", "voice": "drew"})
    assert missing.status == 200 and missing.headers["x-kokoro-prosody"] == "G"
    fujisaki = handle_speak(engine, {"text": "hello", "voice": "drew", "prosody": "fujisaki-v1"})
    assert fujisaki.status == 200 and fujisaki.headers["x-kokoro-prosody"] == "G"
    assert engine.prosodies == ["G", "G", "G"]
    # G on another voice, and Arthur's Fujisaki, still need the torch graph.
    arthur = handle_speak(engine, {"text": "hello", "voice": "arthur", "prosody": "G"})
    assert arthur.status == 400
    assert arthur.json()["error"] == "prosody G needs KOKORO_RUNTIME=torch"
    arthur_fujisaki = handle_speak(
        engine, {"text": "hello", "voice": "arthur", "prosody": "fujisaki-v1"}
    )
    assert arthur_fujisaki.status == 400
    assert arthur_fujisaki.json()["error"] == "prosody fujisaki-v1 needs KOKORO_RUNTIME=torch"
    # Fujisaki is Arthur-only: a leftover request for Heart or Walter
    # renders stock on ONNX and reports no Fujisaki prosody.
    heart = handle_speak(engine, {"text": "hello", "voice": "af_heart", "prosody": "fujisaki-v1"})
    assert heart.status == 200
    assert "x-kokoro-prosody" not in heart.headers
    sowell = handle_speak(engine, {"text": "hello", "voice": "am_sowell", "prosody": "fujisaki-v1"})
    assert sowell.status == 200
    assert "x-kokoro-prosody" not in sowell.headers
    unknown = handle_speak(engine, {"text": "hello", "prosody": "Z"})
    assert unknown.status == 400 and unknown.json()["error"] == "prosody is not supported"
    assert engine.prosodies == ["G", "G", "G", "", ""]


def test_drew_without_weights_is_a_503_the_worker_reads_as_unavailable() -> None:
    result = handle_speak(FakeEngine(drew=False), {"text": "hello", "voice": "drew"})
    assert result.status == 503
    assert result.json()["code"] == "DREW_UNAVAILABLE"


def test_arthur_without_weights_is_a_503_the_worker_reads_as_unavailable() -> None:
    result = handle_speak(FakeEngine(arthur=False), {"text": "hello", "voice": "arthur"})
    assert result.status == 503
    assert result.json()["code"] == "ARTHUR_UNAVAILABLE"


def test_a_busy_host_answers_the_container_429() -> None:
    busy = handle_speak(FakeEngine(), {"text": "hello"}, lane_free=False)
    assert busy.status == 429
    assert busy.json() == {"ok": False, "deferred": True}
    warm_busy = handle_warm(lane_free=False)
    assert warm_busy.status == 200 and warm_busy.json() == {"ok": True, "state": "busy"}
    warm = handle_warm(lane_free=True)
    assert warm.status == 200 and warm.json() == {"ok": True, "state": "warm"}


def test_a_take_carries_every_header_the_worker_validates() -> None:
    engine = FakeEngine()
    result = handle_speak(
        engine, {"text": "The harbor was quiet.", "voice": "drew", "speed": 1, "prosody": ""}
    )
    assert result.status == 200
    assert result.media_type == "audio/wav"
    # Drew's cache key names the runtime, the Kokoro speed, and the lexicon.
    assert result.headers["x-kokoro-runtime"] == "onnx"
    assert result.headers["x-kokoro-voice"] == "drew"
    assert result.headers["x-kokoro-speed"] == "0.88"
    assert result.headers["x-kokoro-pronunciation"] == "lex1"
    assert "x-kokoro-arthur-prosody" not in result.headers
    assert "x-kokoro-arthur-weights" not in result.headers
    # Timing headers the worker logs, same names as the container.
    for name in (
        "x-sowell-wall-ms",
        "x-sowell-load-ms",
        "x-sowell-infer-ms",
        "x-sowell-first-audio-ms",
        "x-sowell-audio-ms",
        "x-sowell-init",
        "x-sowell-chars",
    ):
        assert name in result.headers, name
    # 0.88 was applied once, by the engine, from the app's 1.0.
    assert engine.calls == [("The harbor was quiet.", "drew", 1)]


def test_an_arthur_take_proves_track8_from_the_loaded_manifest() -> None:
    engine = FakeEngine()
    result = handle_speak(engine, {"text": "The harbor was quiet.", "voice": "arthur", "speed": 1})
    assert result.status == 200
    assert result.headers["x-kokoro-voice"] == "arthur"
    assert result.headers["x-kokoro-arthur-prosody"] == "track8p"
    assert result.headers["x-kokoro-arthur-weights"] == "kokoro-v1_0-denoised"
    stale = FakeEngine()

    def speak(text: str, voice: str, speed: float, prosody: str | None = None):
        wav, report = FakeEngine.speak(stale, text, voice, speed, prosody)
        report["arthurProsody"] = None
        return wav, report

    stale.speak = speak  # type: ignore[method-assign]
    older = handle_speak(stale, {"text": "The harbor was quiet.", "voice": "arthur", "speed": 1})
    assert older.status == 200
    assert "x-kokoro-arthur-prosody" not in older.headers


def test_the_mastered_bundle_is_mp3_then_wav_with_matching_lengths(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import master

    mp3 = b"ID3" + b"m" * 500
    monkeypatch.setattr(
        master, "master_wav", lambda wav, seconds, recipe: (mp3, {"plan": "fast-encode"})
    )
    engine = FakeEngine()
    released: list[int] = []
    result = handle_speak(
        engine,
        {
            "text": "The harbor was quiet.",
            "voice": "am_sowell",
            "master": {"encode": "fast", "sampleRate": 44100, "bitrate": "128k", "targetTp": -1.5},
        },
        release_lane=lambda: released.append(1),
    )
    assert result.status == 200
    assert result.media_type == KOKORO_BUNDLE_CONTENT_TYPE
    assert result.headers["x-kokoro-mp3-bytes"] == str(len(mp3))
    assert result.headers["x-kokoro-wav-bytes"] == str(len(engine.wav))
    # `parseKokoroBody` requires mp3 + wav === body.length, and takes the tail
    # as the raw WAV.
    assert int(result.headers["x-kokoro-mp3-bytes"]) + int(
        result.headers["x-kokoro-wav-bytes"]
    ) == len(result.body)
    assert result.body[: len(mp3)] == mp3
    assert result.body[len(mp3) :] == engine.wav
    # The lane went back before ffmpeg ran.
    assert released == [1]


def test_the_bundle_is_claimed_only_for_a_dict_recipe() -> None:
    result = handle_speak(FakeEngine(), {"text": "hello", "master": "loudnorm"})
    assert result.status == 400
    assert result.json()["error"] == "master is not an object"


def test_a_broken_engine_answer_is_a_500_with_the_message() -> None:
    class Broken(FakeEngine):
        def speak(self, text: str, voice: str, speed: float, prosody: str | None = None):
            raise RuntimeError("Kokoro returned no audio")

    result = handle_speak(Broken(), {"text": "hello"})
    assert result.status == 500
    assert result.json() == {"ok": False, "error": "Kokoro returned no audio"}


def test_opener_mode_defaults_to_one_lane_and_four_threads() -> None:
    # Modal stays the fleet: the worker sends one section-0 request, so the
    # spare cores go to that forward.
    assert onnx_threads({}) == 4
    assert effective_workers({}, cores=6) == 1
    # Five threads still fit the five-core budget and stay one lane.
    assert effective_workers({"KOKORO_ONNX_THREADS": "5"}, cores=6) == 1
    # An explicit multi-worker override is kept when the thread budget allows.
    assert effective_workers(
        {"KOKORO_ONNX_THREADS": "1", "KOKORO_LOCAL_CONCURRENCY": "5"}, cores=6
    ) == 5
    env: dict[str, str] = {}
    assert apply_thread_env(env) == 4
    assert env["KOKORO_ONNX_THREADS"] == "4"
    assert env["OMP_NUM_THREADS"] == "4"
    assert env["OPENBLAS_NUM_THREADS"] == "4"
    assert env["MKL_NUM_THREADS"] == "4"
    kept = {"KOKORO_ONNX_THREADS": "2", "OMP_NUM_THREADS": "3"}
    assert apply_thread_env(kept) == 2
    assert kept["KOKORO_ONNX_THREADS"] == "2"
    assert kept["OMP_NUM_THREADS"] == "3"


def test_unset_kokoro_local_reads_fleet_mode_from_worker_env(tmp_path, monkeypatch) -> None:
    worker_env = tmp_path / ".env.worker"
    worker_env.write_text("KOKORO_LOCAL=1\nKOKORO_TOKEN=not-a-secret\n", encoding="utf-8")
    monkeypatch.setenv("WORKER_ENV_FILE", str(worker_env))
    monkeypatch.delenv("KOKORO_LOCAL", raising=False)
    # Importing server.py pins opener thread defaults onto the process env.
    monkeypatch.delenv("KOKORO_ONNX_THREADS", raising=False)
    monkeypatch.delenv("KOKORO_LOCAL_CONCURRENCY", raising=False)
    assert contract.local_fleet_mode() is True
    assert onnx_threads() == 1
    assert effective_workers(cores=6) == 5

    worker_env.write_text("KOKORO_LOCAL=\n", encoding="utf-8")
    assert contract.local_fleet_mode() is False
    assert onnx_threads() == 4
    assert effective_workers(cores=6) == 1

    # An explicit test map does not consult the worker file.
    assert contract.local_fleet_mode({}) is False


def test_ecosystem_reads_kokoro_local_from_worker_env(tmp_path) -> None:
    import json
    import os
    import subprocess

    worker_env = tmp_path / ".env.worker"
    worker_env.write_text("KOKORO_LOCAL=1\n", encoding="utf-8")
    env = os.environ.copy()
    env.pop("KOKORO_LOCAL", None)
    env.pop("KOKORO_LOCAL_CONCURRENCY", None)
    env.pop("KOKORO_ONNX_THREADS", None)
    env["WORKER_ENV_FILE"] = str(worker_env)
    script = (
        "const cfg = require('./scripts/kokoro/ecosystem.config.cjs');"
        "const env = cfg.apps[0].env;"
        "process.stdout.write(JSON.stringify({"
        "local: env.KOKORO_LOCAL, workers: env.KOKORO_LOCAL_CONCURRENCY,"
        "threads: env.KOKORO_ONNX_THREADS}));"
    )
    fleet = json.loads(
        subprocess.check_output(["node", "-e", script], cwd=ROOT, env=env, text=True)
    )
    assert fleet == {"local": "1", "workers": "5", "threads": "1"}

    worker_env.write_text("KOKORO_LOCAL=\n", encoding="utf-8")
    opener = json.loads(
        subprocess.check_output(["node", "-e", script], cwd=ROOT, env=env, text=True)
    )
    assert opener == {"local": "", "workers": "1", "threads": "4"}


def test_local_fleet_keeps_five_one_thread_lanes() -> None:
    fleet = {"KOKORO_LOCAL": "1"}
    assert onnx_threads(fleet) == 1
    assert effective_workers(fleet, cores=6) == 5
    # Two threads per lane on the same host is two lanes, not five.
    assert effective_workers({**fleet, "KOKORO_ONNX_THREADS": "2"}, cores=6) == 2
    # An explicit count is clamped to the budget, never above it.
    assert effective_workers({**fleet, "KOKORO_LOCAL_CONCURRENCY": "8"}, cores=6) == 5
    assert effective_workers({**fleet, "KOKORO_LOCAL_CONCURRENCY": "2"}, cores=6) == 2
    # A tiny host still serves one lane.
    assert effective_workers({**fleet, "KOKORO_LOCAL_CONCURRENCY": "8"}, cores=2) == 1
    # A bigger host may ask for more, up to the ceiling.
    assert effective_workers({**fleet, "KOKORO_LOCAL_CONCURRENCY": "6"}, cores=12) == 6


def test_the_worker_and_server_agree_on_the_lane_count() -> None:
    """The TS planner and this module must name the same local-fleet default."""
    source = (ROOT / "src" / "lib" / "tts" / "kokoro-local.ts").read_text()
    assert "KOKORO_LOCAL_CONCURRENCY_DEFAULT = 5" in source
    assert "KOKORO_LOCAL_CONCURRENCY_CEILING = 8" in source
    assert contract.WORKERS_DEFAULT == 5
    assert contract.WORKERS_CEILING == 8
    assert contract.OPENER_WORKERS_DEFAULT == 1
    assert contract.OPENER_THREADS_DEFAULT == 4
    assert "KOKORO_LOCAL_CONCURRENCY" in source


def test_health_payload_is_json_serializable() -> None:
    body = json.dumps({"ok": True, "rssMb": 12.5})
    assert json.loads(body)["ok"] is True
