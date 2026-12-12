"""Slim OmniVoice HTTP server for SaladCloud.

One GPU, one model, three routes. The recipe is the live one from
`modal/omnivoice_worker.py` at commit c770788: fp16, 16 decode steps, the
same sentence-piece planning inside OmniVoice's coherent window, and the
same 0.1 s equal-power join between pieces. What is gone is what only made
the image big: FlashInfer and its downloaded kernels (PyTorch's native SDPA
is used instead), the baked weights, and the demo packages.

Image weights are not baked. `k2-fsa/OmniVoice` is fetched into `/tmp/hf`
after the container starts, and `bosonai/higgs-audio-v2-tokenizer` is not
fetched separately: the OmniVoice snapshot ships the tokenizer under
`audio_tokenizer/`, and `from_pretrained` prefers that directory.

Hub kernels are disabled (`USE_HUB_KERNELS=0`, and the `kernels` package is
not installed). That is the fix for the earlier offline failure
`ValueError: Version 2 not found, available versions: 1`: nothing asks the
Hub for `kernels-community/rotary`, so a revision mismatch cannot happen.

Routes:
    GET  /health    200 while the weights download and the model loads
    GET  /ready     200 once warmup finished; 503 before that
    POST /synthesize  one row or up to 8 rows sharing one reference

The listener is dual-stack IPv6 (`::` with `IPV6_V6ONLY=0`) on port 8080,
which is what SaladCloud's Container Gateway connects to.
"""

from __future__ import annotations

import asyncio
import base64
import io
import os
import socket
import sys
import threading
import time
import traceback
import wave

import numpy as np

# Container start, before any import that costs time. Reported by /ready.
_T_CONTAINER = time.monotonic()

_MODEL_ID = "k2-fsa/OmniVoice"
_HF_HOME = os.environ.get("HF_HOME", "/tmp/hf")
PORT = int(os.environ.get("PORT", "8080"))
HOST = os.environ.get("HOST", "::")

import recipe as R  # noqa: E402  (sibling module, stdlib only)

SAMPLE_RATE = R.SAMPLE_RATE

STATE: dict = {
    "phase": "starting",
    "ready": False,
    "error": None,
    "t0": _T_CONTAINER,
    "download_s": None,
    "load_s": None,
    "warmup_s": None,
    "ready_s": None,
    "gpu": None,
    "vram_total_mb": None,
    "torch": None,
    "cuda": None,
    "kernel": "pytorch-sdpa",
    "recipe": None,
    "calls": 0,
    "last": None,
}


# ---------------------------------------------------------------------------
# GPU lane: one thread owns CUDA. Every generate goes through it, so two
# requests can never interleave on the device and the VRAM peak belongs to
# exactly one call.
# ---------------------------------------------------------------------------


class _GpuLane:
    def __init__(self) -> None:
        self._lock = threading.Lock()

    def submit(self, fn):
        with self._lock:
            return fn()


LANE = _GpuLane()


# ---------------------------------------------------------------------------
# Reference decode and WAV encode. WAV/FLAC only: soundfile reads them with
# no ffmpeg, and the benchmark sends a WAV, so the image keeps no ffmpeg.
# ---------------------------------------------------------------------------


def _load_reference(raw: bytes):
    import soundfile as sf
    import torch

    try:
        data, sr = sf.read(io.BytesIO(raw), dtype="float32", always_2d=True)
    except Exception as err:
        raise R.RecipeError(
            "reference audio must be a WAV or FLAC file (soundfile could not read it)"
        ) from err
    mono = data.mean(axis=1)
    if mono.size < sr // 5:
        raise R.RecipeError("reference audio is shorter than 0.2 s")
    # create_voice_clone_prompt resamples to the model's rate.
    return torch.from_numpy(np.ascontiguousarray(mono)), int(sr)


def _wav_bytes(samples, sample_rate: int) -> bytes:
    mono = np.asarray(samples, dtype=np.float32).reshape(-1)
    clipped = np.clip(mono, -1.0, 1.0)
    pcm = (clipped * 32767.0).astype(np.int16)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(sample_rate)
        handle.writeframes(pcm.tobytes())
    return buf.getvalue()


# ---------------------------------------------------------------------------
# Model load and warmup
# ---------------------------------------------------------------------------


