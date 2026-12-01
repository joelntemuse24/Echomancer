"""Put Kokoro weights where the server reads them, without committing them.

Two supplies, both optional and both outside git:

* A directory that is already there — an image layer built with a BuildKit
  secret, or a volume mounted at ``KOKORO_MODELS_DIR``. Layout::

      kokoro/manifest.json  kokoro-v1_0.onnx  *.npy  vocab.json
      drew/manifest.json    drew.onnx         drew.npy

* ``KOKORO_WEIGHTS_URL``, an https or file URL of a ``.tar.gz`` with that
  same layout at its root. ``KOKORO_WEIGHTS_TOKEN`` is sent as a bearer and
  is never printed. The download runs only when ``kokoro/manifest.json`` is
  absent, so a restart with the files in place does not fetch again.

``KOKORO_STAGE_WEIGHTS=1`` (the Cloud Run default) copies those files onto
the instance disk before ORT opens them. A Cloud Storage FUSE mount is a
poor place to page a graph from; the copy happens once per cold start.
"""

from __future__ import annotations

import os
import shutil
import tarfile
import urllib.request
from pathlib import Path
from urllib.parse import urlparse

DEFAULT_MODELS_DIR = "/opt/kokoro/models"
STAGE_DIR = "/tmp/kokoro-models"
#: Drew + stock graphs are a few hundred MB each. A member past this is
#: refused so a bad archive cannot fill the disk.
MAX_MEMBER_BYTES = 2 * 1024 * 1024 * 1024
MAX_ARCHIVE_BYTES = 4 * 1024 * 1024 * 1024
ALLOWED_ROOTS = ("kokoro", "drew")


class WeightError(RuntimeError):
    pass


def log_host(url: str) -> str:
    """Hostname only. Userinfo, path, and query stay out of the log."""
    return urlparse(url).hostname or "weights"


def models_dir(env: dict | None = None) -> Path:
    source = env if env is not None else os.environ
    raw = str(source.get("KOKORO_MODELS_DIR", "")).strip()
    return Path(raw or DEFAULT_MODELS_DIR)


def _safe_member(member: tarfile.TarInfo) -> bool:
    name = member.name.replace("\\", "/")
    if name.startswith("/") or name.startswith("../") or "/../" in f"/{name}/":
        raise WeightError(f"refusing tar member {member.name}")
    parts = [part for part in Path(name).parts if part not in ("", ".")]
    if any(part == ".." for part in parts):
        raise WeightError(f"refusing tar member {member.name}")
    if not parts:
        return False
    if parts[0] not in ALLOWED_ROOTS:
        raise WeightError(f"refusing tar member outside kokoro/ and drew/: {member.name}")
    if member.issym() or member.islnk():
        raise WeightError(f"refusing tar link {member.name}")
    if member.isfile() and member.size > MAX_MEMBER_BYTES:
        raise WeightError(f"tar member too large: {member.name}")
    return member.isfile() or member.isdir()


def extract_archive(path: Path, dest: Path) -> None:
    dest.mkdir(parents=True, exist_ok=True)
    total = 0
    with tarfile.open(path, "r:*") as archive:
        for member in archive.getmembers():
            if not _safe_member(member):
                continue
            target = dest / member.name
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            total += max(0, member.size)
            if total > MAX_ARCHIVE_BYTES:
                raise WeightError("weights archive expands past 4 GiB")
            target.parent.mkdir(parents=True, exist_ok=True)
            extracted = archive.extractfile(member)
            if extracted is None:
                continue
            with extracted, open(target, "wb") as handle:
                shutil.copyfileobj(extracted, handle)


def download_weights(env: dict | None = None) -> Path | None:
    """Fetch the archive when the stock manifest is not already on disk."""
    source = env if env is not None else os.environ
    dest = models_dir(source)
    manifest = dest / "kokoro" / "manifest.json"
    if manifest.is_file():
        return None
    url = str(source.get("KOKORO_WEIGHTS_URL", "")).strip()
    if not url:
        return None
    if not (url.startswith("https://") or url.startswith("file:")):
        raise WeightError("KOKORO_WEIGHTS_URL must be https or file")
    token = str(source.get("KOKORO_WEIGHTS_TOKEN", "")).strip()
    print(f"[kokoro] downloading weights from {log_host(url)}", flush=True)
    dest.mkdir(parents=True, exist_ok=True)
    archive_path = dest / ".weights.tar.gz"
    request = urllib.request.Request(url)
    if token:
        request.add_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(request, timeout=120) as response, open(archive_path, "wb") as handle:
            shutil.copyfileobj(response, handle)
        extract_archive(archive_path, dest)
    except WeightError:
        raise
    except Exception as err:
        raise WeightError(f"weights download failed: {type(err).__name__}") from err
    finally:
        archive_path.unlink(missing_ok=True)
    if not manifest.is_file():
        raise WeightError("weights archive has no kokoro/manifest.json")
    return dest


def _inside(path: Path, root: Path) -> bool:
    try:
        path.resolve().relative_to(root.resolve())
    except ValueError:
        return False
    return True


def _copy_tree(src: Path, dest: Path) -> None:
    if (dest / "manifest.json").is_file():
        return
    if dest.exists():
        shutil.rmtree(dest)
    shutil.copytree(src, dest)


def stage_weights(env: dict | None = None) -> None:
    """Copy models onto local disk and point the engine at the copy.

    No-op when the source is missing (the engine then fails at startup with
    its own missing-export error) or when staging is off.
    """
    source = env if env is not None else os.environ
    if str(source.get("KOKORO_STAGE_WEIGHTS", "1")).strip() == "0":
        return
    root = models_dir(source)
    stock_src = Path(str(source.get("KOKORO_ONNX_DIR", "")).strip() or (root / "kokoro"))
    drew_src = Path(str(source.get("DREW_ONNX_DIR", "")).strip() or (root / "drew"))
    if not (stock_src / "manifest.json").is_file():
        return
    stage = Path(str(source.get("KOKORO_STAGE_DIR", "")).strip() or STAGE_DIR)
    if not _inside(stock_src, stage):
        _copy_tree(stock_src, stage / "kokoro")
        source["KOKORO_ONNX_DIR"] = str(stage / "kokoro")
    if (drew_src / "manifest.json").is_file() and not _inside(drew_src, stage):
        _copy_tree(drew_src, stage / "drew")
        source["DREW_ONNX_DIR"] = str(stage / "drew")


def prepare_models(env: dict | None = None) -> None:
    """Download if needed, then stage. Mutates ``env`` with the staged dirs."""
    source = env if env is not None else os.environ
    download_weights(source)
    stage_weights(source)
