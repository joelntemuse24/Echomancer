"""Arthur: a 70/30 Screwtape-stock Kokoro-82M blend and his own voice pack.

Unlike Walter (a voice pack on stock Kokoro) this is a **different model**,
the same shape as Drew. The container keeps Arthur's blend next to the
stock checkpoint and Drew's:

* stock `kokoro-v1_0.pth` for Walter (`am_sowell`) and Heart (`af_heart`)
* the Drew checkpoint for Drew
* `/kokoro/arthur/arthur_blend_70_30.pth` for Arthur

Each kmodel is ~330 MB fp32. Arthur speaks British English (`lang_code='b'`).

The files are private and are **not** in this repository. They come from a
Modal Volume, default `andrew-distill`, mounted at `/andrew-distill`:

    /kokoro/arthur/arthur_blend_70_30.pth   70% Screwtape / 30% stock
    /kokoro/arthur/arthur_voice.pt          voice pack

`/kokoro/arthur/arthur_kmodel.pth` stays on the volume and is not loaded.

The voice pack uses the Kokoro-82M v1.0 contract: shape `(510, 1, 256)`,
float32, indexed with `pack[phoneme_count - 1]`. Arthur keeps that
length-bucketed lookup. He does **not** pin a fixed style row the way Drew
does (`DREW_FIXED_STYLE_INDEX`). Speed is plain 1.0: the app's natural pace
is Kokoro 1.0, with no native-speed multiply. The layout, dtype, and
finiteness are checked, and a bad pack fails the container load rather than
producing audio that is not Arthur.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

ARTHUR_VOICE_ID = "arthur"
ARTHUR_SPEED = 1.0
ARTHUR_LANG_CODE = "b"
PACK_SHAPE = (510, 1, 256)

# Track 8: zero-retrain duration and F0/N shaping. The HTTP contract still
# reports `x-kokoro-speed` as the requested Kokoro pace (`ARTHUR_SPEED` /
# `arthur_speed`). The 1.06 multiply lives only inside the forward so a
# user speed such as 1.2 still scales proportionally.
# Bumped from "track8" when full stops gained their own duration boost.
# A container still reporting "track8" is the previous graph.
ARTHUR_TRACK8_PROSODY = "track8p"
#: Proof header. A take stored under `-t8p` must carry this value, so a
#: container still running the previous Track 8 graph cannot poison that key.
ARTHUR_TRACK8_HEADER = "x-kokoro-arthur-prosody"
ARTHUR_TRACK8_SPEED_SCALE = 1.06
# Kokoro-82M vocab, pinned hexgrad/Kokoro-82M config.json:
# `;` 1, `:` 2, `,` 3, `.` 4, `!` 5, `?` 6, `—` 9, `…` 10, space 16.
# Mid-sentence marks keep the original Track 8 boost. Full stops are
# separate so a sentence end can hold a little longer. `…` is in the
# vocab and is a sentence end in the phoneme splitter, but Track 8 never
# boosted it; this change leaves id 10 at the model's own duration.
ARTHUR_TRACK8_PUNCT_IDS = (1, 2, 3, 9)  # ; : , —
ARTHUR_TRACK8_PUNCT_BOOST = 1.40
ARTHUR_TRACK8_FULL_STOP_IDS = (4, 5, 6)  # . ! ?
# One pred_dur frame is 600 samples at 24 kHz = 25 ms. On stock Kokoro
# with the Track 8 speed scale, a sentence-final stop is about 7.3 frames
# before the boost. 1.40 rounds that to about 10 frames (250 ms). 1.80
# adds only about 75 ms after rounding. 2.00 rounds the same stop to
# about 14–15 frames and adds a median 100 ms.
ARTHUR_TRACK8_FULL_STOP_BOOST = 2.00
ARTHUR_TRACK8_ELLIPSIS_ID = 10  # …, not boosted
ARTHUR_TRACK8_SPACE_ID = 16
ARTHUR_TRACK8_PAD_ID = 0
ARTHUR_TRACK8_CONTENT_DUR_THRESHOLD = 6.0
ARTHUR_TRACK8_CONTENT_DAMP = 0.90
ARTHUR_TRACK8_VOICED_F0 = 50.0
ARTHUR_TRACK8_F0_TARGET_STD = 47.0
ARTHUR_TRACK8_F0_SCALE_MIN = 1.18
ARTHUR_TRACK8_F0_SCALE_MAX = 1.52
ARTHUR_TRACK8_F0_ASYM_DOWN = 1.08
ARTHUR_TRACK8_F0_ASYM_UP = 0.94
ARTHUR_TRACK8_F0_MIN = 65.0
ARTHUR_TRACK8_F0_MAX = 400.0
ARTHUR_TRACK8_N_EXPAND = 1.35
ARTHUR_TRACK8_N_MIN = -2.0
ARTHUR_TRACK8_N_MAX = 10.0
ARTHUR_TRACK8_VAR_EPS = 1e-6

DEFAULT_VOLUME_MOUNT = "/andrew-distill"
ARTHUR_VOLUME_MOUNT = DEFAULT_VOLUME_MOUNT
ARTHUR_KMODEL_PATH = "/kokoro/arthur/arthur_blend_70_30.pth"
ARTHUR_BLEND_PATH = ARTHUR_KMODEL_PATH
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


def pinned_config_path() -> str:
    """Pinned Kokoro `config.json`. Does not ask the Hub for `main`."""
    from huggingface_hub import hf_hub_download

    from pack import PINNED_REPO, PINNED_REVISION

    return hf_hub_download(
        repo_id=PINNED_REPO,
        filename="config.json",
        revision=PINNED_REVISION,
    )


def load_kmodel(path: Path):
    """Load the blend with the pinned config, in eval mode, on CPU."""
    if not path.is_file():
        raise ArthurPackError(f"Arthur kmodel missing: {path}")
    from kokoro import KModel

    from pack import PINNED_REPO

    try:
        model = KModel(
            repo_id=PINNED_REPO,
            config=pinned_config_path(),
            model=str(path),
        )
    except Exception as err:
        raise ArthurPackError(f"Arthur kmodel refused: {err}") from err
    return model.eval()


def arthur_phoneme_input_ids(model, phonemes: str):
    """`[1, T]` token ids with Kokoro's leading and trailing pad, matching `KModel.forward`."""
    import torch

    vocab = model.vocab
    ids = [idx for idx in (vocab.get(p) for p in phonemes) if idx is not None]
    device = getattr(model, "device", None)
    tensor = torch.tensor([[ARTHUR_TRACK8_PAD_ID, *ids, ARTHUR_TRACK8_PAD_ID]], dtype=torch.long)
    if device is not None:
        tensor = tensor.to(device)
    return tensor


