"""Export Kokoro kmodels and voice packs for the ONNX runtime. Needs torch.

Two callers:

* the image build (`workers/sowell/Dockerfile`) exports the stock
  `kokoro-v1_0.pth` and writes Walter's and Heart's packs;
* `modal run modal/sowell_worker.py::export_drew_onnx` exports Drew's private
  checkpoint from the `andrew-distill` volume into that same volume. Drew's
  weights never enter the image.

The graph is Kokoro 0.9.4's ``KModelForONNX`` (``forward_with_tokens``): one
graph from token ids, a 256-d style row and a speed scalar to the waveform.
``disable_complex=True`` swaps the complex STFT for Kokoro's real-valued
``CustomSTFT`` so the export has no complex tensors. This is the export the
A/B samples were made with (Nov 2026). Drew additionally exports a two-stage
split of the same forward (``drew_pre.onnx`` / ``drew_dec.onnx``) so the
ONNX runtime can apply Prosody G to F0 between the predictor and the decoder
in pure numpy, with no torch import. Arthur's export uses
``ArthurTrack8ForONNX`` on the stock Kokoro graph, which calls
``arthur_track8_forward`` so the ONNX rollback matches the L4 PyTorch Track 8
path. Production Arthur Fujisaki stays on the L4 torch path.

Packs are written as ``.npy`` in their *pinned* form (``style.pin_style``), so
the ONNX process indexes them exactly as ``KPipeline.infer`` indexes the torch
pack, and never needs ``torch.load``.

Every output gets a SHA-256 in ``manifest.json`` next to it; the runtime
refuses a file whose hash does not match.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

OPSET = 17
EXPORT_FORMAT = 1
STOCK_MODEL_FILE = "kokoro-v1_0.onnx"
DREW_MODEL_FILE = "drew.onnx"
DREW_PRE_MODEL_FILE = "drew_pre.onnx"
DREW_DEC_MODEL_FILE = "drew_dec.onnx"
ARTHUR_MODEL_FILE = "arthur.onnx"


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def export_kmodel(model_path: str | None, out: Path, style_row, wrapper_cls=None) -> None:
    """`model_path=None` is the pinned stock checkpoint."""
    import torch
    from kokoro import KModel
    from kokoro.model import KModelForONNX

    from pack import PINNED_REPO, PINNED_REVISION, PINNED_WEIGHTS

    if model_path is None:
        from huggingface_hub import hf_hub_download

        config = hf_hub_download(repo_id=PINNED_REPO, filename="config.json", revision=PINNED_REVISION)
        model_path = hf_hub_download(repo_id=PINNED_REPO, filename=PINNED_WEIGHTS, revision=PINNED_REVISION)
        kmodel = KModel(repo_id=PINNED_REPO, config=config, model=model_path, disable_complex=True)
    else:
        from huggingface_hub import hf_hub_download

        config = hf_hub_download(
            repo_id=PINNED_REPO, filename="config.json", revision=PINNED_REVISION
        )
        kmodel = KModel(
            repo_id=PINNED_REPO,
            config=config,
            model=model_path,
            disable_complex=True,
        )
    kmodel = kmodel.eval()
    torch.manual_seed(0)
    ids = torch.randint(1, 100, (1, 60), dtype=torch.long)
    ids[0, 0] = 0
    ids[0, -1] = 0
    style = torch.as_tensor(style_row, dtype=torch.float32).reshape(1, -1)
    kw = dict(
        input_names=["input_ids", "style", "speed"],
        output_names=["waveform", "duration"],
        dynamic_axes={"input_ids": {1: "n"}, "waveform": {0: "t"}, "duration": {0: "n"}},
        opset_version=OPSET,
    )
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_suffix(".tmp")
    wrapper = (wrapper_cls or KModelForONNX)(kmodel).eval()
    with torch.no_grad():
        try:
            torch.onnx.export(wrapper, (ids, style, torch.tensor([1.0])), str(tmp), dynamo=False, **kw)
        except TypeError:  # torch without the `dynamo` argument
            torch.onnx.export(wrapper, (ids, style, torch.tensor([1.0])), str(tmp), **kw)
    os.replace(tmp, out)


def write_pack(pack, index, out: Path) -> None:
    import numpy as np

    from style import pin_style

    pinned = pin_style(pack, index).detach().to("cpu").float().numpy().astype(np.float32)
    out.parent.mkdir(parents=True, exist_ok=True)
    np.save(out, pinned)


def write_manifest(out_dir: Path, files: list[str], extra: dict) -> Path:
    import torch

    manifest = {
        "format": EXPORT_FORMAT,
        "opset": OPSET,
        "torch": str(torch.__version__),
        "files": {name: sha256(out_dir / name) for name in files},
        **extra,
    }
    path = out_dir / "manifest.json"
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(manifest, indent=1, sort_keys=True))
    os.replace(tmp, path)
    return path


def export_stock(out_dir: Path, pack_path: Path, manifest_file: Path) -> Path:
    """Stock model + Walter (private pack) and Heart. Vocab too."""
    from engine import SowellEngine
    from pack import HEART_VOICE_ID, SOWELL_VOICE_ID
    from style import fixed_style_index

    engine = SowellEngine()
    engine.load(pack_path, manifest_file)
    raw = {
        SOWELL_VOICE_ID: engine._packs[SOWELL_VOICE_ID],
        HEART_VOICE_ID: engine._packs[HEART_VOICE_ID],
    }
    files = [STOCK_MODEL_FILE]
    # The engine already pinned them; pin_style(None) and a re-pin are no-ops.
    for voice, pack in raw.items():
        write_pack(pack, None, out_dir / f"{voice}.npy")
        files.append(f"{voice}.npy")
    vocab = engine._pipelines["a"].model.vocab
    (out_dir / "vocab.json").write_text(json.dumps(vocab, ensure_ascii=False, sort_keys=True))
    files.append("vocab.json")
    export_kmodel(None, out_dir / STOCK_MODEL_FILE, raw[SOWELL_VOICE_ID][0])
    return write_manifest(out_dir, files, {"kind": "stock", "styleIndex": {v: fixed_style_index(v) for v in raw}})


def _load_stock_pack(voice: str):
    """A stock voice tensor from a local file or the pinned Kokoro revision.

    No `engine.SowellEngine` here: that path builds the full torch pipeline,
    which is pointless when only the tensor and the vocab are needed. Walter's
    private pack is the one voice that must come from a file.
    """
    from pack import (
        HEART_VOICE_FILE,
        HEART_VOICE_ID,
        PINNED_REPO,
        PINNED_REVISION,
        SOWELL_VOICE_ID,
        PackError,
        check_heart_voice,
    )

    if voice == SOWELL_VOICE_ID:
        raise NotImplementedError(
            "Walter's pack is private; pass --pack with the am_sowell_avg.pt file"
        )
    if voice != HEART_VOICE_ID:
        raise PackError(f"voice {voice!r} is not a stock pack")
    baked = Path(
        os.environ.get(
            "HEART_VOICE",
            "/opt/sowell/voices/" + HEART_VOICE_FILE.split("/")[-1],
        )
    )
    path = baked
    if not path.is_file():
        from huggingface_hub import hf_hub_download

        path = Path(
            hf_hub_download(
                repo_id=PINNED_REPO, filename=HEART_VOICE_FILE, revision=PINNED_REVISION
            )
        )
    return check_heart_voice(path)


def export_local(out_dir: Path, pack_path: Path | None = None, manifest_file: Path | None = None) -> Path:
    """Stock graph + whichever voices have a tensor. No torch pipeline.

    This is the export `scripts/kokoro/setup-models.sh` runs for a server on
    this host. `kokoro-v1_0.onnx` and `vocab.json` always come from the pinned
    revision; Heart comes from the pinned voice file; Walter is
    exported only when `pack_path` names his private pack, because that file
    is not in the repository. A voice with no `.npy` is absent from the
    manifest, and the server refuses it instead of speaking something else.
    """
    from pack import (
        HEART_VOICE_ID,
        PINNED_REPO,
        PINNED_REVISION,
        SOWELL_VOICE_ID,
    )
    from style import fixed_style_index

    out_dir.mkdir(parents=True, exist_ok=True)
    packs: dict = {}
    if pack_path is not None:
        from pack import check_pack, load_manifest

        packs[SOWELL_VOICE_ID] = check_pack(pack_path, load_manifest(manifest_file))
    for voice in (HEART_VOICE_ID,):
        packs[voice] = _load_stock_pack(voice)

    files = [STOCK_MODEL_FILE]
    for voice, pack in packs.items():
        write_pack(pack, None, out_dir / f"{voice}.npy")
        files.append(f"{voice}.npy")

    from huggingface_hub import hf_hub_download

    config = hf_hub_download(repo_id=PINNED_REPO, filename="config.json", revision=PINNED_REVISION)
    vocab = json.loads(Path(config).read_text())["vocab"]
    (out_dir / "vocab.json").write_text(json.dumps(vocab, ensure_ascii=False, sort_keys=True))
    files.append("vocab.json")

    # One row of any pack is enough to trace the graph; Kokoro indexes by
    # phoneme count, and every stock pack is 510 rows of the same width.
    reference = packs.get(SOWELL_VOICE_ID) or packs[HEART_VOICE_ID]
    export_kmodel(None, out_dir / STOCK_MODEL_FILE, reference[0])
    return write_manifest(
        out_dir,
        files,
        {
            "kind": "stock-local",
            "styleIndex": {v: fixed_style_index(v) for v in packs},
            "voices": sorted(packs),
        },
    )


def _arthur_track8_wrapper():
    """ONNX module whose forward is `arthur_track8_forward`. Built at export."""
    import torch

    from arthur import arthur_track8_forward

    class ArthurTrack8ForONNX(torch.nn.Module):
        def __init__(self, kmodel):
            super().__init__()
            self.kmodel = kmodel

        def forward(self, input_ids, ref_s, speed):
            waveform, duration = arthur_track8_forward(
                self.kmodel, input_ids, ref_s, speed
            )
            return waveform, duration

    return ArthurTrack8ForONNX


def export_arthur(out_dir: Path) -> Path:
    """Stock Kokoro graph and Arthur's denoised pack.

    The pack is written length-bucketed (`pin_style` with index None), so
    ONNX indexes `pack[phoneme_count - 1]` the same way the torch engine does.
    Track 8 is not blend-specific: the graph is `arthur_track8_forward` on
    stock `kokoro-v1_0`, so the Fujisaki-off ONNX rollback keeps the same
    duration reshape. Production Fujisaki does not use this graph.
    """
    from arthur import (
        ARTHUR_TRACK8_PROSODY,
        ARTHUR_WEIGHTS_ID,
        check_arthur_assets,
        load_voice_pack,
    )
    from pack import PINNED_WEIGHTS

    assets = check_arthur_assets()
    pack = load_voice_pack(assets.voice)
    write_pack(pack, None, out_dir / "arthur.npy")
    export_kmodel(
        None,
        out_dir / ARTHUR_MODEL_FILE,
        pack[0],
        wrapper_cls=_arthur_track8_wrapper(),
    )
    return write_manifest(
        out_dir,
        [ARTHUR_MODEL_FILE, "arthur.npy"],
        {
            "kind": "arthur",
            "kmodel": PINNED_WEIGHTS,
            "voiceSha256": sha256(assets.voice),
            "weights": ARTHUR_WEIGHTS_ID,
            "styleIndex": None,
            "prosody": ARTHUR_TRACK8_PROSODY,
        },
    )


def _drew_pre_for_onnx():
    """First half of ``KModel.forward_with_tokens``, split at the F0 edit.

    Outputs ``(asr, f0, n, s_dec, pred_dur)`` right after
    ``predictor.F0Ntrain(en, s)`` and ``t_en @ pred_aln_trg``, with
    ``s_dec = style[:, :128]``. The body is ``forward_with_tokens``
    verbatim with ``self`` replaced by the held kmodel, so the ONNX two-stage
    path and the torch single forward stay the same model.
    """
    import torch

    class DrewPreForONNX(torch.nn.Module):
        def __init__(self, kmodel):
            super().__init__()
            self.kmodel = kmodel

        def forward(self, input_ids, style, speed):
            kmodel = self.kmodel
            input_lengths = torch.full(
                (input_ids.shape[0],),
                input_ids.shape[-1],
                device=input_ids.device,
                dtype=torch.long,
            )
            text_mask = torch.arange(input_lengths.max()).unsqueeze(0).expand(input_lengths.shape[0], -1).type_as(input_lengths)
            text_mask = torch.gt(text_mask + 1, input_lengths.unsqueeze(1)).to(kmodel.device)
            bert_dur = kmodel.bert(input_ids, attention_mask=(~text_mask).int())
            d_en = kmodel.bert_encoder(bert_dur).transpose(-1, -2)
            s = style[:, 128:]
            d = kmodel.predictor.text_encoder(d_en, s, input_lengths, text_mask)
            x, _ = kmodel.predictor.lstm(d)
            duration = kmodel.predictor.duration_proj(x)
            duration = torch.sigmoid(duration).sum(axis=-1) / speed
            pred_dur = torch.round(duration).clamp(min=1).long().squeeze()
            indices = torch.repeat_interleave(torch.arange(input_ids.shape[1], device=kmodel.device), pred_dur)
            pred_aln_trg = torch.zeros((input_ids.shape[1], indices.shape[0]), device=kmodel.device)
            pred_aln_trg[indices, torch.arange(indices.shape[0])] = 1
            pred_aln_trg = pred_aln_trg.unsqueeze(0).to(kmodel.device)
            en = d.transpose(-1, -2) @ pred_aln_trg
            f0, n = kmodel.predictor.F0Ntrain(en, s)
            t_en = kmodel.text_encoder(input_ids, input_lengths, text_mask)
            asr = t_en @ pred_aln_trg
            s_dec = style[:, :128]
            return asr, f0, n, s_dec, pred_dur

    return DrewPreForONNX


def _drew_dec_for_onnx():
    """Second half of ``forward_with_tokens``: the decoder alone."""
    import torch

    class DrewDecForONNX(torch.nn.Module):
        def __init__(self, kmodel):
            super().__init__()
            self.kmodel = kmodel

        def forward(self, asr, f0, n, s_dec):
            waveform = self.kmodel.decoder(asr, f0, n, s_dec).squeeze()
            return (waveform,)

    return DrewDecForONNX


def _export_wrapper(wrapper, args, out: Path, input_names, output_names, dynamic_axes) -> None:
    import torch

    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_suffix(".tmp")
    kw = dict(
        input_names=input_names,
        output_names=output_names,
        dynamic_axes=dynamic_axes,
        opset_version=OPSET,
    )
    wrapper = wrapper.eval()
    with torch.no_grad():
        try:
            torch.onnx.export(wrapper, args, str(tmp), dynamo=False, **kw)
        except TypeError:  # torch without the `dynamo` argument
            torch.onnx.export(wrapper, args, str(tmp), **kw)
    os.replace(tmp, out)


def _load_drew_kmodel(model_path: str):
    """Drew's checkpoint as an eval kmodel with the real STFT (no torch export shim)."""
    from huggingface_hub import hf_hub_download
    from kokoro import KModel

    from pack import PINNED_REPO, PINNED_REVISION

    config = hf_hub_download(repo_id=PINNED_REPO, filename="config.json", revision=PINNED_REVISION)
    kmodel = KModel(
        repo_id=PINNED_REPO, config=config, model=model_path, disable_complex=True
    )
    return kmodel.eval()


