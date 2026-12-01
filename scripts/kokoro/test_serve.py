"""Dedicated-container entry: bind address and lane count, no models."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts" / "kokoro"))

pytest.importorskip("fastapi")

from contract import container_cpus, dedicated_workers, lane_count  # noqa: E402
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
