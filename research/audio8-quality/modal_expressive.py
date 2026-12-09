"""Preview-0.6b x expressive clean references, sentence-chunked + batched.

    modal run --detach research/audio8-quality/modal_expressive.py --refs-json /path/refs.json

refs.json: {name: {"wav_b64": ..., "text": ...}}. One container per reference (parallel).
Writes /vol/audio8-quality/expressive/wav/{ref}__t{temp}__s{seed}.wav and gen_{ref}.json.
"""
from __future__ import annotations
import base64, io, json, re
import modal
from modal_common import REPO_REMOTE, gpu_image, prepare_run, volume, with_repo
from modal_rootcause import PREVIEW_ID, chunk, clean

app = modal.App("audio8q-expressive")
image = with_repo(gpu_image.run_commands(f"hf download {PREVIEW_ID} --local-dir /models/preview"))
TEMPS = [0.8, 1.0]
SEEDS = [1234, 20250101]


@app.function(image=image, gpu=["L4", "A10G"], cpu=4, memory=16384, timeout=1200,
              max_containers=6, scaledown_window=2, volumes={"/vol": volume})
def render(job: dict):
    import os, time
    import numpy as np, soundfile as sf, torch, librosa
    from transformers import AutoModel, AutoProcessor
    name, text, ref = job["name"], job["text"], job["ref"]
    out = prepare_run("expressive"); os.makedirs(f"{out}/wav", exist_ok=True)
    proc = AutoProcessor.from_pretrained("/models/preview", trust_remote_code=True)
    model = AutoModel.from_pretrained("/models/preview", trust_remote_code=True, dtype=torch.bfloat16).eval().cuda()
    sr = int(model.config.codec_sample_rate)
    a, rate = sf.read(io.BytesIO(base64.b64decode(ref["wav_b64"])), dtype="float32")
    if a.ndim > 1: a = a.mean(1)
    if rate != sr: a = librosa.resample(a, orig_sr=rate, target_sr=sr)
    enc = proc(text=["x"], reference_audio=[a], sampling_rate=[sr], reference_text=[ref["text"]], return_tensors="pt")
    codes, lens = model.encode_audio(enc["reference_audio_values"].cuda(), enc["reference_audio_lengths"].cuda())
    rc = codes[0, :, : int(lens[0])].cpu()
    pieces = chunk(text)
    log = {"gpu": torch.cuda.get_device_name(0), "chunks": pieces, "takes": {}}
    for t in TEMPS:
        for seed in SEEDS:
            torch.manual_seed(seed); t0 = time.time()
            inp = proc(text=pieces, reference_codes=[rc] * len(pieces), reference_text=[ref["text"]] * len(pieces), return_tensors="pt")
            inp = {k: v.cuda() for k, v in inp.items()}
            with torch.inference_mode():
                o = model.generate(**inp, max_new_tokens=512, temperature=t, top_p=0.95, top_k=50, do_sample=True, return_dict_in_generate=True)
                wav, wl = model.decode_audio(o.codes)
            parts = []
            for i in range(len(pieces)):
                parts.append(wav[i, : int(wl[i])].float().cpu().numpy())
                if i < len(pieces) - 1: parts.append(np.zeros(int(0.3 * sr), dtype=np.float32))
            y = np.concatenate(parts)
            key = f"{name}__t{t}__s{seed}"
            sf.write(f"{out}/wav/{key}.wav", y, sr, subtype="PCM_16")
            log["takes"][key] = dict(gen_s=round(time.time() - t0, 1), dur=round(len(y) / sr, 2), chunk_s=[round(int(x) / sr, 2) for x in wl])
            print(key, log["takes"][key], flush=True)
    json.dump(log, open(f"{out}/gen_{name}.json", "w"), indent=1)
    volume.commit()
    return log


@app.local_entrypoint()
def main(refs_json: str, text_id: str = "looking"):
    from modal_common import texts_payload
    text = texts_payload()[text_id]
    refs = json.load(open(refs_json))
    jobs = [dict(name=k, text=text, ref=v) for k, v in refs.items()]
    for r in render.map(jobs):
        print(json.dumps({k: v for k, v in r.items() if k != "chunks"}))
