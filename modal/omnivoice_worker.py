"""OmniVoice zero-shot clone on a serverless GPU. Not the S2 app.

Separate Modal app (`echomancer-omnivoice` by default). GPU only: L4 unless
`OMNIVOICE_GPU=A10G`. `min_containers` is 0. The idle window defaults to
10s and an `OMNIVOICE_SCALEDOWN_SECONDS` override is clamped to at most 10
(Modal's floor is 2). There is no CPU class and no `OMNIVOICE_BACKEND`.

    # Staging only. Do not point this at production, and do not run it
    # from an agent unless the owner asked for that deploy.
    modal deploy modal/omnivoice_worker.py

One short cost check (public-domain text, espeak reference, not a customer
sample), ephemeral so it does not deploy the app:

    OMNIVOICE_APP_NAME=echomancer-omnivoice-bench modal run modal/omnivoice_worker.py::bench

The container loads k2-fsa/OmniVoice in fp16, encodes the reference once,
and calls `generate` on the whole batch (the `omnivoice-infer-batch` path).
The image installs flashinfer-python 0.7.6 for torch 2.8 CUDA 12.9, with
the sm89 and sm86 kernels already downloaded, and bakes the OmniVoice and
Higgs tokenizer weights under `/opt/omnivoice/hf`. Runtime is offline, so a
container does not download weights. The class memory-snapshots the load.
`OMNIVOICE_GPU_SNAPSHOT=0` keeps the CPU snapshot and moves the model to the
GPU after restore; the default also snapshots GPU memory, including the
FlashInfer graphs. A missing FlashInfer package logs and stays on PyTorch.
Reference silence-trim is off
unless the request sets `preprocess_prompt` (the worker only does that when
`OMNIVOICE_PREPROCESS=1`). Output fade and pad stay off.

Secret `echomancer-omnivoice`: `OMNIVOICE_TOKEN`. The HTTP handler compares
`Authorization: Bearer` or `x-echomancer-token`. An empty token answers 401.
"""

from __future__ import annotations

import base64
import io
import os
import queue
import subprocess
import tempfile
import threading
import time
import wave
from typing import Any, Callable

import modal

try:  # present in the Modal image; absent on a bare deploy host
    from fastapi import Request
except ImportError:  # pragma: no cover
    Request = Any  # type: ignore[assignment,misc]

from omnivoice_contract import (
    APP_NAME_DEFAULT,
    CONTAINER_TIMEOUT_S,
    STARTUP_TIMEOUT_S,
    OPENING_SECTION_CHARS,
    SAMPLE_RATE,
    UPSTREAM_COMMIT,
    OmniVoiceRequestError,
    gpu_name,
    max_containers,
    num_step,
    parse_batch_request,
    preprocess_prompt,
    is_warm_request,
    scaledown_seconds,
)

