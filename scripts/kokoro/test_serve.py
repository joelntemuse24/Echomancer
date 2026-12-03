"""Dedicated-container entry: bind address and lane count, no models."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts" / "kokoro"))

pytest.importorskip("fastapi")

from contract import container_cpus, cpu_platform, dedicated_workers, lane_count, pin_onnx_thread_env  # noqa: E402
from serve import configure, listen_address  # noqa: E402
from server import create_app  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402


class FakeEngine:
    def __init__(self) -> None:
        self._stock = object()
        self._packs = {"bm_george": object()}
        self.drew_error = None

    def ensure_drew(self) -> bool:
        return True

    @property
    def drew_loaded(self) -> bool:
        return True


def test_listen_address_prefers_port() -> None:
    assert listen_address({"PORT": "9090"}) == ("0.0.0.0", 9090)
    assert listen_address({"KOKORO_PORT": "8794"}) == ("0.0.0.0", 8794)
    assert listen_address({"KOKORO_HOST": "127.0.0.1", "PORT": "1"}) == ("127.0.0.1", 1)


def test_container_cpus_follow_the_cgroup_quota() -> None:
    assert container_cpus(cpu_max="800000 100000") == 8
    assert container_cpus(cpu_max="200000 100000") == 2
    assert container_cpus(4, cpu_max="800000 100000") == 4
    assert container_cpus(cpu_max="max 100000") >= 1
    assert container_cpus(cpu_max="max 100000", env={"KOKORO_CPUS": "8"}) == 8
    assert container_cpus(cpu_max="max 100000", env={"CLOUD_RUN_CPU": "4000m"}) == 4


def test_dedicated_workers_follow_cores_and_cap() -> None:
    assert dedicated_workers({}, cores=4) == 4
    assert dedicated_workers({}, cores=16) == 8
    assert dedicated_workers({"KOKORO_CONCURRENCY": "3"}, cores=8) == 3
    assert dedicated_workers({"KOKORO_CONCURRENCY": "16"}, cores=16) == 16
    assert dedicated_workers({"KOKORO_CONCURRENCY": "32"}, cores=16) == 16
    assert dedicated_workers({"KOKORO_CONCURRENCY": "8"}, cores=4) == 4
    assert lane_count({}, cores=6) == 5
    assert lane_count({"KOKORO_LOCAL_CONCURRENCY": "1"}, cores=6) == 1
    assert lane_count({"KOKORO_SERVE": "dedicated", "KOKORO_CONCURRENCY": "6"}, cores=8) == 6


def test_configure_names_the_session_pool(tmp_path: Path) -> None:
    env = {
        "KOKORO_MODELS_DIR": str(tmp_path),
        "KOKORO_STAGE_WEIGHTS": "0",
        "KOKORO_CONCURRENCY": "3",
        "PORT": "8080",
    }
    host, port, workers = configure(env)
    assert (host, port, workers) == ("0.0.0.0", 8080, 3)
    assert env["KOKORO_SERVE"] == "dedicated"
    assert env["KOKORO_ORT_SESSIONS"] == "3"
    assert env["KOKORO_ONNX_THREADS"] == "1"
    assert env["OMP_NUM_THREADS"] == "1"
    assert env["MKL_NUM_THREADS"] == "1"
    assert env["OPENBLAS_NUM_THREADS"] == "1"


def test_health_reports_dedicated_lanes() -> None:
    env = {
        "KOKORO_TOKEN": "local-token",
        "KOKORO_SERVE": "dedicated",
        "KOKORO_CONCURRENCY": "3",
        "KOKORO_ONNX_THREADS": "1",
    }
    body = TestClient(create_app(FakeEngine(), env=env)).get("/health").json()
    assert body["ok"] is True
    assert body["workers"] == 3
    assert body["threads"] == 1
    assert body["sessions"] == 1
    assert body["ompNumThreads"] == "1" or body["ompNumThreads"] is not None
    assert "torchBlocked" in body
    assert "cores" in body
    assert body["drewSessions"] == 0
    assert "cpuFlags" in body
    assert "avx512" in body
    assert "vnni" in body
    assert "sessionOptions" in body
    assert "rssCurrentMb" in body


def test_pin_onnx_thread_env_fills_and_preserves() -> None:
    env = {"KOKORO_ONNX_THREADS": "1"}
    assert pin_onnx_thread_env(env) == 1
    assert env["OMP_NUM_THREADS"] == "1"
    assert env["MKL_NUM_THREADS"] == "1"
    env2 = {"KOKORO_ONNX_THREADS": "1", "OMP_NUM_THREADS": "4"}
    pin_onnx_thread_env(env2)
    assert env2["OMP_NUM_THREADS"] == "4"
    assert env2["MKL_NUM_THREADS"] == "1"


def test_cpu_platform_reads_flags() -> None:
    info = cpu_platform(
        "processor : 0\n"
        "model name : Intel(R) Xeon(R) Test\n"
        "flags : fpu avx avx2 avx512f avx512_vnni fma sse4_2\n"
    )
    assert info["model"].startswith("Intel")
    assert info["avx512"] is True
    assert info["vnni"] is True
    assert info["amxInt8"] is False
    assert "avx512_vnni" in info["flags"]


def test_session_option_values_follow_env(monkeypatch) -> None:
    import os
    import sys

    sowell = Path(__file__).resolve().parents[1] / "sowell"
    sys.path.insert(0, str(sowell))
    import onnx_engine

    monkeypatch.setenv("KOKORO_ONNX_THREADS", "2")
    monkeypatch.setenv("KOKORO_ONNX_INTER_OP", "4")
    monkeypatch.setenv("KOKORO_ONNX_EXEC", "parallel")
    monkeypatch.setenv("KOKORO_ONNX_GRAPH_OPT", "extended")
    monkeypatch.setenv("KOKORO_ONNX_SPINNING", "0")
    monkeypatch.setenv("KOKORO_ONNX_MEM_PATTERN", "1")
    monkeypatch.setenv("KOKORO_ONNX_ARENA", "0")
    monkeypatch.setenv("KOKORO_PACK_RUNS", "1")
    knobs = onnx_engine.session_option_values()
    assert knobs["intraOp"] == 2
    assert knobs["interOp"] == 4
    assert knobs["execution"] == "parallel"
    assert knobs["graphOpt"] == "extended"
    assert knobs["spinning"] is False
    assert knobs["memPattern"] is True
    assert knobs["arena"] is False
    assert knobs["packRuns"] is True
    packed = onnx_engine.pack_phoneme_runs([("a", "aa"), ("b", "bb")], cap=10)
    assert packed == [("ab", "aabb")]
    packed = onnx_engine.pack_phoneme_runs([("a", "aaaaaa"), ("b", "bbbbbb")], cap=10)
    assert packed == [("a", "aaaaaa"), ("b", "bbbbbb")]
