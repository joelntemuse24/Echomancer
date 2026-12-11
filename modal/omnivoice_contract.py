"""Request rules for the OmniVoice clone app.

Stdlib only, so `python3 -m pytest modal/test_omnivoice_contract.py` can run
without a GPU, without the OmniVoice package, and without talking to Modal.

The app is GPU-only. There is no CPU backend. `OMNIVOICE_BACKEND=cpu` is not
a path: the fleet is one L4 (or A10G) class that scales to zero.

Upstream is k2-fsa/OmniVoice at commit 4d5ed0f (2026-11-20). A batch is one
`OmniVoice.generate` call over several sentences or sections that share one
reference, which is the same shape as `omnivoice-infer-batch`. The image
installs flashinfer-python 0.7.6 against torch 2.8 CUDA 12.9 and applies it
before the first call. A missing package stays on PyTorch.
"""

from __future__ import annotations

import base64
import binascii
from typing import Any

APP_NAME_DEFAULT = "echomancer-omnivoice"

# Pinned so a later upstream commit cannot change a book's voice without a
# deliberate image bump. The worker image installs this exact revision.
UPSTREAM_COMMIT = "4d5ed0f0621507e8aebd4560bde316549e85c553"

# Cheapest GPU that still fits fp16 OmniVoice with a small batch. L4 (24 GB)
# over A10G. T4 is cheaper and is not the requested class. H100 is not used.
GPU_CHOICES = ("L4", "A10G")
GPU_DEFAULT = "L4"

# Modest fleet. A plain deploy must not open a large pool. min_containers
# stays 0 in the class decorator; this number is only the ceiling.
MAX_CONTAINERS_DEFAULT = 2
MAX_CONTAINERS_MIN = 1
MAX_CONTAINERS_MAX = 4

# The GPU is off at most 10s after the last call. Modal's own floor is 2s;
# an env override cannot sit above 10.
SCALEDOWN_DEFAULT_S = 10
SCALEDOWN_MIN_S = 2
SCALEDOWN_MAX_S = 10

# One HTTP call, several sentences or sections, packed into one generate.
# Six is the L4 default: a page of short sections stays under 24 GB. Eight
# is the hard cap so a long row cannot open a wide batch on that GPU.
#
# This is the container's capacity, not the app's policy: the caller decides
# how many rows to send (`omnivoiceBatchRows`, default `BATCH_DEFAULT`), and
# `_render` rejects anything past `BATCH_MAX`. Rows are decoded together in
# one packed forward, so six rows cost one call instead of six — the parallel
# path a per-section POST loop was paying for one at a time.
#
# Wall time is bounded by numbers already measured on this app, not by a new
# rate constant. A warm OmniVoice section took 12.9–15.0 s (`job 252d55ad`),
# so a full page of 6 is at worst ~90 s of compute inside the 600 s
# `CONTAINER_TIMEOUT_S`, and a call that still overruns the client wait parks
# the book (`OmniVoiceColdError` `timedOut`) instead of failing it.
BATCH_DEFAULT = 6
BATCH_MAX = 8

# Upstream's faster setting. 32 is the paper default; 16 is the documented
# speed option and is what a cheap book uses until a staging listen says
# otherwise.
NUM_STEP_DEFAULT = 16
NUM_STEP_MIN = 8
NUM_STEP_MAX = 64

# Section packing on the worker, mirrored here so a test can see the cap the
# container will accept. Opening stays short so first audio is one row.
SECTION_CHARS_DEFAULT = 2500
SECTION_CHARS_MIN = 800
SECTION_CHARS_MAX = 4000
OPENING_SECTION_CHARS = 1000
ITEM_TEXT_MAX_CHARS = 4000

REFERENCE_MAX_BYTES = 15 * 1024 * 1024
TRANSCRIPT_MAX_CHARS = 2_000

SAMPLE_RATE = 24_000

# Long-form sub-splitting inside one row.
#
# Upstream splits a row into `audio_chunk_duration` (15 s) pieces and stitches
# them through `cross_fade_chunks` once the row's estimated duration passes
# `audio_chunk_threshold` (30 s). `cross_fade_chunks` inserts `silence/3` of
# digital silence plus a fade on each side of every cut — the 0.09–0.12 s
# drop-out and the delivery reset a listener hears mid-section (job 252d55ad
# had 11–14 of them in every section).
#
# A row is already packed to what one `generate` can speak: at most
# `ITEM_TEXT_MAX_CHARS` (4,000) characters, which at the slowest measured
# narration rate this repo uses for budgeting (13 chars/s, `modal/s2_contract.py`)
# is ~308 s of audio. A threshold above that cannot trigger, so this row is
# always one piece. 1000 s is upstream's own `examples/run_eval.sh` value for
# "do not sub-split"; it is a disable switch, not a measured target.
CHUNK_THRESHOLD_S = 1000.0

