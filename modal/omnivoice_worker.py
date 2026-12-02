"""OmniVoice zero-shot clone on a serverless GPU. Not the S2 app.

Separate Modal app (`echomancer-omnivoice` by default). GPU only: L4 unless
`OMNIVOICE_GPU=A10G`. `min_containers` is 0. The idle window is 180s
(clamped to 120..300). There is no CPU class and no `OMNIVOICE_BACKEND`.

    # Staging only. Do not point this at production, and do not run it
    # from an agent unless the owner asked for that deploy.
    modal deploy modal/omnivoice_worker.py

One short cost check (public-domain text, espeak reference, not a customer
sample), ephemeral so it does not deploy the app:

    OMNIVOICE_APP_NAME=echomancer-omnivoice-bench modal run modal/omnivoice_worker.py::bench

The container loads k2-fsa/OmniVoice in fp16, encodes the reference once,
and calls `generate` on the whole batch (the `omnivoice-infer-batch` path).
FlashInfer is applied when `omnivoice.models.omnivoice_flashinfer` imports.
A missing package logs and stays on PyTorch. Reference silence-trim is off
unless the request sets `preprocess_prompt` (the worker only does that when
`OMNIVOICE_PREPROCESS=1`). Output fade and pad stay off.

Secret `echomancer-omnivoice`: `OMNIVOICE_TOKEN`. The HTTP handler compares
`Authorization: Bearer` or `x-echomancer-token`. An empty token answers 401.
"""

from __future__ import annotations

import base64
import io
import os
import subprocess
import tempfile
import time
import wave
from typing import Any

import modal

from omnivoice_contract import (
    APP_NAME_DEFAULT,
    CONTAINER_TIMEOUT_S,
    OPENING_SECTION_CHARS,
    SAMPLE_RATE,
    UPSTREAM_COMMIT,
    OmniVoiceRequestError,
    gpu_name,
    max_containers,
    num_step,
    parse_batch_request,
    preprocess_prompt,
    scaledown_seconds,
)

APP_NAME = os.environ.get("OMNIVOICE_APP_NAME", APP_NAME_DEFAULT)
SECRET_NAME = os.environ.get("OMNIVOICE_SECRET_NAME", "echomancer-omnivoice")
GPU = gpu_name()
_MODEL_ID = "k2-fsa/OmniVoice"

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg", "libsndfile1", "espeak-ng", "git")
    .pip_install("fastapi[standard]==0.115.6")
    .run_commands(
        "pip install torch==2.8.0 torchaudio==2.8.0 --index-url https://download.pytorch.org/whl/cu128",
        "pip install "
        f"'omnivoice @ git+https://github.com/k2-fsa/OmniVoice.git@{UPSTREAM_COMMIT}' "
        "soundfile==0.13.1",
    )
    .env(
        {
            "HF_HOME": "/weights/hf",
            "HF_HUB_ENABLE_HF_TRANSFER": "1",
            "TOKENIZERS_PARALLELISM": "false",
        }
    )
)

app = modal.App(APP_NAME)
weights = modal.Volume.from_name("echomancer-omnivoice-weights", create_if_missing=True)

# Gettysburg Address, public domain. About 1,500 characters: roughly a minute
# and a half at a narration pace. The bench reference is espeak of the first
# sentence, not a customer recording.
_BENCH_REFERENCE = (
    "Four score and seven years ago our fathers brought forth on this continent, "
    "a new nation, conceived in Liberty, and dedicated to the proposition that "
    "all men are created equal."
)
_BENCH_TEXT = (
    "Four score and seven years ago our fathers brought forth on this continent, "
    "a new nation, conceived in Liberty, and dedicated to the proposition that "
    "all men are created equal. Now we are engaged in a great civil war, testing "
    "whether that nation, or any nation so conceived and so dedicated, can long "
    "endure. We are met on a great battle-field of that war. We have come to "
    "dedicate a portion of that field, as a final resting place for those who "
    "here gave their lives that that nation might live. It is altogether fitting "
    "and proper that we should do this. But, in a larger sense, we can not "
    "dedicate, we can not consecrate, we can not hallow this ground. The brave "
    "men, living and dead, who struggled here, have consecrated it, far above "
    "our poor power to add or detract. The world will little note, nor long "
    "remember what we say here, but it can never forget what they did here. "
    "It is for us the living, rather, to be dedicated here to the unfinished "
    "work which they who fought here have thus far so nobly advanced."
)

# Modal's published L4 rate, used only to turn a measured wall clock into
# dollars. Confirm against the invoice; this file does not read billing.
L4_USD_PER_HOUR = 0.80
A10G_USD_PER_HOUR = 1.10


def _token_ok(presented: str) -> bool:
    import hmac

    expected = os.environ.get("OMNIVOICE_TOKEN", "")
    if not expected or not presented:
        return False
    return hmac.compare_digest(presented, expected)