def _synthetic_reference(seconds: float = 3.0, sample_rate: int = SAMPLE_RATE):
    """A voiced buzz with formant-ish shaping, for warmup only.

    Warmup needs *some* reference so the tokenizer encode path and the
    decode path both run before `/ready`. A synthetic signal keeps a
    recording out of the image and keeps the benchmark's cold first
    inference honest: it warms kernels, then throws its prompt away.
    """
    t = np.arange(int(seconds * sample_rate), dtype=np.float32) / sample_rate
    f0 = 120.0 + 8.0 * np.sin(2 * np.pi * 0.7 * t)
    phase = 2 * np.pi * np.cumsum(f0) / sample_rate
    signal = np.zeros_like(t)
    for harmonic, weight in ((1, 1.0), (2, 0.5), (3, 0.28), (4, 0.14), (5, 0.07)):
        signal += weight * np.sin(harmonic * phase)
    # Syllable-rate envelope so the result is not a steady tone.
    envelope = 0.55 + 0.45 * np.abs(np.sin(np.pi * 4.0 * t))
    signal = signal * envelope
    return (0.08 * signal / max(1e-6, np.abs(signal).max())).astype(np.float32)


def _warmup(model, num_step: int) -> dict:
    import torch

    ref = _synthetic_reference()
    started = time.perf_counter()
    prompt = model.create_voice_clone_prompt(
        ref_audio=(torch.from_numpy(ref), SAMPLE_RATE),
        ref_text="Hello.",
        preprocess_prompt=False,
    )
    # The real step count, so the first request after /ready is not the one
    # that pays for a decode loop it has never run. This is what the live
    # worker's `_warmup_graphs` does before it snapshots.
    with torch.inference_mode():
        model.generate(
            text=["Hello."],
            language=["English"],
            voice_clone_prompt=prompt,
            num_step=num_step,
            preprocess_prompt=False,
            postprocess_output=False,
            fade_duration=0.0,
            pad_duration=0.0,
        )
    torch.cuda.synchronize()
    return {"warmup_s": round(time.perf_counter() - started, 3)}


def _boot() -> None:
    """Download, load, warm up. Runs on a background thread at startup."""
    try:
        import torch

        STATE["torch"] = torch.__version__
        STATE["cuda"] = torch.version.cuda
        if not torch.cuda.is_available():
            raise RuntimeError("no CUDA device in this container")
        STATE["gpu"] = torch.cuda.get_device_name(0)
        STATE["vram_total_mb"] = round(
            torch.cuda.get_device_properties(0).total_memory / (1024 * 1024)
        )

        from huggingface_hub import snapshot_download

        STATE["phase"] = "downloading"
        started = time.perf_counter()
        local_dir = snapshot_download(
            _MODEL_ID,
            cache_dir=_HF_HOME,
            max_workers=int(os.environ.get("HF_DOWNLOAD_WORKERS", "8")),
        )
        download_s = round(time.perf_counter() - started, 3)
        STATE["download_s"] = download_s
        print(
            f"[salad-omnivoice] weights {download_s}s dir={local_dir}",
            flush=True,
        )

        STATE["phase"] = "loading"
        started = time.perf_counter()
        from omnivoice import OmniVoice

        model = OmniVoice.from_pretrained(
            local_dir, device_map="cuda:0", dtype=torch.float16
        )
        model.eval()
        load_s = round(time.perf_counter() - started, 3)
        STATE["load_s"] = load_s
        print(f"[salad-omnivoice] model load {load_s}s", flush=True)

        STATE["phase"] = "warming"
        num_step = R._clamp_int(
            R._maybe_int(os.environ.get("NUM_STEP")),
            R.NUM_STEP_DEFAULT,
            R.NUM_STEP_MIN,
            R.NUM_STEP_MAX,
        )
        warm = _warmup(model, num_step)
        STATE["warmup_s"] = warm["warmup_s"]
        STATE["recipe"] = R.recipe_id(
            num_step=num_step, preprocess_prompt=False
        )

        STATE["model"] = model
        STATE["sampling_rate"] = int(model.sampling_rate)
        # Seconds since this container process started. The caller subtracts
        # it from its own "creating" mark to get container start to /ready.
        STATE["ready_s"] = round(time.monotonic() - _T_CONTAINER, 3)
        STATE["phase"] = "ready"
        STATE["ready"] = True
        print(
            "[salad-omnivoice] ready "
            f"boot_s={STATE['ready_s']} download_s={download_s} "
            f"load_s={load_s} warmup_s={warm['warmup_s']} gpu={STATE['gpu']}",
            flush=True,
        )
    except BaseException as err:  # a failed boot must be visible on /health
        STATE["phase"] = "failed"
        STATE["error"] = f"{type(err).__name__}: {err}"
        print(f"[salad-omnivoice] boot failed: {STATE['error']}", flush=True)
        traceback.print_exc()


