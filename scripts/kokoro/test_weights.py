"""Weight archive rules. No network and no real model files."""

from __future__ import annotations

import io
import sys
import tarfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts" / "kokoro"))

from weights import WeightError, download_weights, extract_archive, log_host, prepare_models  # noqa: E402


def _archive(files: dict[str, bytes]) -> bytes:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
        for name, payload in files.items():
            info = tarfile.TarInfo(name)
            info.size = len(payload)
            archive.addfile(info, io.BytesIO(payload))
    return buffer.getvalue()


def test_log_host_keeps_the_secret_out() -> None:
    url = "https://user:s3cret@storage.example/kokoro.tar.gz?X-Goog-Signature=abc"
    assert log_host(url) == "storage.example"
    assert "s3cret" not in log_host(url)


def test_extracts_kokoro_and_drew(tmp_path: Path) -> None:
    blob = _archive(
        {
            "kokoro/manifest.json": b"{}",
            "kokoro/vocab.json": b"{}",
            "drew/manifest.json": b"{}",
            "drew/drew.npy": b"not-a-real-pack",
        }
    )
    archive = tmp_path / "weights.tar.gz"
    archive.write_bytes(blob)
    extract_archive(archive, tmp_path / "out")
    assert (tmp_path / "out" / "kokoro" / "manifest.json").read_bytes() == b"{}"
    assert (tmp_path / "out" / "drew" / "drew.npy").is_file()


def test_refuses_a_member_outside_the_two_roots(tmp_path: Path) -> None:
    blob = _archive({"etc/passwd": b"nope"})
    archive = tmp_path / "bad.tar.gz"
    archive.write_bytes(blob)
    with pytest.raises(WeightError, match="outside"):
        extract_archive(archive, tmp_path / "out")


def test_refuses_a_path_escape(tmp_path: Path) -> None:
    blob = _archive({"kokoro/../../etc/passwd": b"nope"})
    archive = tmp_path / "escape.tar.gz"
    archive.write_bytes(blob)
    with pytest.raises(WeightError, match="refusing"):
        extract_archive(archive, tmp_path / "out")


def test_download_skips_when_the_manifest_is_present(tmp_path: Path) -> None:
    stock = tmp_path / "kokoro"
    stock.mkdir()
    (stock / "manifest.json").write_text("{}")
    env = {
        "KOKORO_MODELS_DIR": str(tmp_path),
        "KOKORO_WEIGHTS_URL": "https://weights.example/secret.tar.gz",
        "KOKORO_WEIGHTS_TOKEN": "do-not-log",
    }
    assert download_weights(env) is None


def test_download_rejects_a_non_https_url(tmp_path: Path) -> None:
    env = {"KOKORO_MODELS_DIR": str(tmp_path), "KOKORO_WEIGHTS_URL": "http://example/w.tar.gz"}
    with pytest.raises(WeightError, match="https"):
        download_weights(env)


def test_file_url_stages_onto_local_disk(tmp_path: Path) -> None:
    archive = tmp_path / "weights.tar.gz"
    archive.write_bytes(
        _archive({"kokoro/manifest.json": b'{"files":{}}', "drew/manifest.json": b"{}"})
    )
    stage = tmp_path / "stage"
    env = {
        "KOKORO_MODELS_DIR": str(tmp_path / "models"),
        "KOKORO_WEIGHTS_URL": archive.resolve().as_uri(),
        "KOKORO_STAGE_DIR": str(stage),
        "KOKORO_STAGE_WEIGHTS": "1",
    }
    prepare_models(env)
    assert (stage / "kokoro" / "manifest.json").is_file()
    assert env["KOKORO_ONNX_DIR"] == str(stage / "kokoro")
    assert env["DREW_ONNX_DIR"] == str(stage / "drew")
    assert "do-not-log" not in env["KOKORO_ONNX_DIR"]
