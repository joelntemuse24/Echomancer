"""OmniVoice zero-shot clone on a serverless GPU.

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
Higgs tokenizer weights under `/opt/omnivoice/hf`. The same cache holds the
hub kernels the installed transformers mapping requests for CUDA, including
whichever activation, rotary, and liger revisions that mapping names.
Runtime is offline, so a container does not download weights or kernels. The class memory-snapshots the load.
`OMNIVOICE_GPU_SNAPSHOT=0` keeps the CPU snapshot and moves the model to the
GPU after restore; the default also snapshots GPU memory, including the
FlashInfer graphs. `load()` also imports the prompt-preprocess and delivery
modules the first book would otherwise page in, and keeps the tiny warmup
waveform so `open_after_restore()` can touch those pages without `espeak-ng`.
On the GPU snapshot that restore pass generates the same `"Hello."` phrase
twice and delivers the generated take at `model.sampling_rate`. The CPU
snapshot rollback skips that second pass because `_move_to_gpu()` already
ran `_warmup_graphs()`.
A missing FlashInfer package logs and stays on PyTorch.
The reference always goes through upstream's silence trim
(`preprocess_prompt=True`). `postprocess_output=False` turns off upstream's
silence *removal* only. Upstream's `fade_and_pad_audio` would still ramp each
row's edges to zero, so the worker passes `fade_duration=0, pad_duration=0`
and applies one short de-click fade to the joined row's outer edges itself.

Long rows are the worker's job, not upstream's. Upstream's own long-form path
splits at commas and rejoins through `cross_fade_chunks`, which ramps each
piece to zero and inserts 0.1 s of digital zeros — the 0.09–0.12 s / −180 dB
seam a listener hears. Rendering the row as one pass instead is worse: on
`job 252d55ad` section 1 that dropped Whisper similarity from 0.981 to 0.013.
So the worker splits at sentence boundaries into pieces inside the coherent
window (`PIECE_TARGET_S`), renders them as rows of the same `generate`, and
joins them with an equal-power crossfade (`join_pieces`) over the same 0.1 s
window upstream uses.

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
from typing import Any, Callable

import modal

try:  # present in the Modal image; absent on a bare deploy host
    from fastapi import Request
except ImportError:  # pragma: no cover
    Request = Any  # type: ignore[assignment,misc]

from omnivoice_delivery import EDGE_TRIM_ID, PromptLru, deliver_pcm, prompt_cache_key
from omnivoice_contract import (
    APP_NAME_DEFAULT,
    BATCH_MAX,
    CONTAINER_TIMEOUT_S,
    FALLBACK_THRESHOLD_FRAMES,
    STARTUP_TIMEOUT_S,
    OPENING_SECTION_CHARS,
    JOIN_CROSSFADE_S,
    PIECE_MAX_S,
    SAMPLE_RATE,
    TAIL_FRAME_S,
    TAIL_MAX_S,
    MIN_TAIL_DIP_DB,
    MIN_TAIL_DIP_S,
    UPSTREAM_COMMIT,
    OmniVoiceRequestError,
    crossfade_gains,
    crossfade_samples,
    gpu_name,
    gpu_spec,
    num_step,
    parse_batch_request,
    plan_pieces,
    is_pace_request,
    pace_from_estimate,
    parse_pace_request,
    is_warm_request,
    scaledown_seconds,
)

APP_NAME = os.environ.get("OMNIVOICE_APP_NAME", APP_NAME_DEFAULT)
# De-click only. The piece join stays JOIN_CROSSFADE_S (0.1 s).
OUTER_EDGE_FADE_S = 0.008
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
    # Copied before the bake so the online build can read transformers' mapping.
    .add_local_python_source("omnivoice_kernels", copy=True)
    .run_commands(
        # CUDA 12.9 matches flashinfer-python 0.7.6. The package is a shim;
        # the next command downloads the L4 (sm89) and A10G (sm86) kernels
        # so the first book does not compile them.
        "pip install torch==2.8.0 torchaudio==2.8.0 --index-url https://download.pytorch.org/whl/cu129",
        "pip install "
        f"'omnivoice @ git+https://github.com/k2-fsa/OmniVoice.git@{UPSTREAM_COMMIT}' "
        "soundfile==0.13.1 'flashinfer-python==0.7.6' scipy==1.14.1",
        "python -m flashinfer download-kernels --sm sm89 --sm sm86",
        # Public weights, baked into the image. A container must not fetch them.
        "mkdir -p /opt/omnivoice/hf && "
        "HF_HOME=/opt/omnivoice/hf HF_HUB_ENABLE_HF_TRANSFER=0 python -c \""
        "from huggingface_hub import snapshot_download; "
        "snapshot_download('k2-fsa/OmniVoice'); "
        "snapshot_download('bosonai/higgs-audio-v2-tokenizer')\"",
        # CUDA load resolves hub kernels that a CPU load never touches. Read the
        # installed transformers mapping so a rebuild cannot bake yesterday's
        # activation/rotary/liger revisions and then fail under HF_HUB_OFFLINE.
        # Image RUN steps start in / and do not put /root on PYTHONPATH, while
        # add_local_python_source copies this module to /root.
        "HF_HOME=/opt/omnivoice/hf HF_HUB_ENABLE_HF_TRANSFER=0 "
        "python /root/omnivoice_kernels.py",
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
    .add_local_python_source("omnivoice_contract", "omnivoice_delivery", "omnivoice_kernels", copy=True)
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


def trim_trailing_tail(samples: Any, sample_rate: int) -> Any:
    """Drop a breathy tail that a rendered piece hangs after its last word.

    A piece does not end where the speaker stopped. The model puts a short
    level dip after the final word, then 0.3–0.45 s of tail 4–8 dB under the
    speech. A sentence that ends inside the piece decays to silence in under
    0.1 s, so this tail belongs to the *piece*, not to the sentence — and at a
    join it is heard as breath before the next sentence (about two in three
    full stops).

    The rule is one measurement and one cut:

    * frame RMS in dB, speech level = the 90th percentile frame
    * tail level = the median frame over the last `TAIL_MAX_S`
    * the gap to the tail is how far under speech that tail sits
    * the tail is the run of frames within that gap of the tail level,
      walking back from the end
    * a frame quieter than the tail by the same band is the word (a final
      "s"), not the breath, so the walk stops and that frame stays

    The cut keeps `JOIN_CROSSFADE_S` of the tail past that point, so the
    crossfade still has its full window and starts in the breath. Only a
    non-final piece is trimmed, and only when what is removed is a tail
    (inside `TAIL_MAX_S` plus the dip) — a piece that simply ends on speech
    is returned unchanged. numpy only, one pass, no new stage.
    """

    import numpy as np

    mono = np.asarray(samples, dtype=np.float32).reshape(-1)
    if mono.size == 0:
        return mono

    frame = max(1, int(TAIL_FRAME_S * sample_rate))
    hop = max(1, frame // 2)
    if mono.size < frame * 8:
        return mono

    # Frame energies, in dB. A floor keeps log10 of digital silence finite.
    starts = np.arange(0, mono.size - frame + 1, hop)
    frames = mono[starts[:, None] + np.arange(frame)[None, :]]
    rms = np.sqrt(np.mean(np.square(frames, dtype=np.float64), axis=1))
    levels = 20.0 * np.log10(np.maximum(rms, 1e-6))

    speech = float(np.percentile(levels, 90))
    tail_frames = levels[-max(1, int(TAIL_MAX_S / (hop / sample_rate))) :]
    tail = float(np.median(tail_frames))
    gap = speech - tail
    # A tail that is not measurably quieter than speech is not this tail.
    if gap < MIN_TAIL_DIP_DB:
        return mono

    # Half the measured gap, and never tighter than the 4 dB gate. That band
    # sits between voiced speech and the breath, so a small wobble in the
    # tail does not stop the walk, and a frame this far under the tail is a
    # consonant rather than the breath.
    band = max(gap * 0.5, MIN_TAIL_DIP_DB)
    threshold = speech - band
    floor = tail - band

    # Walk back over the tail plateau only. Stop at speech, or at a frame
    # quieter than the breath (the release of a final "s").
    index = levels.size - 1
    while index >= 0 and floor <= levels[index] <= threshold:
        index -= 1
    if index < 0 or index >= levels.size - 1:
        return mono
    tail_start = index + 1
    # The tail is a run, not a wobble: require a real dip to exist.
    run = levels.size - tail_start
    if run < max(1, int(MIN_TAIL_DIP_S / (hop / sample_rate))):
        return mono

    speech_end = (tail_start + 1) * hop
    removed = mono.size - speech_end
    keep = speech_end + int(JOIN_CROSSFADE_S * sample_rate)
    # Only a tail is removable, and only one the crossfade cannot already
    # cover. A cut inside the crossfade window buys nothing and would clip a
    # soft final consonant's release, which is exactly what that window is for.
    if keep >= mono.size:
        return mono
    if removed <= int(JOIN_CROSSFADE_S * sample_rate):
        return mono
    if removed > int((TAIL_MAX_S + MIN_TAIL_DIP_S) * sample_rate) + int(
        JOIN_CROSSFADE_S * sample_rate
    ):
        return mono
    return mono[:keep]


def join_pieces(audios: list[Any], sample_rate: int, trim_tails: bool = True) -> Any:
    """Join rendered pieces with an equal-power crossfade.

    Upstream's `cross_fade_chunks` ramps each piece's tail to **zero**,
    inserts 0.1 s of digital zeros, then ramps back in — a dip to −180 dB at
    every boundary. Here the outgoing tail and incoming head are summed with
    `cos`/`sin` weights over the same 0.1 s window (`JOIN_CROSSFADE_S`), so
    the join keeps constant power: no fade to silence, no inserted gap.

    The per-piece fade and pad are switched off by the caller
    (`fade_duration=0`, `pad_duration=0`), because a piece that is already
    ramped to zero cannot be crossfaded — the two ramps would multiply and
    re-create the dip. An 8 ms linear fade is applied once to the whole row's
    outer edges instead, so a section does not begin or end on a hard cut.
    The join window stays 0.1 s. A 0.1 s outer fade would ramp through a
    soft /h/ or a final consonant when speech sits on the buffer edge, and
    this fade runs before `deliver_pcm`.

    Every non-final piece has its trailing breath trimmed first
    (`trim_trailing_tail`), so a 0.3–0.45 s tail is not summed into the join
    as breath. The last piece is passed through untouched: its tail is the
    row's own ending, outside the crossfade.
    """

    import numpy as np

    if not audios:
        raise RuntimeError("no audio to join")
    pieces = [np.asarray(audio, dtype=np.float32).reshape(-1) for audio in audios]
    if trim_tails and len(pieces) > 1:
        pieces[:-1] = [trim_trailing_tail(piece, sample_rate) for piece in pieces[:-1]]
    out = pieces[0]
    overlap = crossfade_samples(sample_rate)
    for piece in pieces[1:]:
        k = min(overlap, out.size, piece.size)
        if k <= 0:
            out = np.concatenate([out, piece])
            continue
        outgoing, incoming = crossfade_gains(k)
        mixed = out[-k:] * np.asarray(outgoing, dtype=np.float32) + piece[
            :k
        ] * np.asarray(incoming, dtype=np.float32)
        out = np.concatenate([out[:-k], mixed, piece[k:]])

    # Outer edges only: one de-click fade per row, not per piece.
    # The 0.1 s join window is unchanged; this ramp must stay inside a
    # click, not inside a soft onset or a final release.
    edge = min(int(round(OUTER_EDGE_FADE_S * sample_rate)), out.size // 2)
    if edge > 0:
        out[:edge] *= np.linspace(0.0, 1.0, edge, dtype=np.float32)
        out[-edge:] *= np.linspace(1.0, 0.0, edge, dtype=np.float32)
    return out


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


_WARMUP_TEXT = "Hello."
_WARMUP_DELIVERY_MIN_S = 0.4


def _bake_snapshot_modules() -> None:
    """Import the first-book modules so the snapshot already holds them."""
    import scipy.signal  # noqa: F401
    import torchaudio  # noqa: F401
    from omnivoice.utils.audio import remove_silence  # noqa: F401
    from omnivoice.utils.text import add_punctuation  # noqa: F401


def _warmup_reference() -> tuple[Any, int, str]:
    """Public-domain espeak clip used only to warm graphs and restored pages."""
    with tempfile.TemporaryDirectory() as tmp:
        wav_path = os.path.join(tmp, "warm.wav")
        subprocess.run(
            ["espeak-ng", "-w", wav_path, "-s", "150", _WARMUP_TEXT],
            check=True,
            capture_output=True,
            timeout=30,
        )
        import soundfile as sf

        data, sr = sf.read(wav_path, dtype="float32", always_2d=True)
        import numpy as np
        import torch

        wave_t = torch.from_numpy(np.ascontiguousarray(data.mean(axis=1)))
    return wave_t, int(sr), _WARMUP_TEXT


def _as_mono_f32(audio: Any) -> Any:
    import numpy as np

    if hasattr(audio, "detach"):
        audio = audio.detach().float().cpu().numpy()
    return np.asarray(audio, dtype=np.float32).reshape(-1)


def _resample_mono(wave: Any, src_sr: int, dst_sr: int) -> Any:
    """Linear resample so a kept espeak clip can be delivered at model rate."""
    import numpy as np

    samples = np.asarray(wave, dtype=np.float32).reshape(-1)
    if src_sr == dst_sr or samples.size == 0 or src_sr <= 0 or dst_sr <= 0:
        return samples
    duration = float(samples.size) / float(src_sr)
    count = max(1, int(round(duration * dst_sr)))
    old_x = np.linspace(0.0, 1.0, samples.size, endpoint=False)
    new_x = np.linspace(0.0, 1.0, count, endpoint=False)
    return np.interp(new_x, old_x, samples).astype(np.float32)


def _restore_delivery_samples(
    spoken: Any, kept_wave: Any, kept_sr: int, model_sr: int
) -> Any:
    """Prefer the generated take; fall back to the kept clip when it is short or silent."""
    import numpy as np

    generated = _as_mono_f32(spoken)
    kept = _resample_mono(_as_mono_f32(kept_wave), int(kept_sr), int(model_sr))
    min_samples = int(model_sr * _WARMUP_DELIVERY_MIN_S)
    generated_ok = generated.size >= min_samples and float(np.max(np.abs(generated))) > 1e-4
    if generated_ok:
        return generated
    if kept.size > generated.size:
        return kept
    return generated if generated.size else kept


def _warmup_generate_kwargs(prompt: Any, text: str) -> dict[str, Any]:
    return {
        "text": [text],
        "language": ["English"],
        "voice_clone_prompt": prompt,
        "num_step": num_step(),
        "preprocess_prompt": True,
        "postprocess_output": False,
        "fade_duration": 0.0,
        "pad_duration": 0.0,
    }


def _warmup_graphs(model: Any) -> dict[str, Any]:
    """One short public-domain take so the CUDA graphs exist before the snapshot."""
    wave_t, sr, text = _warmup_reference()
    prompt = model.create_voice_clone_prompt(
        ref_audio=(wave_t, sr),
        ref_text=text,
        preprocess_prompt=True,
    )
    audios = model.generate(**_warmup_generate_kwargs(prompt, text))
    ref_text = getattr(prompt, "ref_text", None) or text
    tokens = getattr(prompt, "ref_audio_tokens", None)
    ref_len = int(tokens.size(-1)) if tokens is not None and hasattr(tokens, "size") else 25
    model.duration_estimator.estimate_duration(
        text,
        ref_text,
        ref_len,
        low_threshold=None,
    )
    spoken = _as_mono_f32(audios[0])
    deliver_pcm(spoken, int(model.sampling_rate), "normal")
    return {"wave": wave_t, "sr": sr, "text": text}


def _load_omnivoice(device: str) -> tuple[Any, str, dict[str, Any] | None]:
    import torch
    from omnivoice import OmniVoice

    model = OmniVoice.from_pretrained(_MODEL_ID, device_map=device, dtype=torch.float16)
    if not str(device).startswith("cuda"):
        return model, "cpu", None
    kernel = _apply_flashinfer(model)
    warmup = _warmup_graphs(model)
    return model, kernel, warmup


def _move_to_gpu(model: Any) -> tuple[Any, str, dict[str, Any]]:
    """CPU-snapshot path: the weights are already in memory. Move, then patch."""
    import torch

    if not torch.cuda.is_available():
        raise RuntimeError("OmniVoice is GPU-only; this container has no CUDA device")
    model.to("cuda")
    torch.cuda.synchronize()
    kernel = _apply_flashinfer(model)
    warmup = _warmup_graphs(model)
    return model, kernel, warmup


def _touch_cuda() -> None:
    import torch

    if not torch.cuda.is_available():
        raise RuntimeError("OmniVoice is GPU-only; this container has no CUDA device")
    torch.cuda.synchronize()


def _gpu_model_name() -> str:
    """The placed GPU's name, or "" when CUDA is not there to ask."""
    try:
        import torch

        if torch.cuda.is_available():
            return str(torch.cuda.get_device_name(0) or "")
    except Exception:
        return ""
    return ""


