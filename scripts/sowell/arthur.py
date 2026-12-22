"""Arthur: a fine-tuned Kokoro-82M with its own kmodel weights and voice pack.

Unlike Walter (a voice pack on stock Kokoro) this is a **different model**,
the same shape as Drew. The container keeps Arthur's kmodel next to the
stock checkpoint and Drew's:

* stock `kokoro-v1_0.pth` for Walter (`am_sowell`), George (`bm_george`),
  and Heart (`af_heart`)
* the Drew checkpoint for Drew
* the Arthur checkpoint for Arthur

Each kmodel is ~330 MB fp32. Arthur speaks British English (`lang_code='b'`).

The files are private and are **not** in this repository. They come from a
Modal Volume, default `andrew-distill`, mounted at `/andrew-distill`:

    /kokoro/arthur/arthur_kmodel.pth   Screwtape frozen-vocoder Ep 6
    /kokoro/arthur/arthur_voice.pt     voice pack

The voice pack uses the Kokoro-82M v1.0 contract: shape `(510, 1, 256)`,
float32, indexed with `pack[phoneme_count - 1]`. Arthur keeps that
length-bucketed lookup. He does **not** pin a fixed style row the way Drew
does (`DREW_FIXED_STYLE_INDEX`). Speed is plain 1.0: the app's natural pace
is Kokoro 1.0, with no native-speed multiply. Nothing is pinned by hash
because the checkpoint is private and can be re-exported; the layout, dtype,
and finiteness are checked instead, and a bad file fails the container load
rather than producing audio that is not Arthur.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

ARTHUR_VOICE_ID = "arthur"
ARTHUR_SPEED = 1.0
ARTHUR_LANG_CODE = "b"
PACK_SHAPE = (510, 1, 256)

DEFAULT_VOLUME_MOUNT = "/andrew-distill"
ARTHUR_VOLUME_MOUNT = DEFAULT_VOLUME_MOUNT
ARTHUR_KMODEL_PATH = "/kokoro/arthur/arthur_kmodel.pth"
ARTHUR_VOICE_PACK_PATH = "/kokoro/arthur/arthur_voice.pt"


class ArthurPackError(Exception):
    pass


def arthur_kmodel_path(env: dict[str, str] | None = None) -> Path:
    env = os.environ if env is None else env
    mount = env.get("ARTHUR_VOLUME_MOUNT", env.get("DREW_VOLUME_MOUNT", DEFAULT_VOLUME_MOUNT)).rstrip(
        "/"
    )
    relative = env.get("ARTHUR_KMODEL_RELATIVE_PATH", ARTHUR_KMODEL_PATH)
    return Path(mount + "/" + relative.lstrip("/"))


def arthur_voice_pack_path(env: dict[str, str] | None = None) -> Path:
    env = os.environ if env is None else env
    mount = env.get("ARTHUR_VOLUME_MOUNT", env.get("DREW_VOLUME_MOUNT", DEFAULT_VOLUME_MOUNT)).rstrip(
        "/"
    )
    relative = env.get("ARTHUR_VOICE_RELATIVE_PATH", ARTHUR_VOICE_PACK_PATH)
    return Path(mount + "/" + relative.lstrip("/"))


def arthur_assets_present(env: dict[str, str] | None = None) -> bool:
    """Both files exist. A partial volume is not Arthur's app to guess about."""
    return arthur_kmodel_path(env).is_file() and arthur_voice_pack_path(env).is_file()


def arthur_speed(requested: object) -> float:
    """App speed → Kokoro speed. Arthur stays at the requested pace, default 1.0."""
    try:
        base = float(requested)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        base = ARTHUR_SPEED
    if base <= 0 or base != base:  # zero, negative, NaN
        base = ARTHUR_SPEED
    return round(min(2.0, max(0.5, base)), 4)


@dataclass(frozen=True)
class ArthurAssets:
    kmodel: Path
    voice: Path


def check_arthur_assets(env: dict[str, str] | None = None) -> ArthurAssets:
    kmodel = arthur_kmodel_path(env)
    voice = arthur_voice_pack_path(env)
    missing = [str(path) for path in (kmodel, voice) if not path.is_file()]
    if missing:
        raise ArthurPackError("Arthur weights missing: " + ", ".join(missing))
    return ArthurAssets(kmodel=kmodel, voice=voice)


def load_voice_pack(path: Path):
    """The `(510, 1, 256)` float32 tensor. Refuses anything else."""
    import torch

    try:
        pack = torch.load(path, map_location="cpu", weights_only=True)
    except TypeError as err:  # torch too old for weights_only
        raise ArthurPackError("this torch cannot load with weights_only=True") from err
    except Exception as err:
        raise ArthurPackError(f"Arthur voice pack refused: {err}") from err
    if not isinstance(pack, torch.Tensor):
        raise ArthurPackError(f"Arthur voice pack is {type(pack).__name__}, not a tensor")
    if tuple(pack.shape) != PACK_SHAPE:
        raise ArthurPackError(
            f"Arthur voice pack is {tuple(pack.shape)}, want {PACK_SHAPE}"
        )
    if pack.dtype != torch.float32:
        raise ArthurPackError(f"Arthur voice pack dtype is {pack.dtype}, want float32")
    if not bool(torch.isfinite(pack).all()):
        raise ArthurPackError("Arthur voice pack has a non-finite value")
    return pack


def load_kmodel(path: Path):
    """`KModel(model=path)`, in eval mode, on CPU. Raises ArthurPackError."""
    if not path.is_file():
        raise ArthurPackError(f"Arthur kmodel missing: {path}")
    from kokoro import KModel

    try:
        model = KModel(model=str(path))
    except Exception as err:
        raise ArthurPackError(f"Arthur kmodel refused: {err}") from err
    return model.eval()