def _presented_token(headers: Any) -> str:
    auth = headers.get("authorization", "") or ""
    if auth.lower().startswith("bearer "):
        return auth[7:].strip()
    return (headers.get("x-echomancer-token") or "").strip()


def _load_reference(raw: bytes) -> tuple[Any, int]:
    """Float mono waveform. soundfile first; ffmpeg if the clip is MP3."""

    import numpy as np
    import soundfile as sf
    import torch

    try:
        data, sr = sf.read(io.BytesIO(raw), dtype="float32", always_2d=True)
        mono = data.mean(axis=1)
        return torch.from_numpy(np.ascontiguousarray(mono)), int(sr)
    except Exception:
        proc = subprocess.run(
            [
                "ffmpeg",
                "-v",
                "error",
                "-i",
                "pipe:0",
                "-f",
                "f32le",
                "-ac",
                "1",
                "-ar",
                str(SAMPLE_RATE),
                "pipe:1",
            ],
            input=raw,
            capture_output=True,
            check=False,
            timeout=60,
        )
        if proc.returncode != 0 or not proc.stdout:
            raise OmniVoiceRequestError("reference audio could not be decoded")
        mono = np.frombuffer(proc.stdout, dtype=np.float32).copy()
        if mono.size < SAMPLE_RATE // 5:
            raise OmniVoiceRequestError("reference audio is too short")
        return torch.from_numpy(mono), SAMPLE_RATE


def _pcm_to_mp3(samples: Any, sample_rate: int) -> tuple[bytes, float]:
    import numpy as np

    mono = np.asarray(samples, dtype=np.float32).reshape(-1)
    duration = float(mono.size) / float(sample_rate) if sample_rate else 0.0
    clipped = np.clip(mono, -1.0, 1.0)
    pcm = (clipped * 32767.0).astype(np.int16)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(sample_rate)
        handle.writeframes(pcm.tobytes())
    proc = subprocess.run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-i",
            "pipe:0",
            "-codec:a",
            "libmp3lame",
            "-b:a",
            "128k",
            "-f",
            "mp3",
            "pipe:1",
        ],
        input=buf.getvalue(),
        capture_output=True,
        check=False,
        timeout=60,
    )
    if proc.returncode != 0 or not proc.stdout:
        raise RuntimeError("mp3 encode failed")
    return proc.stdout, duration


def _apply_flashinfer(model: Any) -> str:
    try:
        from omnivoice.models.omnivoice_flashinfer import apply_flashinfer
    except Exception as err:
        print(f"[omnivoice] flashinfer unavailable ({err}); pytorch batch", flush=True)
        return "pytorch"
    try:
        apply_flashinfer(model)
    except Exception as err:
        print(f"[omnivoice] flashinfer apply failed ({err}); pytorch batch", flush=True)
        return "pytorch"
    print("[omnivoice] flashinfer batch path on", flush=True)
    return "flashinfer"