_cls_kwargs: dict[str, Any] = dict(
    image=image,
    gpu=gpu_spec(),
    cpu=4,
    memory=16384,
    timeout=CONTAINER_TIMEOUT_S,
    startup_timeout=STARTUP_TIMEOUT_S,
    min_containers=0,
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
        self.gpu_model = ""
        self._lane = _GpuLane()
        # GPU snapshot: weights, FlashInfer, and the graphs live on the GPU
        # thread that the snapshot restores. CPU snapshot: weights stay on
        # CPU here, and the plain enter moves them after restore.
        device = "cuda:0" if _GPU_SNAPSHOT else "cpu"
        _bake_snapshot_modules()
        self.model, self.kernel, warmup = self._lane.submit(
            lambda: _load_omnivoice(device),
            timeout=CONTAINER_TIMEOUT_S,
        )
        self._keep_warmup(warmup)
        try:
            self.gpu_model = self._lane.submit(_gpu_model_name, timeout=60)
        except Exception:
            self.gpu_model = ""
        self.load_s = round(time.perf_counter() - started, 3)
        self.restore_s = 0.0
        self.restore_warm_s = 0.0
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
            self.model, self.kernel, warmup = self._lane.submit(
                lambda: _move_to_gpu(self.model),
                timeout=CONTAINER_TIMEOUT_S,
            )
            self._keep_warmup(warmup)
        else:
            self._lane.submit(lambda: _touch_cuda(), timeout=60)
        warm_started = time.perf_counter()
        # CPU snapshot already warmed graphs and delivery inside `_move_to_gpu`.
        # GPU snapshot restore still needs the two tiny generates from #491.
        if _GPU_SNAPSHOT:
            try:
                self._restore_warm()
            except Exception as err:
                print(f"[omnivoice] restore warm failed: {err}", flush=True)
        self.restore_warm_s = round(time.perf_counter() - warm_started, 3)
        # The placed GPU, asked on the lane that owns CUDA. A stub lane or a
        # missing torch leaves "" rather than failing the enter.
        lane = getattr(self, "_lane", None)
        try:
            self.gpu_model = (
                lane.submit(_gpu_model_name, timeout=60)
                if lane is not None
                else _gpu_model_name()
            )
        except Exception:
            self.gpu_model = getattr(self, "gpu_model", "") or ""
        # Fresh cache after the synthetic warmup, so that clip cannot occupy
        # an LRU slot or collide with a real clone reference.
        self._prompt_cache = PromptLru()
        self.restore_s = round(time.perf_counter() - started, 3)
        print(
            f"[omnivoice] boot={self.boot} restore_s={self.restore_s} "
            f"restore_warm_s={self.restore_warm_s} "
            f"kernel={self.kernel} load_s={self.load_s}",
            flush=True,
        )

    def _modal_headers(self) -> dict[str, str]:
        """Restore time and placed GPU for the HTTP response.

        The caller subtracts the restore from its own wall clock, so Modal
        queue time is logged separately from snapshot restore.
        """
        try:
            restore_ms = int(round(self.restore_s * 1000))
        except (AttributeError, TypeError, ValueError):
            restore_ms = 0
        return {
            "x-modal-restore-ms": str(restore_ms),
            "x-modal-gpu": str(getattr(self, "gpu_model", "") or ""),
        }

    def _keep_warmup(self, warmup: dict[str, Any] | None) -> None:
        if not warmup:
            return
        self._warmup_wave = warmup["wave"]
        self._warmup_sr = int(warmup["sr"])
        self._warmup_text = str(warmup["text"])

    def _restore_warm(self) -> None:
        """Touch restored pages once, off the `{warm:true}` request path.

        Uses the waveform kept from snapshot warmup, generates the same
        `"Hello."` phrase twice, and delivers that take at the model rate.
        Does not call espeak-ng and does not write the synthetic prompt into
        `_prompt_cache`.
        """
        wave = getattr(self, "_warmup_wave", None)
        sr = getattr(self, "_warmup_sr", None)
        text = getattr(self, "_warmup_text", None)
        if wave is None or not sr or not text:
            print("[omnivoice] restore warm skipped: no kept warmup reference", flush=True)
            return

        def _warm() -> None:
            prompt = self.model.create_voice_clone_prompt(
                ref_audio=(wave, int(sr)),
                ref_text=text,
                preprocess_prompt=True,
            )
            self.model.generate(**_warmup_generate_kwargs(prompt, text))
            # Second tiny generate of the same phrase so a restored CUDA graph
            # is replayed, not only recaptured, before section 0.
            audios = self.model.generate(**_warmup_generate_kwargs(prompt, text))
            model_sr = int(self.model.sampling_rate)
            deliver_pcm(
                _restore_delivery_samples(audios[0], wave, int(sr), model_sr),
                model_sr,
                "normal",
            )

        self._lane.submit(_warm, timeout=CONTAINER_TIMEOUT_S)

    def _plan_pieces(self, text: str, prompt: Any, speed: float | None) -> list[str]:
        """Sentence-aligned pieces inside OmniVoice's coherent window.

        The window comes from the model's own duration estimate for this row,
        so the piece length follows the reference's pace rather than a
        constant typed here. A short row comes back as one piece.

        The estimate is taken *raw* (`low_threshold=None`). Upstream's default
        boost exists to keep very short utterances from being under-budgeted;
        for a planning decision it would inflate a short row's apparent length
        and split text that would have fit in one pass. The gate that stops
        upstream re-splitting a piece uses the boosted estimate instead
        (`_no_split_threshold`), because that is the value upstream compares
        against its own threshold.
        """

        ref_text = prompt.ref_text
        ref_len = int(prompt.ref_audio_tokens.size(-1))
        if not ref_text or ref_len <= 0:
            # Upstream's own fallback when the prompt has no usable reference.
            ref_text = "Nice to meet you."
            ref_len = 25
        frame_rate = self.model.audio_tokenizer.config.frame_rate
        frames = self.model.duration_estimator.estimate_duration(
            text,
            ref_text,
            ref_len,
            low_threshold=None,
        )
        seconds = frames / frame_rate if frame_rate else 0.0
        if speed and speed > 0:
            # A slower speed makes the same text longer, so fewer chars fit in
            # the window. Mirrors upstream's own division.
            seconds = seconds / speed
        if seconds <= 0:
            return [text]
        if seconds <= PIECE_MAX_S:
            # Already inside the coherent window: one pass, no joins at all.
            return [text]
        chars_per_second = len(text) / seconds
        return plan_pieces(text, chars_per_second=chars_per_second)

    def _no_split_threshold(self, pieces: list[str], prompt: Any, speed: float | None) -> float:
        """`audio_chunk_threshold` that is above every piece upstream will see.

        A fixed number cannot be trusted here. Upstream compares
        `_estimate_target_tokens(row)` against `audio_chunk_threshold *
        frame_rate`, and that estimate is relative to the reference clip — the
        same text estimates at 2.24x its wall duration on `job 252d55ad` — so a
        gate that clears one book's pieces can fall under another's. This asks
        upstream's own estimator for the longest piece in the group and sits
        one frame above it, so the gate is guaranteed not to fire.

        The formula mirrors upstream's `_estimate_target_tokens` using its
        public `duration_estimator`, rather than reaching into a private
        method that a pinned-commit bump could rename.

        This is not part of the cache identity. Any gate at or above the
        longest piece makes upstream's splitter a no-op, so every such value
        renders identical audio; only the piece window and the join change the
        take, and those are in the variant.
        """

        frame_rate = self.model.audio_tokenizer.config.frame_rate
        if not pieces or not frame_rate:
            return float(FALLBACK_THRESHOLD_FRAMES) / (frame_rate or 1)
        ref_text = prompt.ref_text
        ref_len = int(prompt.ref_audio_tokens.size(-1))
        if not ref_text or ref_len <= 0:
            ref_text = "Nice to meet you."
            ref_len = 25
        rate = speed if speed is not None and speed > 0 else 1.0
        longest = 0
        for piece in pieces:
            # Mirrors upstream's `_estimate_target_tokens` exactly, including
            # its default low-duration boost, because that is the value its
            # `get_indices` tests against the threshold. Using the unboosted
            # estimate here would understate a short piece and let it split.
            est = self.model.duration_estimator.estimate_duration(
                piece, ref_text, ref_len
            )
            if rate != 1.0:
                est = est / rate
            longest = max(longest, max(1, int(est)))
        # `int()` in upstream truncates, so add a frame before dividing.
        return (longest + 1) / frame_rate

    def _render(self, body: dict[str, Any]) -> dict[str, Any]:
        # The cap is the contract max, not how many containers the app may open.
        parsed = parse_batch_request(body, batch_max=BATCH_MAX)
        started = time.perf_counter()
        cache = getattr(self, "_prompt_cache", None)
        if cache is None:
            cache = PromptLru()
            self._prompt_cache = cache
        cache_key = prompt_cache_key(parsed["reference_audio"], parsed["reference_transcript"])

        def _speak() -> list[Any]:
            import numpy as np
            import torch

            torch.manual_seed(parsed["seed"])
            if torch.cuda.is_available():
                torch.cuda.manual_seed_all(parsed["seed"])
            prompt = cache.get(cache_key)
            if prompt is None:
                waveform, sr = _load_reference(parsed["reference_audio"])
                prompt = self.model.create_voice_clone_prompt(
                    ref_audio=(waveform, sr),
                    ref_text=parsed["reference_transcript"],
                    preprocess_prompt=True,
                )
                cache.put(cache_key, prompt)
            speed = parsed["speed"]
            # One row per piece, so a long section is several short passes
            # inside the coherent window and they render in the same call.
            piece_rows: list[tuple[str, int]] = []
            pieces_by_item: list[list[str]] = []
            for item in parsed["items"]:
                pieces = self._plan_pieces(item["text"], prompt, speed)
                pieces_by_item.append(pieces)
                for piece in pieces:
                    piece_rows.append((piece, len(pieces_by_item) - 1))

            spoken: list[Any] = []
            # `generate` takes at most BATCH_MAX rows. A long section splits
            # into more pieces than that, so they go in a few calls on this
            # same container rather than one oversized batch.
            for at in range(0, len(piece_rows), BATCH_MAX):
                group = piece_rows[at : at + BATCH_MAX]
                gen_kwargs: dict[str, Any] = {
                    "text": [piece for piece, _ in group],
                    "language": ["English"] * len(group),
                    "voice_clone_prompt": prompt,
                    "num_step": parsed["num_step"],
                    "preprocess_prompt": True,
                    "postprocess_output": False,
                    # A piece must reach us at full level: upstream's default
                    # fade/pad ramps each row to zero, and joining two ramped
                    # pieces re-creates the dip. `join_pieces` fades the
                    # row's outer edges once instead, as an 8 ms de-click.
                    "fade_duration": 0.0,
                    "pad_duration": 0.0,
                    # Our pieces are already inside the coherent window, so
                    # upstream must leave each one whole. The gate is derived
                    # from this group's own estimate, because upstream's is
                    # relative to the reference and a fixed number could let a
                    # piece through to its comma splitter and fade-to-zero join.
                    "audio_chunk_threshold": self._no_split_threshold(
                        [piece for piece, _ in group], prompt, speed
                    ),
                }
                if speed is not None:
                    gen_kwargs["speed"] = speed
                audios = self.model.generate(**gen_kwargs)
                for audio in audios:
                    if hasattr(audio, "detach"):
                        audio = audio.detach().float().cpu().numpy()
                    spoken.append(np.asarray(audio, dtype=np.float32))

            # Join each item's pieces in order. Equal-power, so the boundary
            # sums instead of ramping to zero and back.
            per_item: list[list[Any]] = [[] for _ in pieces_by_item]
            for audio, (_, item_at) in zip(spoken, piece_rows):
                per_item[item_at].append(audio)
            return [
                join_pieces(item_audio, int(self.model.sampling_rate))
                for item_audio in per_item
            ]

        audios = self._lane.submit(_speak, timeout=CONTAINER_TIMEOUT_S)
        infer_s = time.perf_counter() - started
        rows = []
        audio_s = 0.0
        for item, audio in zip(parsed["items"], audios):
            delivered = deliver_pcm(
                audio, int(self.model.sampling_rate), parsed.get("pause_style")
            )
            mp3 = delivered["mp3"]
            duration = float(delivered["duration_s"])
            audio_s += duration
            rows.append(
                {
                    "key": item["key"],
                    "audio_b64": base64.b64encode(mp3).decode("ascii"),
                    "duration_s": delivered["duration_s"],
                    "duration_ms": delivered["duration_ms"],
                    "content_type": "audio/mpeg",
                    "premastered": delivered["premastered"],
                    "pauses_capped": delivered["pauses_capped"],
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
            "edge_trim": EDGE_TRIM_ID,
            "sample_rate": int(self.model.sampling_rate),
            "infer_s": round(infer_s, 3),
            "audio_s": round(audio_s, 3),
            "items": rows,
            "premastered": all(row.get("premastered") is True for row in rows),
            "pauses_capped": all(row.get("pauses_capped") is True for row in rows),
        }

    def _preprocessed_prompt_size(
        self, waveform: Any, sr: int, transcript: str
    ) -> tuple[str, int]:
        """The text and token count that create_voice_clone_prompt with
        preprocess_prompt=True would give this audio, without encoding it.

        The estimator needs only the number of tokens, and that is the
        preprocessed length in samples over the tokenizer's hop. The whole
        sample can be minutes long, and upstream encodes it in one pass, which
        takes about 20 GB for 70 s and runs a 24 GB card out of memory. The
        steps are upstream's, in its order.
        """

        import numpy as np
        import torch
        import torchaudio
        from omnivoice.utils.audio import remove_silence
        from omnivoice.utils.text import add_punctuation

        wave = waveform.cpu().numpy() if isinstance(waveform, torch.Tensor) else waveform
        if wave.ndim == 1:
            wave = wave[np.newaxis, :]
        if wave.shape[0] > 1:
            wave = np.mean(wave, axis=0, keepdims=True)
        rate = int(self.model.sampling_rate)
        if sr != rate:
            wave = torchaudio.functional.resample(
                torch.from_numpy(wave), orig_freq=sr, new_freq=rate
            ).numpy()
        rms = float(np.sqrt(np.mean(wave**2)))
        if 0 < rms < 0.1:
            wave = wave * 0.1 / rms
        wave = remove_silence(wave, rate, mid_sil=200, lead_sil=100, trail_sil=200)
        hop = self.model.audio_tokenizer.config.hop_length
        return add_punctuation(transcript), int(wave.shape[-1]) // hop

    def _pace(self, body: dict[str, Any]) -> dict[str, Any]:
        """How fast the clone's reference clip is next to its whole sample.

        Once per clone, when its reference is built. The clip is a cut from the
        start of the sample, so its words come with fewer or more pauses than the
        sample as a whole, and the model sizes every take from that ratio. This
        asks the model's own duration estimator how long it would budget for the
        clip's words at the whole sample's pace (both preprocessed the way a
        render preprocesses its reference) and divides the clip's length by it.
        """

        parsed = parse_pace_request(body)
        clip_wave, clip_sr = _load_reference(parsed["reference_audio"])
        sample_wave, sample_sr = _load_reference(parsed["sample_audio"])
        started = time.perf_counter()
        cache = getattr(self, "_prompt_cache", None)
        if cache is None:
            cache = PromptLru()
            self._prompt_cache = cache
        # Same key and preprocess_prompt=True as `_render`, so section 0 of a
        # brand-new clone hits this prompt instead of encoding the clip again.
        cache_key = prompt_cache_key(parsed["reference_audio"], parsed["reference_transcript"])

        def _measure() -> tuple[Any, int, int, float]:
            clip = self.model.create_voice_clone_prompt(
                ref_audio=(clip_wave, clip_sr),
                ref_text=parsed["reference_transcript"],
                preprocess_prompt=True,
            )
            clip_tokens = int(clip.ref_audio_tokens.size(-1))
            sample_text, sample_tokens = self._preprocessed_prompt_size(
                sample_wave, sample_sr, parsed["sample_transcript"]
            )
            at_sample_pace = self.model.duration_estimator.estimate_duration(
                clip.ref_text,
                sample_text,
                sample_tokens,
                low_threshold=None,
            )
            return clip, clip_tokens, sample_tokens, float(at_sample_pace)

        clip, clip_tokens, sample_tokens, at_sample_pace = self._lane.submit(
            _measure, timeout=CONTAINER_TIMEOUT_S
        )
        cache.put(cache_key, clip)
        pace = pace_from_estimate(clip_tokens, at_sample_pace)
        print(
            f"[omnivoice] pace={pace:.4f} clip_tokens={clip_tokens} "
            f"sample_tokens={sample_tokens} s={time.perf_counter() - started:.2f}",
            flush=True,
        )
        return {
            "ok": True,
            "pace": round(pace, 4),
            "clip_tokens": clip_tokens,
            "sample_tokens": sample_tokens,
            "infer_s": round(time.perf_counter() - started, 3),
        }

    @modal.method()
    def render_batch(self, body: dict[str, Any]) -> dict[str, Any]:
        return self._render(body)

    @modal.method()
    def measure_pace(self, body: dict[str, Any]) -> dict[str, Any]:
        return self._pace(body)

    @modal.fastapi_endpoint(method="POST", docs=False)
    def synthesize_batch(self, body: dict, request: Request):
        from fastapi.responses import JSONResponse

        if not _token_ok(_presented_token(request.headers)):
            return JSONResponse({"ok": False, "error": "unauthorized"}, status_code=401)
        # Enter has already restored the snapshot. This returns without
        # generate, so a prewarm does not speak.
        if is_warm_request(body):
            headers = self._modal_headers()
            return JSONResponse(
                {
                    "ok": True,
                    "warm": True,
                    "boot": self.boot,
                    "kernel": self.kernel,
                    "restore_ms": int(headers["x-modal-restore-ms"]),
                    "gpu": str(getattr(self, "gpu_model", "") or ""),
                },
                headers=headers,
            )
        try:
            if is_pace_request(body):
                return JSONResponse(self._pace(body), headers=self._modal_headers())
            return JSONResponse(self._render(body), headers=self._modal_headers())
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
            "restore_warm_s": getattr(self, "restore_warm_s", 0.0),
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
            "restore_warm_s": getattr(self, "restore_warm_s", 0.0),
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