# The HTTP handler is not cancelled when the worker's fetch aborts. This is
# the cap on a running GPU call, in seconds. The TypeScript client waits at
# least this long, so it does not abandon a call Modal is still rendering.
CONTAINER_TIMEOUT_S = 600

# Optional per-call pace. Absent leaves the model default. A number only
# ever slows: 0.75 through 1.0. The app sends the saved narration speed
# and may lower it when the reference itself is faster than about 165 wpm.
SPEED_MIN = 0.75
SPEED_MAX = 1.0

# A hung memory-snapshot restore is killed here so Modal retries it on a
# new container. Healthy restores are about 20–30s. 90s is above that and
# below the old 180s hang. This is not the function timeout, and it does
# not change min_containers or hold a second GPU: Modal replaces the one
# that did not finish starting.
STARTUP_TIMEOUT_S = 90

# Cache identity. fp16, the decode step count, and whether the single
# upstream reference trim is on. Nothing else: a git SHA would throw away
# paid audio on a comment-only deploy. `raw` means preprocess_prompt is off.
def recipe_id(*, num_step: int, preprocess_prompt: bool) -> str:
    step = _clamp_int(num_step, NUM_STEP_DEFAULT, NUM_STEP_MIN, NUM_STEP_MAX)
    trim = "trim" if preprocess_prompt else "raw"
    return f"omnivoice-fp16-step{step}-{trim}"


class OmniVoiceRequestError(ValueError):
    """The body cannot be rendered. The container answers 422."""


def gpu_name(env: dict[str, str] | None = None) -> str:
    import os

    raw = str((env if env is not None else os.environ).get("OMNIVOICE_GPU", GPU_DEFAULT)).strip()
    if raw not in GPU_CHOICES:
        return GPU_DEFAULT
    return raw


def max_containers(env: dict[str, str] | None = None) -> int:
    import os

    source = env if env is not None else os.environ
    return _clamp_int(
        _maybe_int(source.get("OMNIVOICE_MAX_CONTAINERS")),
        MAX_CONTAINERS_DEFAULT,
        MAX_CONTAINERS_MIN,
        MAX_CONTAINERS_MAX,
    )


def scaledown_seconds(env: dict[str, str] | None = None) -> int:
    import os

    source = env if env is not None else os.environ
    return _clamp_int(
        _maybe_int(source.get("OMNIVOICE_SCALEDOWN_SECONDS")),
        SCALEDOWN_DEFAULT_S,
        SCALEDOWN_MIN_S,
        SCALEDOWN_MAX_S,
    )


def batch_limit(env: dict[str, str] | None = None) -> int:
    """Rows one call may carry.

    The caller decides how many sections to send (the app's
    `omnivoiceBatchRows`); the container accepts up to this many. It is
    `BATCH_MAX` and not 1: the app renders a page of sections in one
    `generate` instead of one serial POST per section, and one input per
    container is still what `@modal.concurrent(max_inputs=1)` enforces.
    """

    del env
    return BATCH_MAX


def num_step(env: dict[str, str] | None = None) -> int:
    import os

    source = env if env is not None else os.environ
    return _clamp_int(
        _maybe_int(source.get("OMNIVOICE_NUM_STEP")),
        NUM_STEP_DEFAULT,
        NUM_STEP_MIN,
        NUM_STEP_MAX,
    )


def preprocess_prompt(env: dict[str, str] | None = None) -> bool:
    """The one optional reference trim (upstream silence removal).

    Off unless `OMNIVOICE_PREPROCESS=1`. There is no second correction stacked
    on top of it, and output fade/pad stays off so the app's mastering pass
    is the only loudness chain.
    """

    import os

    source = env if env is not None else os.environ
    return str(source.get("OMNIVOICE_PREPROCESS", "")).strip() == "1"


def section_chars(env: dict[str, str] | None = None) -> int:
    import os

    source = env if env is not None else os.environ
    return _clamp_int(
        _maybe_int(source.get("OMNIVOICE_SECTION_CHARS")),
        SECTION_CHARS_DEFAULT,
        SECTION_CHARS_MIN,
        SECTION_CHARS_MAX,
    )