# ---------------------------------------------------------------------------
# Render: the live worker's piece planning and join, on one GPU thread
# ---------------------------------------------------------------------------


def _plan_pieces(model, text: str, prompt, speed):
    ref_text = prompt.ref_text
    ref_len = int(prompt.ref_audio_tokens.size(-1))
    if not ref_text or ref_len <= 0:
        ref_text = "Nice to meet you."
        ref_len = 25
    frame_rate = model.audio_tokenizer.config.frame_rate
    frames = model.duration_estimator.estimate_duration(
        text, ref_text, ref_len, low_threshold=None
    )
    seconds = frames / frame_rate if frame_rate else 0.0
    if speed and speed > 0:
        seconds = seconds / speed
    if seconds <= 0:
        return [text]
    if seconds <= R.PIECE_MAX_S:
        return [text]
    return R.plan_pieces(text, chars_per_second=len(text) / seconds)


def _no_split_threshold(model, pieces, prompt, speed) -> float:
    frame_rate = model.audio_tokenizer.config.frame_rate
    if not pieces or not frame_rate:
        return float(R.FALLBACK_THRESHOLD_FRAMES) / (frame_rate or 1)
    ref_text = prompt.ref_text
    ref_len = int(prompt.ref_audio_tokens.size(-1))
    if not ref_text or ref_len <= 0:
        ref_text = "Nice to meet you."
        ref_len = 25
    rate = speed if speed is not None and speed > 0 else 1.0
    longest = 0
    for piece in pieces:
        est = model.duration_estimator.estimate_duration(piece, ref_text, ref_len)
        if rate != 1.0:
            est = est / rate
        longest = max(longest, max(1, int(est)))
    return (longest + 1) / frame_rate