APP_NAME = os.environ.get("OMNIVOICE_APP_NAME", APP_NAME_DEFAULT)
SECRET_NAME = os.environ.get("OMNIVOICE_SECRET_NAME", "echomancer-omnivoice")
GPU = gpu_name()
_MODEL_ID = "k2-fsa/OmniVoice"
# Read at deploy. The image env carries the same bit into the container, so
# the snapshot the class asks for is the snapshot the load path builds.
_GPU_SNAPSHOT = os.environ.get("OMNIVOICE_GPU_SNAPSHOT", "1") != "0"
_HF_HOME = "/opt/omnivoice/hf"

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg", "libsndfile1", "espeak-ng", "git")
    .pip_install("fastapi[standard]==0.115.6")
    .run_commands(
        # CUDA 12.9 matches flashinfer-python 0.7.6. The package is a shim;
        # the next command downloads the L4 (sm89) and A10G (sm86) kernels
        # so the first book does not compile them.
        "pip install torch==2.8.0 torchaudio==2.8.0 --index-url https://download.pytorch.org/whl/cu129",
        "pip install "
        f"'omnivoice @ git+https://github.com/k2-fsa/OmniVoice.git@{UPSTREAM_COMMIT}' "
        "soundfile==0.13.1 'flashinfer-python==0.7.6'",
        "python -m flashinfer download-kernels --sm sm89 --sm sm86",
        # Public weights, baked into the image. A container must not fetch them.
        "mkdir -p /opt/omnivoice/hf && "
        "HF_HOME=/opt/omnivoice/hf HF_HUB_ENABLE_HF_TRANSFER=0 python -c \""
        "from huggingface_hub import snapshot_download; "
        "snapshot_download('k2-fsa/OmniVoice'); "
        "snapshot_download('bosonai/higgs-audio-v2-tokenizer')\"",
        # CUDA load resolves hub kernels that a CPU load never touches. Bake the
        # ones this model asks for (RoPE, RMSNorm, SiLU) so HF_HUB_OFFLINE holds.
        "HF_HOME=/opt/omnivoice/hf HF_HUB_ENABLE_HF_TRANSFER=0 python -c \""
        "from huggingface_hub import snapshot_download; "
        "specs=[('kernels-community/rotary','v2'),('kernels-community/liger-kernels','v4'),('kernels-community/activation','v1')]; "
        "[snapshot_download(repo, repo_type='kernel', revision=rev, allow_patterns=['build/*']) for repo, rev in specs]\"",
    )
    .env(
        {
            "HF_HOME": _HF_HOME,
            "HF_HUB_CACHE": "/opt/omnivoice/hf/hub",
            "HF_HUB_OFFLINE": "1",
            "TRANSFORMERS_OFFLINE": "1",
            "HF_HUB_ENABLE_HF_TRANSFER": "0",
            "TOKENIZERS_PARALLELISM": "false",
            # download-kernels already filled /root/.cache/flashinfer in this
            # image. A volume on that path (or on /jit) makes GPU snapshot
            # startup fail with "cannot mount volume on non-empty path".
            "OMNIVOICE_GPU_SNAPSHOT": "1" if _GPU_SNAPSHOT else "0",
        }
    )
    # The contract is a sibling module. Without this, the container imports
    # only the worker file and dies before it loads the model.
    .add_local_python_source("omnivoice_contract", copy=True)
)

app = modal.App(APP_NAME)

# Gettysburg Address, public domain. The bench reference is espeak of the
# opening sentence, not a customer recording. The batch is the same address
# split into sentences so one warm call can measure a minute of audio.
_BENCH_SENTENCES = (
    "Four score and seven years ago our fathers brought forth on this continent, a new nation, conceived in Liberty, and dedicated to the proposition that all men are created equal.",
    "Now we are engaged in a great civil war, testing whether that nation, or any nation so conceived and so dedicated, can long endure.",
    "We are met on a great battle-field of that war.",
    "We have come to dedicate a portion of that field, as a final resting place for those who here gave their lives that that nation might live.",
    "It is altogether fitting and proper that we should do this.",
    "But, in a larger sense, we can not dedicate, we can not consecrate, we can not hallow this ground.",
    "The brave men, living and dead, who struggled here, have consecrated it, far above our poor power to add or detract.",
    "The world will little note, nor long remember what we say here, but it can never forget what they did here.",
)
_BENCH_REFERENCE = _BENCH_SENTENCES[0]
_BENCH_TEXT = _BENCH_REFERENCE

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
        import flashinfer
        from omnivoice.models.omnivoice_flashinfer import apply_flashinfer
    except Exception as err:
        print(f"[omnivoice] flashinfer unavailable ({err}); pytorch batch", flush=True)
        return "pytorch"
    version = getattr(flashinfer, "__version__", "unknown")
    # CUDA graphs are the 16-step path upstream documents. A failure here is
    # a broken patch, so it is not served as a quiet PyTorch fallback.
    apply_flashinfer(model, enable_cuda_graph=True)
    print(f"[omnivoice] flashinfer {version} batch path on graphs=1", flush=True)
    return "flashinfer"


def _realtime(audio_s: float, infer_s: float) -> float | None:
    if infer_s <= 0:
        return None
    return round(audio_s / infer_s, 3)