def is_warm_request(body: Any) -> bool:
    """A prewarm. It must not carry a reference or any text to speak.

    The container still runs ``enter`` (snapshot restore and the model
    load) before the handler. The handler returns without ``generate``.
    """

    if not isinstance(body, dict) or body.get("warm") is not True:
        return False
    if body.get("items") or body.get("reference_audio_base64"):
        return False
    return True


def parse_batch_request(body: Any, *, batch_max: int = BATCH_MAX) -> dict[str, Any]:
    """Validate a synthesize body. Returns the fields the GPU call needs.

    One reference for the whole call. Rows from two books must not share it.
    """

    if not isinstance(body, dict):
        raise OmniVoiceRequestError("body must be a JSON object")
    audio_b64 = body.get("reference_audio_base64")
    if not isinstance(audio_b64, str) or not audio_b64.strip():
        raise OmniVoiceRequestError("reference_audio_base64 is required")
    try:
        audio = base64.b64decode(audio_b64, validate=True)
    except (binascii.Error, ValueError) as err:
        raise OmniVoiceRequestError("reference_audio_base64 is not valid base64") from err
    if not audio:
        raise OmniVoiceRequestError("reference audio is empty")
    if len(audio) > REFERENCE_MAX_BYTES:
        raise OmniVoiceRequestError("reference audio is over 15 MiB")

    transcript = body.get("reference_transcript")
    if not isinstance(transcript, str) or not transcript.strip():
        raise OmniVoiceRequestError(
            "reference_transcript is required (the worker stores it on the clone)"
        )
    transcript = transcript.strip()
    if len(transcript) > TRANSCRIPT_MAX_CHARS:
        raise OmniVoiceRequestError("reference_transcript is too long")

    items = body.get("items")
    if not isinstance(items, list) or not items:
        raise OmniVoiceRequestError("items must be a non-empty list")
    if len(items) > batch_max:
        raise OmniVoiceRequestError(f"batch is {len(items)} rows; the cap is {batch_max}")

    parsed_items: list[dict[str, str]] = []
    seen: set[str] = set()
    for item in items:
        if not isinstance(item, dict):
            raise OmniVoiceRequestError("each item must be an object")
        key = item.get("key")
        text = item.get("text")
        if not isinstance(key, str) or not key.strip():
            raise OmniVoiceRequestError("each item needs a key")
        if key in seen:
            raise OmniVoiceRequestError(f"duplicate item key {key}")
        seen.add(key)
        if not isinstance(text, str) or not text.strip():
            raise OmniVoiceRequestError(f"item {key} has no text")
        if len(text) > ITEM_TEXT_MAX_CHARS:
            raise OmniVoiceRequestError(
                f"item {key} is {len(text)} characters; the cap is {ITEM_TEXT_MAX_CHARS}"
            )
        parsed_items.append({"key": key, "text": text})

    step = _clamp_int(
        _maybe_int(body.get("num_step")),
        NUM_STEP_DEFAULT,
        NUM_STEP_MIN,
        NUM_STEP_MAX,
    )
    # The request wins over the container env so the worker's cache key and
    # the audio that was rendered stay the same recipe.
    if "preprocess_prompt" in body:
        preprocess = body.get("preprocess_prompt") is True
    else:
        preprocess = False
    seed = body.get("seed")
    seed_int = int(seed) if isinstance(seed, int) and not isinstance(seed, bool) else 0
    speed = _parse_speed(body.get("speed")) if "speed" in body else None

    return {
        "reference_audio": audio,
        "reference_transcript": transcript,
        "items": parsed_items,
        "num_step": step,
        "preprocess_prompt": preprocess,
        "seed": seed_int & 0x7FFFFFFF,
        "speed": speed,
        "recipe": recipe_id(num_step=step, preprocess_prompt=preprocess),
    }


def _parse_speed(raw: Any) -> float:
    """A pace multiplier. Only slows, and only inside 0.75–1.0."""

    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise OmniVoiceRequestError("speed must be a number")
    value = float(raw)
    if value != value or value == float("inf") or value == float("-inf"):
        raise OmniVoiceRequestError("speed must be a number")
    if value < SPEED_MIN:
        return SPEED_MIN
    if value > SPEED_MAX:
        return SPEED_MAX
    return value


def _maybe_int(raw: Any) -> int | None:
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, int):
        return raw
    text = str(raw).strip()
    if not text:
        return None
    try:
        return int(text)
    except ValueError:
        return None


def _clamp_int(value: int | None, fallback: int, low: int, high: int) -> int:
    chosen = fallback if value is None or value <= 0 else value
    return max(low, min(high, chosen))
