"""Offline checks for the OmniVoice hub-kernel bake. No GPU and no Hub."""

from __future__ import annotations

from pathlib import Path

from omnivoice_kernels import (
    OMNIVOICE_KERNEL_REPOS,
    bake_hub_kernels,
    collect_hub_kernel_specs,
    kernel_revision,
)


class _Repo:
    def __init__(self, repo_id: str, version: int | None = None, revision: str | None = None):
        self.repo_id = repo_id
        self.version = version
        self.revision = revision


class _PrivateRepo:
    """kernels.LayerRepository stores repo, version, and revision on private attrs."""

    def __init__(self, repo_id: str, version: int | None = None, revision: str | None = None):
        self._repo_id = repo_id
        self._version = version
        self._revision = revision


class _Device:
    def __init__(self, kind: str):
        self.type = kind

    def __hash__(self) -> int:
        return hash(self.type)

    def __eq__(self, other: object) -> bool:
        return isinstance(other, _Device) and other.type == self.type


def test_kernel_revision_maps_major_versions_to_hub_branches():
    assert kernel_revision(2) == "v2"
    assert kernel_revision(None) == "v1"
    assert kernel_revision(revision="4") == "v4"
    assert kernel_revision(revision="v2") == "v2"


def test_collect_reads_cuda_versions_and_skips_other_devices():
    mapping = {
        "SiLU": {
            "cuda": {"inference": _PrivateRepo("kernels-community/activation", version=2)},
            "rocm": {"inference": _PrivateRepo("kernels-community/activation", version=2)},
        },
        "RMSNorm": {"cuda": _PrivateRepo("kernels-community/liger-kernels", version=4)},
        "rotary_pos_emb": {
            "cuda": _PrivateRepo("kernels-community/rotary", version=2),
            "rocm": _PrivateRepo("kernels-community/aiter-rope", version=3),
        },
        "Qwen3_5GatedDeltaNet": {
            _Device("cuda"): _Repo("Atlas-Inference/gdn", revision="abc123"),
        },
    }
    hub = {
        "finegrained-fp8": {"repo_id": "kernels-community/finegrained-fp8", "version": 4},
        "nvfp4": {"repo_id": "kernels-community/nvfp4-gemm", "version": 1},
    }
    specs = collect_hub_kernel_specs(mapping, hub)
    assert ("kernels-community/activation", "v2") in specs
    assert ("kernels-community/liger-kernels", "v4") in specs
    assert ("kernels-community/rotary", "v2") in specs
    assert ("kernels-community/finegrained-fp8", "v4") in specs
    assert ("kernels-community/nvfp4-gemm", "v1") in specs
    assert ("kernels-community/activation", "v1") not in specs
    assert ("kernels-community/aiter-rope", "v3") not in specs
    assert all(repo != "Atlas-Inference/gdn" for repo, _rev in specs)
    for repo in OMNIVOICE_KERNEL_REPOS:
        assert any(item[0] == repo for item in specs)


def test_bake_downloads_the_collected_revisions(monkeypatch):
    downloaded: list[tuple[str, str]] = []

    def fake_download(repo_id, repo_type=None, revision=None, allow_patterns=None):
        assert repo_type == "kernel"
        assert allow_patterns == ["build/*"]
        downloaded.append((repo_id, revision))

    monkeypatch.setattr(
        "omnivoice_kernels.installed_hub_kernel_specs",
        lambda: [
            ("kernels-community/activation", "v2"),
            ("kernels-community/liger-kernels", "v4"),
            ("kernels-community/rotary", "v2"),
        ],
    )
    baked = bake_hub_kernels(download=fake_download)
    assert baked == downloaded
    assert ("kernels-community/activation", "v2") in downloaded


def test_image_bake_reads_the_installed_mapping_instead_of_a_pinned_activation_v1():
    worker = Path(__file__).with_name("omnivoice_worker.py").read_text(encoding="utf-8")
    baker = Path(__file__).with_name("omnivoice_kernels.py").read_text(encoding="utf-8")
    # Modal image RUN cwd is / and /root is not on PYTHONPATH. The copied
    # module lives at /root/omnivoice_kernels.py.
    assert "python /root/omnivoice_kernels.py" in worker
    assert "from omnivoice_kernels import" not in worker
    assert "kernels-community/activation','v1'" not in worker
    assert "get_kernel_mapping_transformers" in baker
    assert "_HUB_KERNEL_MAPPING" in baker
    assert 'if __name__ == "__main__":' in baker
    for repo in OMNIVOICE_KERNEL_REPOS:
        assert repo in baker