class _GpuLane:
    """One thread owns CUDA for the life of the process.

    A GPU memory snapshot restores that context onto the thread that created
    it. A request handler that touches CUDA on Modal's worker thread fails
    with CUBLAS_STATUS_ALLOC_FAILED. Every generate goes through `submit`.
    """

    def __init__(self) -> None:
        self._requests: queue.Queue = queue.Queue()
        self._thread = threading.Thread(target=self._loop, name="omnivoice-gpu", daemon=True)
        self._thread.start()

    def _loop(self) -> None:
        while True:
            item = self._requests.get()
            if item is None:
                return
            fn, box, done = item
            try:
                box["value"] = fn()
            except BaseException as err:
                box["error"] = err
            finally:
                done.set()

    def submit(self, fn: Callable[[], Any], timeout: float) -> Any:
        box: dict[str, Any] = {}
        done = threading.Event()
        self._requests.put((fn, box, done))
        if not done.wait(timeout):
            raise TimeoutError("omnivoice gpu thread timed out")
        if "error" in box:
            raise box["error"]
        return box.get("value")


def _warmup_graphs(model: Any) -> None:
    """One short public-domain take so the CUDA graphs exist before the snapshot."""
    with tempfile.TemporaryDirectory() as tmp:
        wav_path = os.path.join(tmp, "warm.wav")
        subprocess.run(
            ["espeak-ng", "-w", wav_path, "-s", "150", "Hello."],
            check=True,
            capture_output=True,
            timeout=30,
        )
        import soundfile as sf

        data, sr = sf.read(wav_path, dtype="float32", always_2d=True)
        import numpy as np
        import torch

        wave_t = torch.from_numpy(np.ascontiguousarray(data.mean(axis=1)))
    prompt = model.create_voice_clone_prompt(
        ref_audio=(wave_t, int(sr)),
        ref_text="Hello.",
        preprocess_prompt=False,
    )
    model.generate(
        text=["Hello."],
        language=["English"],
        voice_clone_prompt=prompt,
        num_step=num_step(),
        preprocess_prompt=False,
        postprocess_output=False,
    )


def _load_omnivoice(device: str) -> tuple[Any, str]:
    import torch
    from omnivoice import OmniVoice

    model = OmniVoice.from_pretrained(_MODEL_ID, device_map=device, dtype=torch.float16)
    if not str(device).startswith("cuda"):
        return model, "cpu"
    kernel = _apply_flashinfer(model)
    _warmup_graphs(model)
    return model, kernel


def _move_to_gpu(model: Any) -> tuple[Any, str]:
    """CPU-snapshot path: the weights are already in memory. Move, then patch."""
    import torch

    if not torch.cuda.is_available():
        raise RuntimeError("OmniVoice is GPU-only; this container has no CUDA device")
    model.to("cuda")
    torch.cuda.synchronize()
    kernel = _apply_flashinfer(model)
    _warmup_graphs(model)
    return model, kernel


def _touch_cuda() -> None:
    import torch

    if not torch.cuda.is_available():
        raise RuntimeError("OmniVoice is GPU-only; this container has no CUDA device")
    torch.cuda.synchronize()


_cls_kwargs: dict[str, Any] = dict(
    image=image,
    gpu=GPU,
    cpu=4,
    memory=16384,
    timeout=CONTAINER_TIMEOUT_S,
    startup_timeout=STARTUP_TIMEOUT_S,
    min_containers=0,
    max_containers=max_containers(),
    scaledown_window=scaledown_seconds(),
    secrets=[modal.Secret.from_name(SECRET_NAME)],
    enable_memory_snapshot=True,
)
if _GPU_SNAPSHOT:
    _cls_kwargs["experimental_options"] = {"enable_gpu_snapshot": True}


