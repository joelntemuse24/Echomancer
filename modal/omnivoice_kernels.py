"""Bake the Hugging Face hub kernels OmniVoice loads with HF_HUB_OFFLINE=1.

CUDA ``from_pretrained`` kernelizes Qwen3 (and the Higgs HuBERT encoder).
Transformers picks the hub revision from the installed package mapping, so a
rebuild that pulls a newer ``transformers`` can request a different major
version than the previous image baked. This module reads that mapping during
the online image build and downloads only the three OmniVoice repos, at the
revisions the mapping names.
"""

from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping
from pathlib import Path
from typing import Any

# Qwen3 RMSNorm, SiLU, and RoPE. The Higgs semantic encoder uses GELU, which
# is the same activation repo. A bake that misses one of these crash-loops
# ``@modal.enter`` once ``HF_HUB_OFFLINE=1`` is on.
OMNIVOICE_KERNEL_REPOS = (
    "kernels-community/rotary",
    "kernels-community/liger-kernels",
    "kernels-community/activation",
)

# kernels 0.19.3 has no ``build_variant()``. Offline ``get_kernel`` lists the
# variant directories already in the snapshot and picks the one that matches
# the runtime. The Modal image builder is not the L4/A10G container, so an
# exact builder variant would miss the GPU load. ``x86_64-linux`` keeps the
# CUDA builds for this fleet and drops aarch64, darwin, and the other arches.
# liger-kernels publishes ``torch-cuda`` instead of an ``x86_64-linux`` folder.
# Top-level README files are unused: version lookup reads the cache ref that
# ``snapshot_download`` writes for ``revision="vN"``, and kernel metadata lives
# in ``build/<variant>/metadata.json``.
KERNEL_ALLOW_PATTERNS = (
    "build/*x86_64-linux/*",
    "build/torch-cuda/*",
)

_DEVICE_NAMES = frozenset({"cuda", "rocm", "xpu", "cpu", "mps", "npu", "hpu"})
_OMNIVOICE_KERNEL_REPO_SET = frozenset(OMNIVOICE_KERNEL_REPOS)

DownloadFn = Callable[..., Any]


def kernel_revision(version: Any = None, revision: Any = None) -> str:
    """Hub branch for a kernels major version. ``2`` is ``v2``."""
    if revision is not None and str(revision).strip():
        text = str(revision).strip()
        if text.isdigit():
            return f"v{int(text)}"
        return text
    if version is None or version == "":
        return "v1"
    return f"v{int(version)}"


def _device_name(key: Any) -> str | None:
    if isinstance(key, str):
        return key if key in _DEVICE_NAMES else None
    kind = getattr(key, "type", None)
    return kind if isinstance(kind, str) and kind in _DEVICE_NAMES else None


def _repo_fields(node: Any) -> tuple[Any, Any, Any]:
    """LayerRepository keeps these on ``_repo_id`` / ``_version`` / ``_revision``."""
    repo_id = getattr(node, "repo_id", None)
    if repo_id is None:
        repo_id = getattr(node, "_repo_id", None)
    version = getattr(node, "version", None)
    if version is None:
        version = getattr(node, "_version", None)
    revision = getattr(node, "revision", None)
    if revision is None:
        revision = getattr(node, "_revision", None)
    return repo_id, version, revision


def _is_device_map(node: Mapping[Any, Any]) -> bool:
    if not node:
        return False
    return all(_device_name(key) is not None for key in node)


def collect_hub_kernel_specs(
    mapping: Any,
    hub_mapping: Mapping[str, Mapping[str, Any]] | None = None,
    devices: Iterable[str] = ("cuda",),
) -> list[tuple[str, str]]:
    """Return ``(repo_id, revision)`` pairs for the OmniVoice CUDA kernels."""
    wanted = frozenset(devices)
    found: dict[tuple[str, str], None] = {}

    def add(repo_id: Any, version: Any = None, revision: Any = None) -> None:
        if not isinstance(repo_id, str) or repo_id not in _OMNIVOICE_KERNEL_REPO_SET:
            return
        found[(repo_id, kernel_revision(version, revision))] = None

    def walk(node: Any) -> None:
        if node is None:
            return
        if isinstance(node, Mapping):
            if _is_device_map(node):
                for key, value in node.items():
                    if _device_name(key) in wanted:
                        walk(value)
                return
            for value in node.values():
                walk(value)
            return
        if isinstance(node, (list, tuple)):
            for value in node:
                walk(value)
            return
        repo_id, version, revision = _repo_fields(node)
        if repo_id is not None:
            add(repo_id, version, revision)

    walk(mapping)
    if hub_mapping:
        for entry in hub_mapping.values():
            if isinstance(entry, Mapping):
                add(entry.get("repo_id"), entry.get("version"), entry.get("revision"))
    return sorted(found)


def require_omnivoice_kernel_specs(specs: list[tuple[str, str]]) -> list[tuple[str, str]]:
    """Keep the collected OmniVoice specs, or raise if a required repo is absent."""
    present = {repo for repo, _revision in specs}
    missing = [repo for repo in OMNIVOICE_KERNEL_REPOS if repo not in present]
    if missing:
        raise RuntimeError(
            "transformers hub-kernel mapping is missing OmniVoice repos: " + ", ".join(missing)
        )
    return specs


def installed_hub_kernel_specs() -> list[tuple[str, str]]:
    """Read the OmniVoice kernel revisions the installed transformers will request."""
    from transformers.integrations import hub_kernels

    mapping_fn = getattr(hub_kernels, "get_kernel_mapping_transformers", None)
    mapping = mapping_fn() if callable(mapping_fn) else {}
    hub_mapping = getattr(hub_kernels, "_HUB_KERNEL_MAPPING", None)
    return require_omnivoice_kernel_specs(collect_hub_kernel_specs(mapping, hub_mapping))


def _snapshot_has_kernel_build(snapshot: Any) -> bool:
    if not snapshot:
        return True
    build = Path(str(snapshot)) / "build"
    if not build.is_dir():
        return False
    return any(child.is_dir() for child in build.iterdir())


def bake_hub_kernels(download: DownloadFn | None = None) -> list[tuple[str, str]]:
    """Download the OmniVoice hub kernels into ``HF_HOME``."""
    if download is None:
        from huggingface_hub import snapshot_download

        download = snapshot_download
    specs = installed_hub_kernel_specs()
    for repo_id, revision in specs:
        snapshot = download(
            repo_id,
            repo_type="kernel",
            revision=revision,
            allow_patterns=list(KERNEL_ALLOW_PATTERNS),
        )
        if not _snapshot_has_kernel_build(snapshot):
            raise RuntimeError(
                f"{repo_id}@{revision} snapshot has no x86_64-linux or torch-cuda build"
            )
    return specs


if __name__ == "__main__":
    baked = bake_hub_kernels()
    for repo_id, revision in baked:
        print(f"{repo_id}@{revision}")