@app.cls(
    image=image,
    gpu=GPU,
    cpu=4,
    memory=16384,
    timeout=CONTAINER_TIMEOUT_S,
    min_containers=0,
    max_containers=max_containers(),
    scaledown_window=scaledown_seconds(),
    secrets=[modal.Secret.from_name(SECRET_NAME)],
    volumes={"/weights": weights},
)
@modal.concurrent(max_inputs=1)
class OmniVoiceWorker:
    @modal.enter()
    def load(self) -> None:
        import torch
        from omnivoice import OmniVoice

        started = time.perf_counter()
        self.device = "cuda" if torch.cuda.is_available() else "cpu"
        if self.device != "cuda":
            raise RuntimeError("OmniVoice is GPU-only; this container has no CUDA device")
        self.model = OmniVoice.from_pretrained(
            _MODEL_ID,
            device_map="cuda:0",
            dtype=torch.float16,
        )
        self.kernel = _apply_flashinfer(self.model)
        self.load_s = round(time.perf_counter() - started, 3)
        print(
            f"[omnivoice] loaded fp16 on {GPU} in {self.load_s}s kernel={self.kernel} "
            f"upstream={UPSTREAM_COMMIT[:12]}",
            flush=True,
        )

    def _render(self, body: dict[str, Any]) -> dict[str, Any]:
        import torch

        # The cap is the contract max, not how many containers the app may open.
        parsed = parse_batch_request(body, batch_max=8)
        waveform, sr = _load_reference(parsed["reference_audio"])
        torch.manual_seed(parsed["seed"])
        if torch.cuda.is_available():
            torch.cuda.manual_seed_all(parsed["seed"])
        prompt = self.model.create_voice_clone_prompt(
            ref_audio=(waveform, sr),
            ref_text=parsed["reference_transcript"],
            preprocess_prompt=parsed["preprocess_prompt"],
        )
        texts = [item["text"] for item in parsed["items"]]
        started = time.perf_counter()
        audios = self.model.generate(
            text=texts,
            language=["English"] * len(texts),
            voice_clone_prompt=prompt,
            num_step=parsed["num_step"],
            preprocess_prompt=parsed["preprocess_prompt"],
            postprocess_output=False,
        )
        infer_s = time.perf_counter() - started
        rows = []
        audio_s = 0.0
        for item, audio in zip(parsed["items"], audios):
            mp3, duration = _pcm_to_mp3(audio, int(self.model.sampling_rate))
            audio_s += duration
            rows.append(
                {
                    "key": item["key"],
                    "audio_b64": base64.b64encode(mp3).decode("ascii"),
                    "duration_s": round(duration, 3),
                    "content_type": "audio/mpeg",
                }
            )
        print(
            f"[omnivoice] rows={len(rows)} infer_s={infer_s:.2f} audio_s={audio_s:.2f} "
            f"recipe={parsed['recipe']} kernel={self.kernel}",
            flush=True,
        )
        return {
            "ok": True,
            "backend": "gpu",
            "gpu": GPU,
            "kernel": self.kernel,
            "recipe": parsed["recipe"],
            "sample_rate": int(self.model.sampling_rate),
            "infer_s": round(infer_s, 3),
            "items": rows,
        }

    @modal.method()
    def render_batch(self, body: dict[str, Any]) -> dict[str, Any]:
        return self._render(body)

    @modal.fastapi_endpoint(method="POST", docs=False)
    def synthesize_batch(self, body: dict, request):
        from fastapi.responses import JSONResponse

        if not _token_ok(_presented_token(request.headers)):
            return JSONResponse({"ok": False, "error": "unauthorized"}, status_code=401)
        try:
            return self._render(body)
        except OmniVoiceRequestError as err:
            return JSONResponse({"ok": False, "error": str(err)}, status_code=422)
        except Exception as err:
            print(f"[omnivoice] render failed: {err}", flush=True)
            return JSONResponse(
                {"ok": False, "error": "omnivoice render failed"},
                status_code=500,
            )

    @modal.method()
    def benchmark(self) -> dict[str, Any]:
        """One public-domain passage. The reference is espeak, not a user."""

        with tempfile.TemporaryDirectory() as tmp:
            wav_path = os.path.join(tmp, "ref.wav")
            subprocess.run(
                ["espeak-ng", "-w", wav_path, "-s", "150", _BENCH_REFERENCE],
                check=True,
                capture_output=True,
                timeout=30,
            )
            with open(wav_path, "rb") as handle:
                raw = handle.read()
        started = time.perf_counter()
        rendered = self._render(
            {
                "reference_audio_base64": base64.b64encode(raw).decode("ascii"),
                "reference_transcript": _BENCH_REFERENCE,
                "num_step": num_step(),
                "preprocess_prompt": preprocess_prompt(),
                "seed": 7,
                "items": [{"key": "gettysburg", "text": _BENCH_TEXT}],
            }
        )
        infer_s = time.perf_counter() - started
        audio_s = float(rendered["items"][0]["duration_s"])
        rate = L4_USD_PER_HOUR if GPU == "L4" else A10G_USD_PER_HOUR
        rtf = infer_s / audio_s if audio_s else None
        return {
            "gpu": GPU,
            "kernel": self.kernel,
            "load_s": self.load_s,
            "infer_s": round(infer_s, 3),
            "audio_s": round(audio_s, 3),
            "rtf": None if rtf is None else round(rtf, 4),
            "chars": len(_BENCH_TEXT),
            "opening_section_chars": OPENING_SECTION_CHARS,
            "usd_per_gpu_hour_assumed": rate,
            "usd_per_audio_hour_steady": None
            if rtf is None
            else round(rtf * rate, 4),
            "recipe": rendered["recipe"],
            "reference": "espeak-ng of the public-domain Gettysburg opening",
        }


@app.local_entrypoint()
def bench() -> None:
    import json

    wall_started = time.perf_counter()
    result = OmniVoiceWorker().benchmark.remote()
    wall_s = time.perf_counter() - wall_started
    audio_s = float(result.get("audio_s") or 0)
    rate = float(result.get("usd_per_gpu_hour_assumed") or 0)
    result["wall_s"] = round(wall_s, 3)
    result["cold_s"] = round(max(0.0, wall_s - float(result.get("infer_s") or 0)), 3)
    if audio_s and rate:
        result["usd_per_audio_hour_including_cold"] = round((wall_s / audio_s) * rate, 4)
        result["usd_this_run"] = round(wall_s / 3600 * rate, 4)
    print(json.dumps(result, indent=2))