@app.cls(**_cls_kwargs)
@modal.concurrent(max_inputs=1)
class OmniVoiceWorker:
    @modal.enter(snap=True)
    def load(self) -> None:
        started = time.perf_counter()
        self._snap_mono = time.monotonic()
        self._lane = _GpuLane()
        # GPU snapshot: weights, FlashInfer, and the graphs live on the GPU
        # thread that the snapshot restores. CPU snapshot: weights stay on
        # CPU here, and the plain enter moves them after restore.
        device = "cuda:0" if _GPU_SNAPSHOT else "cpu"
        self.model, self.kernel = self._lane.submit(
            lambda: _load_omnivoice(device),
            timeout=CONTAINER_TIMEOUT_S,
        )
        self.load_s = round(time.perf_counter() - started, 3)
        self.restore_s = 0.0
        self.boot = "created"
        print(
            f"[omnivoice] snapshot load {self.load_s}s device={device} "
            f"kernel={self.kernel} gpu_snapshot={int(_GPU_SNAPSHOT)} "
            f"upstream={UPSTREAM_COMMIT[:12]}",
            flush=True,
        )

    @modal.enter()
    def open_after_restore(self) -> None:
        started = time.perf_counter()
        snap = getattr(self, "_snap_mono", None)
        now = time.monotonic()
        restored = isinstance(snap, float) and now + 0.5 < snap
        self.boot = "restored" if restored else "created"
        if not _GPU_SNAPSHOT:
            self.model, self.kernel = self._lane.submit(
                lambda: _move_to_gpu(self.model),
                timeout=CONTAINER_TIMEOUT_S,
            )
        else:
            self._lane.submit(lambda: _touch_cuda(), timeout=60)
        self.restore_s = round(time.perf_counter() - started, 3)
        print(
            f"[omnivoice] boot={self.boot} restore_s={self.restore_s} "
            f"kernel={self.kernel} load_s={self.load_s}",
            flush=True,
        )

    def _render(self, body: dict[str, Any], *, opening_mp3: bool = False) -> dict[str, Any]:
        # The cap is the contract max, not how many containers the app may open.
        parsed = parse_batch_request(body, batch_max=8)
        items = parsed["items"]
        opening_mp3 = opening_mp3 and len(items) == 1 and items[0]["key"] == "0"
        waveform, sr = _load_reference(parsed["reference_audio"])
        texts = [item["text"] for item in items]
        started = time.perf_counter()

        def _speak() -> list[Any]:
            import torch

            torch.manual_seed(parsed["seed"])
            if torch.cuda.is_available():
                torch.cuda.manual_seed_all(parsed["seed"])
            prompt = self.model.create_voice_clone_prompt(
                ref_audio=(waveform, sr),
                ref_text=parsed["reference_transcript"],
                preprocess_prompt=parsed["preprocess_prompt"],
            )
            gen_kwargs = {
                "text": texts,
                "language": ["English"] * len(texts),
                "voice_clone_prompt": prompt,
                "num_step": parsed["num_step"],
                "preprocess_prompt": parsed["preprocess_prompt"],
                "postprocess_output": False,
            }
            if parsed["speed"] is not None:
                gen_kwargs["speed"] = parsed["speed"]
            audios = self.model.generate(**gen_kwargs)
            import numpy as np

            out = []
            for audio in audios:
                if hasattr(audio, "detach"):
                    audio = audio.detach().float().cpu().numpy()
                out.append(np.asarray(audio, dtype=np.float32))
            return out

        audios = self._lane.submit(_speak, timeout=CONTAINER_TIMEOUT_S)
        infer_s = time.perf_counter() - started
        rows = []
        audio_s = 0.0
        for item, audio in zip(items, audios):
            mp3, duration = _pcm_to_mp3(audio, int(self.model.sampling_rate))
            audio_s += duration
            audio_field = (
                {"audio_mp3": mp3}
                if opening_mp3
                else {"audio_b64": base64.b64encode(mp3).decode("ascii")}
            )
            rows.append(
                {
                    "key": item["key"],
                    **audio_field,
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
            "audio_s": round(audio_s, 3),
            "items": rows,
        }

    @modal.method()
    def render_batch(self, body: dict[str, Any]) -> dict[str, Any]:
        return self._render(body)

    @modal.fastapi_endpoint(method="POST", docs=False)
    def synthesize_batch(self, body: dict, request: Request):
        from fastapi.responses import JSONResponse, Response

        if not _token_ok(_presented_token(request.headers)):
            return JSONResponse({"ok": False, "error": "unauthorized"}, status_code=401)
        # Enter has already restored the snapshot. This returns without
        # generate, so a prewarm does not speak.
        if is_warm_request(body):
            return {"ok": True, "warm": True, "boot": self.boot, "kernel": self.kernel}
        try:
            result = self._render(
                body,
                opening_mp3=request.headers.get("x-omnivoice-response") == "opening-mp3-v1",
            )
            rows = result["items"]
            if rows and "audio_mp3" in rows[0]:
                return Response(
                    rows[0]["audio_mp3"],
                    media_type="audio/mpeg",
                    headers={
                        "cache-control": "private, no-store",
                        "x-omnivoice-duration-s": str(rows[0]["duration_s"]),
                        "x-omnivoice-recipe": result["recipe"],
                        "x-omnivoice-infer-s": str(result["infer_s"]),
                    },
                )
            return result
        except OmniVoiceRequestError as err:
            return JSONResponse({"ok": False, "error": str(err)}, status_code=422)
        except Exception as err:
            print(f"[omnivoice] render failed: {err}", flush=True)
            return JSONResponse(
                {"ok": False, "error": "omnivoice render failed"},
                status_code=500,
            )

    @modal.method()
    def probe(self) -> dict[str, Any]:
        """Boot timing only. The first call builds the snapshot; the next restores it."""
        return {
            "gpu": GPU,
            "boot": self.boot,
            "kernel": self.kernel,
            "load_s": self.load_s,
            "restore_s": self.restore_s,
            "gpu_snapshot": _GPU_SNAPSHOT,
        }

    @modal.method()
    def benchmark(self) -> dict[str, Any]:
        """One warm container: a single sentence, then a multi-sentence batch.

        Both generates share the model loaded in enter(). The clip that
        comes back is the single sentence. The batch stays on the GPU and
        only its duration is returned.
        """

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
        body = {
            "reference_audio_base64": base64.b64encode(raw).decode("ascii"),
            "reference_transcript": _BENCH_REFERENCE,
            "num_step": num_step(),
            "preprocess_prompt": preprocess_prompt(),
            "seed": 7,
        }
        single = self._render({**body, "items": [{"key": "gettysburg", "text": _BENCH_TEXT}]})
        batched = self._render(
            {
                **body,
                "items": [
                    {"key": f"s{i}", "text": text} for i, text in enumerate(_BENCH_SENTENCES)
                ],
            }
        )
        clip = single["items"][0]
        rate = L4_USD_PER_HOUR if GPU == "L4" else A10G_USD_PER_HOUR
        return {
            "gpu": GPU,
            "kernel": self.kernel,
            "boot": self.boot,
            "load_s": self.load_s,
            "restore_s": self.restore_s,
            "gpu_snapshot": _GPU_SNAPSHOT,
            "recipe": single["recipe"],
            "opening_section_chars": OPENING_SECTION_CHARS,
            "usd_per_gpu_hour_assumed": rate,
            "reference": "espeak-ng of the public-domain Gettysburg opening",
            "single": {
                "infer_s": single["infer_s"],
                "audio_s": single["audio_s"],
                "realtime": _realtime(float(single["audio_s"]), float(single["infer_s"])),
                "text_chars": len(_BENCH_TEXT),
                "audio_b64": clip.get("audio_b64"),
                "content_type": clip.get("content_type"),
            },
            "batch": {
                "rows": len(_BENCH_SENTENCES),
                "infer_s": batched["infer_s"],
                "audio_s": batched["audio_s"],
                "realtime": _realtime(float(batched["audio_s"]), float(batched["infer_s"])),
                "text_chars": sum(len(text) for text in _BENCH_SENTENCES),
            },
        }


@app.local_entrypoint()
def bench() -> None:
    import json

    wall_started = time.perf_counter()
    result = OmniVoiceWorker().benchmark.remote()
    wall_s = time.perf_counter() - wall_started
    single = result.get("single") or {}
    audio_b64 = single.pop("audio_b64", None) if isinstance(single, dict) else None
    out = os.environ.get("OMNIVOICE_BENCH_OUT", "").strip()
    if audio_b64 and out:
        with open(out, "wb") as handle:
            handle.write(base64.b64decode(audio_b64))
        result["audio_path"] = out
    result["client_wall_s"] = round(wall_s, 3)
    print(json.dumps(result, indent=2))