def join_pieces(audios: list, sample_rate: int):
    """Equal-power crossfade, matching `modal/omnivoice_worker.py`."""
    if not audios:
        raise RuntimeError("no audio to join")
    out = np.asarray(audios[0], dtype=np.float32).reshape(-1)
    overlap = R.crossfade_samples(sample_rate)
    for nxt in audios[1:]:
        piece = np.asarray(nxt, dtype=np.float32).reshape(-1)
        k = min(overlap, out.size, piece.size)
        if k <= 0:
            out = np.concatenate([out, piece])
            continue
        outgoing, incoming = R.crossfade_gains(k)
        mixed = out[-k:] * np.asarray(outgoing, dtype=np.float32) + piece[
            :k
        ] * np.asarray(incoming, dtype=np.float32)
        out = np.concatenate([out[:-k], mixed, piece[k:]])
    edge = min(overlap, out.size // 2)
    if edge > 0:
        out[:edge] *= np.linspace(0.0, 1.0, edge, dtype=np.float32)
        out[-edge:] *= np.linspace(1.0, 0.0, edge, dtype=np.float32)
    return out


def _render(parsed: dict) -> dict:
    import torch

    model = STATE["model"]
    sample_rate = int(STATE["sampling_rate"])
    waveform, sr = _load_reference(parsed["reference_audio"])
    started = time.perf_counter()

    def _speak():
        torch.manual_seed(parsed["seed"])
        torch.cuda.manual_seed_all(parsed["seed"])
        with torch.inference_mode():
            prompt = model.create_voice_clone_prompt(
                ref_audio=(waveform, sr),
                ref_text=parsed["reference_transcript"],
                preprocess_prompt=parsed["preprocess_prompt"],
            )
            speed = parsed["speed"]
            piece_rows: list[tuple[str, int]] = []
            pieces_by_item: list[list[str]] = []
            for item in parsed["items"]:
                pieces = _plan_pieces(model, item["text"], prompt, speed)
                pieces_by_item.append(pieces)
                for piece in pieces:
                    piece_rows.append((piece, len(pieces_by_item) - 1))

            spoken: list = []
            for at in range(0, len(piece_rows), R.BATCH_MAX):
                group = piece_rows[at : at + R.BATCH_MAX]
                gen_kwargs = {
                    "text": [piece for piece, _ in group],
                    "language": ["English"] * len(group),
                    "voice_clone_prompt": prompt,
                    "num_step": parsed["num_step"],
                    "preprocess_prompt": parsed["preprocess_prompt"],
                    "postprocess_output": False,
                    "fade_duration": 0.0,
                    "pad_duration": 0.0,
                    "audio_chunk_threshold": _no_split_threshold(
                        model, [piece for piece, _ in group], prompt, speed
                    ),
                }
                if speed is not None:
                    gen_kwargs["speed"] = speed
                audios = model.generate(**gen_kwargs)
                for audio in audios:
                    if hasattr(audio, "detach"):
                        audio = audio.detach().float().cpu().numpy()
                    spoken.append(np.asarray(audio, dtype=np.float32))

            per_item: list[list] = [[] for _ in pieces_by_item]
            for audio, (_, item_at) in zip(spoken, piece_rows):
                per_item[item_at].append(audio)
            return [
                join_pieces(item_audio, sample_rate) for item_audio in per_item
            ], len(piece_rows)

    torch.cuda.reset_peak_memory_stats()
    torch.cuda.synchronize()
    wall_started = time.perf_counter()
    try:
        audios, piece_count = LANE.submit(_speak)
    except _torch.OutOfMemoryError:
        # Release the cached blocks so the next, smaller call can run.
        torch.cuda.synchronize()
        torch.cuda.empty_cache()
        raise
    torch.cuda.synchronize()
    infer_s = time.perf_counter() - started
    gpu_wall_s = time.perf_counter() - wall_started
    peak_alloc_mb = round(torch.cuda.max_memory_allocated() / (1024 * 1024))
    peak_reserved_mb = round(torch.cuda.max_memory_reserved() / (1024 * 1024))

    rows = []
    audio_s = 0.0
    for item, audio in zip(parsed["items"], audios):
        duration = float(np.asarray(audio).size) / sample_rate
        audio_s += duration
        rows.append(
            {
                "key": item["key"],
                "duration_s": round(duration, 3),
                "wav_b64": base64.b64encode(_wav_bytes(audio, sample_rate)).decode(
                    "ascii"
                ),
                "content_type": "audio/wav",
            }
        )

    return {
        "ok": True,
        "gpu": STATE["gpu"],
        "kernel": STATE["kernel"],
        "recipe": parsed["recipe"],
        "sample_rate": sample_rate,
        "infer_s": round(infer_s, 3),
        "gpu_wall_s": round(gpu_wall_s, 3),
        "audio_s": round(audio_s, 3),
        "rtf": round(infer_s / audio_s, 3) if audio_s > 0 else None,
        "pieces": piece_count,
        "rows": rows,
        "vram": {
            "peak_alloc_mb": peak_alloc_mb,
            "peak_reserved_mb": peak_reserved_mb,
            "total_mb": STATE["vram_total_mb"],
        },
    }


# ---------------------------------------------------------------------------
# FastAPI app
# ---------------------------------------------------------------------------

try:
    from fastapi import FastAPI, Request
    from fastapi.responses import JSONResponse, Response
except ImportError as err:  # pragma: no cover - image always has fastapi
    print(f"fastapi is required: {err}", file=sys.stderr)
    raise

import torch as _torch


def torch_oom():
    """The CUDA OOM class, resolved once. Costs nothing at import time."""
    return _torch.OutOfMemoryError


app = FastAPI(docs_url=None, redoc_url=None)


def _boot_fields() -> dict:
    return {
        "phase": STATE["phase"],
        "ready": STATE["ready"],
        "error": STATE["error"],
        "download_s": STATE["download_s"],
        "load_s": STATE["load_s"],
        "warmup_s": STATE["warmup_s"],
        "container_s": round(time.monotonic() - _T_CONTAINER, 3),
        "calls": STATE["calls"],
    }


@app.get("/health")
def health():
    """200 while downloading or loading, so the startup probe stays green."""
    body = {"ok": STATE["error"] is None, **_boot_fields()}
    return JSONResponse(body, status_code=200)


@app.get("/ready")
def ready():
    body = {
        "ok": STATE["ready"],
        **_boot_fields(),
        "gpu": STATE["gpu"],
        "vram_total_mb": STATE["vram_total_mb"],
        "boot_s": STATE["ready_s"],
        "torch": STATE["torch"],
        "cuda": STATE["cuda"],
        "kernel": STATE["kernel"],
        "recipe": STATE["recipe"],
        "upstream": R.UPSTREAM_COMMIT,
        "sample_rate": STATE.get("sampling_rate"),
        "last": STATE["last"],
    }
    return JSONResponse(body, status_code=200 if STATE["ready"] else 503)


@app.post("/synthesize")
async def synthesize(request: Request):
    if not STATE["ready"]:
        return JSONResponse(
            {"ok": False, "error": "not ready", **_boot_fields()}, status_code=503
        )
    try:
        body = await request.json()
    except Exception:
        return JSONResponse({"ok": False, "error": "invalid JSON"}, status_code=400)
    try:
        parsed = R.parse_synthesize_request(body)
    except R.RecipeError as err:
        return JSONResponse({"ok": False, "error": str(err)}, status_code=422)

    started = time.perf_counter()
    try:
        result = await asyncio.to_thread(_render, parsed)
    except R.RecipeError as err:
        return JSONResponse({"ok": False, "error": str(err)}, status_code=422)
    except torch_oom() as err:
        # A batch too wide for 8 GB. Saying so is useful; wedging the
        # container would not be, so the cache is released first.
        return JSONResponse(
            {
                "ok": False,
                "error": "CUDA out of memory; that batch is too wide for this GPU",
                "detail": str(err)[:400],
            },
            status_code=507,
        )
    except Exception as err:
        print(f"[salad-omnivoice] render failed: {err}", flush=True)
        traceback.print_exc()
        return JSONResponse(
            {"ok": False, "error": f"render failed: {type(err).__name__}"},
            status_code=500,
        )
    server_s = time.perf_counter() - started
    STATE["calls"] += 1
    STATE["last"] = {
        "rows": len(result["rows"]),
        "infer_s": result["infer_s"],
        "audio_s": result["audio_s"],
        "rtf": result["rtf"],
        "peak_reserved_mb": result["vram"]["peak_reserved_mb"],
    }
    headers = {
        "X-GPU": str(result["gpu"]),
        "X-Kernel": result["kernel"],
        "X-Recipe": result["recipe"],
        "X-Rows": str(len(result["rows"])),
        "X-Pieces": str(result["pieces"]),
        "X-Infer-Seconds": f"{result['infer_s']:.3f}",
        "X-Audio-Seconds": f"{result['audio_s']:.3f}",
        "X-RTF": "" if result["rtf"] is None else f"{result['rtf']:.3f}",
        "X-Peak-Vram-MB": str(result["vram"]["peak_reserved_mb"]),
        "X-Vram-Total-MB": str(result["vram"]["total_mb"]),
        "X-Server-Seconds": f"{server_s:.3f}",
    }
    wants_wav = (
        str(request.headers.get("accept", "")).startswith("audio/")
        or str(request.query_params.get("format", "")).lower() == "wav"
        or str(body.get("response", "")).lower() == "wav"
    )
    if wants_wav and len(result["rows"]) == 1:
        wav = base64.b64decode(result["rows"][0]["wav_b64"])
        return Response(
            wav,
            media_type="audio/wav",
            headers={**headers, "X-Duration-Seconds": f"{result['rows'][0]['duration_s']}"},
        )
    return JSONResponse({**result, "server_s": round(server_s, 3)}, headers=headers)


# ---------------------------------------------------------------------------
# Dual-stack listener
# ---------------------------------------------------------------------------


def _dual_stack_socket(host: str, port: int) -> socket.socket:
    sock = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)
    sock.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind((host, port))
    sock.listen(128)
    sock.set_inheritable(True)
    return sock


def main() -> None:
    import uvicorn

    thread = threading.Thread(target=_boot, name="omnivoice-boot", daemon=True)
    thread.start()

    sock = _dual_stack_socket(HOST, PORT)
    config = uvicorn.Config(
        app,
        log_level=os.environ.get("LOG_LEVEL", "info").lower(),
        access_log=True,
        timeout_keep_alive=95,
    )
    server = uvicorn.Server(config)
    print(
        f"[salad-omnivoice] listening on [{HOST}]:{PORT} dual-stack ipv6_only=0",
        flush=True,
    )
    server.run(sockets=[sock])


if __name__ == "__main__":
    main()