def arthur_style_row(pack, phonemes: str):
    """Length-bucketed `pack[len(phonemes) - 1]`, shaped `[1, 256]`."""
    ref_s = pack[len(phonemes) - 1]
    if getattr(ref_s, "dim", lambda: 1)() == 1:
        ref_s = ref_s.unsqueeze(0)
    elif getattr(ref_s, "dim", lambda: 2)() == 3:
        ref_s = ref_s.reshape(1, -1)
    return ref_s


def arthur_track8_forward(kmodel, input_ids, ref_s, speed):
    """Kokoro `forward_with_tokens` with Track 8 duration and F0/N shaping.

    Static-graph tensor ops only: `torch.where` and masked reductions, so the
    same function traces for ONNX opset 17 and runs on the L4 PyTorch graph.
    Returns `(audio, pred_dur)` like `KModel.forward_with_tokens`.
    """
    import torch

    speed_t = torch.as_tensor(speed, dtype=torch.float32, device=input_ids.device).reshape(-1)
    effective_speed = speed_t * ARTHUR_TRACK8_SPEED_SCALE

    input_lengths = torch.full(
        (input_ids.shape[0],),
        input_ids.shape[-1],
        device=input_ids.device,
        dtype=torch.long,
    )
    text_mask = (
        torch.arange(input_lengths.max(), device=input_ids.device)
        .unsqueeze(0)
        .expand(input_lengths.shape[0], -1)
        .type_as(input_lengths)
    )
    text_mask = torch.gt(text_mask + 1, input_lengths.unsqueeze(1)).to(kmodel.device)
    bert_dur = kmodel.bert(input_ids, attention_mask=(~text_mask).int())
    d_en = kmodel.bert_encoder(bert_dur).transpose(-1, -2)
    style = ref_s[:, 128:]
    encoded = kmodel.predictor.text_encoder(d_en, style, input_lengths, text_mask)
    hidden, _ = kmodel.predictor.lstm(encoded)
    duration = kmodel.predictor.duration_proj(hidden)
    duration = torch.sigmoid(duration).sum(axis=-1) / effective_speed

    is_mid = input_ids == ARTHUR_TRACK8_PUNCT_IDS[0]
    is_mid = is_mid | (input_ids == ARTHUR_TRACK8_PUNCT_IDS[1])
    is_mid = is_mid | (input_ids == ARTHUR_TRACK8_PUNCT_IDS[2])
    is_mid = is_mid | (input_ids == ARTHUR_TRACK8_PUNCT_IDS[3])
    is_stop = input_ids == ARTHUR_TRACK8_FULL_STOP_IDS[0]
    is_stop = is_stop | (input_ids == ARTHUR_TRACK8_FULL_STOP_IDS[1])
    is_stop = is_stop | (input_ids == ARTHUR_TRACK8_FULL_STOP_IDS[2])
    duration = torch.where(is_mid, duration * ARTHUR_TRACK8_PUNCT_BOOST, duration)
    duration = torch.where(is_stop, duration * ARTHUR_TRACK8_FULL_STOP_BOOST, duration)
    is_punct = is_mid | is_stop

    space_id = ARTHUR_TRACK8_SPACE_ID
    vocab = getattr(kmodel, "vocab", None)
    if isinstance(vocab, dict):
        space_id = int(vocab.get(" ", ARTHUR_TRACK8_SPACE_ID))
    is_content = (~is_punct) & (input_ids != ARTHUR_TRACK8_PAD_ID) & (input_ids != space_id)
    duration = torch.where(
        is_content & (duration > ARTHUR_TRACK8_CONTENT_DUR_THRESHOLD),
        ARTHUR_TRACK8_CONTENT_DUR_THRESHOLD
        + (duration - ARTHUR_TRACK8_CONTENT_DUR_THRESHOLD) * ARTHUR_TRACK8_CONTENT_DAMP,
        duration,
    )

    pred_dur = torch.round(duration).clamp(min=1).long().squeeze(0)
    indices = torch.repeat_interleave(
        torch.arange(input_ids.shape[1], device=kmodel.device), pred_dur
    )
    pred_aln_trg = torch.zeros(
        (input_ids.shape[1], indices.shape[0]), device=kmodel.device
    )
    pred_aln_trg[indices, torch.arange(indices.shape[0], device=kmodel.device)] = 1
    pred_aln_trg = pred_aln_trg.unsqueeze(0).to(kmodel.device)
    aligned = encoded.transpose(-1, -2) @ pred_aln_trg
    f0_pred, n_pred = kmodel.predictor.F0Ntrain(aligned, style)
    f0_raw = f0_pred

    voiced = (f0_pred > ARTHUR_TRACK8_VOICED_F0).to(f0_pred.dtype)
    voiced_count = voiced.sum(dim=-1, keepdim=True).clamp(min=1.0)
    f0_mean = (f0_pred * voiced).sum(dim=-1, keepdim=True) / voiced_count
    f0_var = (((f0_pred - f0_mean) ** 2) * voiced).sum(dim=-1, keepdim=True) / voiced_count
    f0_std = torch.sqrt(f0_var + ARTHUR_TRACK8_VAR_EPS)
    scale = torch.clamp(
        ARTHUR_TRACK8_F0_TARGET_STD / (f0_std + ARTHUR_TRACK8_VAR_EPS),
        min=ARTHUR_TRACK8_F0_SCALE_MIN,
        max=ARTHUR_TRACK8_F0_SCALE_MAX,
    )
    diff = f0_pred - f0_mean
    asym_scale = torch.where(
        diff < 0.0,
        scale * ARTHUR_TRACK8_F0_ASYM_DOWN,
        scale * ARTHUR_TRACK8_F0_ASYM_UP,
    )
    f0_scaled = torch.clamp(
        f0_mean + diff * asym_scale,
        min=ARTHUR_TRACK8_F0_MIN,
        max=ARTHUR_TRACK8_F0_MAX,
    )
    f0_pred = torch.where(f0_pred > ARTHUR_TRACK8_VOICED_F0, f0_scaled, f0_pred)

    n_mean = (n_pred * voiced).sum(dim=-1, keepdim=True) / voiced_count
    n_scaled = torch.clamp(
        n_mean + ARTHUR_TRACK8_N_EXPAND * (n_pred - n_mean),
        min=ARTHUR_TRACK8_N_MIN,
        max=ARTHUR_TRACK8_N_MAX,
    )
    n_pred = torch.where(f0_raw > ARTHUR_TRACK8_VOICED_F0, n_scaled, n_pred)

    t_en = kmodel.text_encoder(input_ids, input_lengths, text_mask)
    asr = t_en @ pred_aln_trg
    audio = kmodel.decoder(asr, f0_pred, n_pred, ref_s[:, :128]).squeeze()
    return audio, pred_dur