def export_drew(out_dir: Path) -> Path:
    """Drew's checkpoint and pack from the mounted volume.

    Writes the single-stage graph plus the two-stage split the ONNX runtime
    uses for Prosody G. All three graphs come from the one loaded kmodel, so
    they cannot drift onto different weights.
    """
    import torch
    from kokoro.model import KModelForONNX

    from drew import DREW_FIXED_STYLE_INDEX, check_drew_assets, load_voice_pack

    assets = check_drew_assets()
    pack = load_voice_pack(assets.voice)
    write_pack(pack, DREW_FIXED_STYLE_INDEX, out_dir / "drew.npy")
    kmodel = _load_drew_kmodel(str(assets.kmodel))
    torch.manual_seed(0)
    ids = torch.randint(1, 100, (1, 60), dtype=torch.long)
    ids[0, 0] = 0
    ids[0, -1] = 0
    style = torch.as_tensor(
        pack[DREW_FIXED_STYLE_INDEX], dtype=torch.float32
    ).reshape(1, -1)
    speed = torch.tensor([1.0])
    _export_wrapper(
        KModelForONNX(kmodel),
        (ids, style, speed),
        out_dir / DREW_MODEL_FILE,
        ["input_ids", "style", "speed"],
        ["waveform", "duration"],
        {"input_ids": {1: "n"}, "waveform": {0: "t"}, "duration": {0: "n"}},
    )
    pre = _drew_pre_for_onnx()(kmodel)
    _export_wrapper(
        pre,
        (ids, style, speed),
        out_dir / DREW_PRE_MODEL_FILE,
        ["input_ids", "style", "speed"],
        ["asr", "f0", "n", "s_dec", "pred_dur"],
        {
            "input_ids": {1: "n"},
            "asr": {2: "t"},
            "f0": {1: "t2"},
            "n": {1: "t2"},
            "pred_dur": {0: "n"},
        },
    )
    with torch.no_grad():
        asr, f0, n, s_dec, _pred_dur = pre(ids, style, speed)
    _export_wrapper(
        _drew_dec_for_onnx()(kmodel),
        (
            asr.detach().clone(),
            f0.detach().clone(),
            n.detach().clone(),
            s_dec.detach().clone(),
        ),
        out_dir / DREW_DEC_MODEL_FILE,
        ["asr", "f0", "n", "s_dec"],
        ["waveform"],
        {"asr": {2: "t"}, "f0": {1: "t2"}, "n": {1: "t2"}, "waveform": {0: "t"}},
    )
    return write_manifest(
        out_dir,
        [DREW_MODEL_FILE, DREW_PRE_MODEL_FILE, DREW_DEC_MODEL_FILE, "drew.npy"],
        {
            "kind": "drew",
            "kmodelSha256": sha256(assets.kmodel),
            "voiceSha256": sha256(assets.voice),
            "styleIndex": DREW_FIXED_STYLE_INDEX,
            "prosody": "G",
        },
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("kind", choices=("stock", "drew", "arthur", "local"))
    parser.add_argument("--out", required=True)
    parser.add_argument("--pack", default=os.environ.get("SOWELL_PACK", "/opt/sowell/voices/am_sowell_avg.pt"))
    parser.add_argument("--manifest", default=os.environ.get("SOWELL_MANIFEST", "/opt/sowell/voices/manifest.json"))
    args = parser.parse_args(argv)
    out = Path(args.out)
    if args.kind == "stock":
        path = export_stock(out, Path(args.pack), Path(args.manifest))
    elif args.kind == "local":
        # The self-hosted server: Walter only if his pack is on this host.
        pack = Path(args.pack)
        path = export_local(
            out,
            pack if pack.is_file() else None,
            Path(args.manifest) if pack.is_file() else None,
        )
    elif args.kind == "arthur":
        path = export_arthur(out)
    else:
        path = export_drew(out)
    print(path.read_text())
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
