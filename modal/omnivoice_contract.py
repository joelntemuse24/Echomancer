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
import re
from typing import Any

APP_NAME_DEFAULT = "echomancer-omnivoice"

# Pinned so a later upstream commit cannot change a book's voice without a
# deliberate image bump. The worker image installs this exact revision.
UPSTREAM_COMMIT = "4d5ed0f0621507e8aebd4560bde316549e85c553"

# Cheapest GPU that still fits fp16 OmniVoice with a small batch. L4 (24 GB)
# over A10G. T4 is cheaper and is not the requested class. H100 is not used.
GPU_CHOICES = ("L4", "A10G", "A10")
GPU_DEFAULT = "L4"
# Modal tries these in order when `OMNIVOICE_GPU` is unset: an A10 can start
# while the L4 queue is congested instead of waiting behind it.
GPU_FALLBACK_DEFAULT = ("L4", "A10")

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
OPENING_SECTION_CHARS = 300
# Section 1 still renders alone. Keep it inside section 0's ~15 s window.
SECOND_SECTION_CHARS = 700
ITEM_TEXT_MAX_CHARS = 4000

REFERENCE_MAX_BYTES = 15 * 1024 * 1024
TRANSCRIPT_MAX_CHARS = 2_000

SAMPLE_RATE = 24_000

# Long-form coherence window inside one row.
#
# Upstream renders a long row as several short passes, and the evidence says
# that is required, not incidental: on `job 252d55ad` section 1 (2,482 chars,
# ~172 s) upstream's chunking measured **0.981** Whisper similarity to the
# source, and the same payload and seed rendered as one 172 s pass measured
# **0.013** — repetitive nonsense, no real pauses. So a row longer than the
# coherent window must be rendered as several short passes.
#
# Upstream does that itself, but two things in its splitter are wrong for a
# book. `chunk_text_punctuation` treats `.,;:!?` — commas included — as split
# points, so pieces break mid-sentence. And `cross_fade_chunks` ramps each
# piece's tail to **zero**, inserts 0.1 s of digital zeros (`silence/3` of its
# 0.3 s default), then ramps back in: the 0.09–0.12 s / −180 dB dip a
# listener hears as a seam, 11–14 times per section.
#
# This worker therefore splits the text itself, at **sentence** boundaries,
# into pieces inside the coherent window, renders them as extra rows of the
# same `generate`, and joins them with an equal-power crossfade (a sum, never
# a fade to zero).
#
# 15 s is upstream's own `audio_chunk_duration` default — the chunk target its
# splitter used in the 0.981 run — so this window is kept exactly, not widened
# (widening it is what produced 0.013). Only the split point (sentence, not
# comma) and the join (equal-power, not fade-to-zero) change.
# `PIECE_MAX_S` bounds a single over-long sentence.
#
# The window is measured in the **model's own estimated duration**, not wall
# clock. `plan_pieces` is fed `chars_per_second = len(text) / estimate(text)`,
# so `target_s * rate` is the same character count upstream derives from
# `audio_chunk_duration * frame_rate / avg_tokens_per_char`. That is
# deliberate: it reproduces the width of the run that scored 0.981, and only
# changes where the cut lands and how the pieces are rejoined.
PIECE_TARGET_S = 15.0
# Hard ceiling for one piece. A piece past this is where coherence starts to
# go, so an over-long single sentence is cut further.
PIECE_MAX_S = 25.0

# Upstream's own gate, `audio_chunk_threshold`, is not set here as a constant.
# It compares `_estimate_target_tokens(row)` against `threshold*frame_rate`,
# and that estimate scales with the reference clip — the same 15 s of speech
# estimates differently for two clones (2.24x the wall duration on
# `job 252d55ad`). A fixed number could therefore clear one book's pieces and
# still re-split another's, bringing the comma split and the fade-to-zero join
# back. `_no_split_threshold` in the worker asks upstream's estimator for the
# longest piece in the group and sits one frame above it, so the gate is
# guaranteed not to fire.
#
# It is deliberately not part of the cache identity: every gate at or above the
# longest piece makes upstream's splitter a no-op, so those values all render
# identical audio. Only the piece window and the join change the take.

# Fallback gate, in frames, for the degenerate case where no estimate can be
# made (an empty piece list). Upstream's `int(threshold * frame_rate)` then has
# to clear any realistic row.
FALLBACK_THRESHOLD_FRAMES = 75 * 60

# The HTTP handler is not cancelled when the worker's fetch aborts. This is
# the cap on a running GPU call, in seconds. The TypeScript client waits at
# least this long, so it does not abandon a call Modal is still rendering.
CONTAINER_TIMEOUT_S = 600

# Optional per-call pace. Absent leaves the model default. A number only
# ever slows: 0.75 through 1.0. The app sends the clone's measured pace
# (see pace_from_estimate) or a slower narration speed the user chose.
SPEED_MIN = 0.75
SPEED_MAX = 1.0

# A hung memory-snapshot restore is killed here so Modal retries it on a
# new container. Healthy restores are about 20–30s. 90s is above that and
# below the old 180s hang. This is not the function timeout, and it does
# not change min_containers or hold a second GPU: Modal replaces the one
# that did not finish starting.
STARTUP_TIMEOUT_S = 90

# Cache identity. fp16, the decode step count, the upstream reference trim
# (always on, so the id names it "trim"), and the edge trim. Nothing else: a
# git SHA would throw away paid audio on a comment-only deploy.
# `-edge55` is the −55 dB edge gate with the 50 ms lead and 200 ms release.
EDGE_TRIM_ID = "edge55"


def piece_recipe_id() -> str:
    """The piece/join recipe, readable on purpose (mirror of the TS variant).

    Only what changes the audio: the piece window, the join, and the trailing
    tail trim. The upstream gate is derived per call and is not identity (see
    `FALLBACK_THRESHOLD_FRAMES`).
    """

    # `-t` is the tail trim. A take rendered before it is not the take this
    # container produces, so it must never be served under the new key.
    return f"p{PIECE_TARGET_S:g}-{PIECE_MAX_S:g}j{JOIN_CROSSFADE_S:g}-t"


def recipe_id(*, num_step: int) -> str:
    step = _clamp_int(num_step, NUM_STEP_DEFAULT, NUM_STEP_MIN, NUM_STEP_MAX)
    return f"omnivoice-fp16-step{step}-trim-{piece_recipe_id()}-{EDGE_TRIM_ID}"


class OmniVoiceRequestError(ValueError):
    """The body cannot be rendered. The container answers 422."""


def gpu_name(env: dict[str, str] | None = None) -> str:
    import os

    raw = str((env if env is not None else os.environ).get("OMNIVOICE_GPU", GPU_DEFAULT)).strip()
    if raw not in GPU_CHOICES:
        return GPU_DEFAULT
    return raw


def gpu_spec(env: dict[str, str] | None = None) -> str | list[str]:
    """The GPU argument for the Modal class.

    Unset or empty means the fallback list, so Modal can place on A10 when
    L4 is congested. A comma list keeps its valid choices in order (deduped);
    a single valid choice stays a single string, for older deploys that pin
    one GPU.
    """

    import os

    raw = str((env if env is not None else os.environ).get("OMNIVOICE_GPU", "")).strip()
    if not raw:
        return list(GPU_FALLBACK_DEFAULT)
    if "," in raw:
        choices: list[str] = []
        for part in raw.split(","):
            choice = part.strip()
            if choice in GPU_CHOICES and choice not in choices:
                choices.append(choice)
        return choices if choices else list(GPU_FALLBACK_DEFAULT)
    if raw in GPU_CHOICES:
        return raw
    return list(GPU_FALLBACK_DEFAULT)


# Overlap used to join two rendered pieces. Upstream's `cross_fade_chunks`
# already spends 0.1 s at each boundary (`silence_duration / 3` of its 0.3 s
# default), but it spends it on a ramp to digital zero plus 0.1 s of zeros.
# The same 0.1 s window is used here as an **equal-power crossfade**: the
# outgoing tail and incoming head are summed, so the join never reaches zero
# and never inserts silence. No new window length is invented.
JOIN_CROSSFADE_S = 0.1

# Trailing-tail trim before a join.
#
# A rendered piece does not end where the speaker stopped: it hangs 0.3-0.45 s
# of breath 4-8 dB under the speech after the last word, behind a short level
# dip. Sentence ends *inside* a piece decay to silence in under 0.1 s, so this
# tail is the piece's, and a 0.1 s crossfade cannot cover it — a listener hears
# it as breath at roughly two joins in three. `trim_trailing_tail` measures the
# piece (speech level = 90th percentile frame RMS) and cuts back to speech end
# plus one crossfade window.
#
# These are measurement windows, not new processing: the window and the dip
# that must exist before a tail is recognised. The gate is the bottom of the
# measured 4-8 dB tail. A shallower ending is the word, not this breath, and
# is returned unchanged.
TAIL_FRAME_S = 0.02
TAIL_MAX_S = 0.5
MIN_TAIL_DIP_DB = 4.0
MIN_TAIL_DIP_S = 0.02

# Upstream treats these as sentence ends. Commas are deliberately absent:
# `chunk_text_punctuation` splits on them, which is what broke pieces
# mid-sentence.
SENTENCE_TERMINALS = ".!?…"
CLOSERS = "\"'”’)]}»"

# Titles whose trailing period is not a sentence end.
ABBREVIATIONS = {
    "mr.", "mrs.", "ms.", "dr.", "prof.", "sr.", "jr.", "rev.", "fr.",
    "hon.", "pres.", "gov.", "capt.", "gen.", "sen.", "rep.", "col.",
    "maj.", "lt.", "cmdr.", "sgt.", "cpl.", "co.", "corp.", "inc.",
    "ltd.", "est.", "dept.", "st.", "ave.", "blvd.", "rd.", "mt.",
    "ft.", "no.", "vs.", "etc.", "approx.", "fig.", "def.",
    "jan.", "feb.", "mar.", "apr.", "jun.", "jul.", "aug.", "sep.",
    "sept.", "oct.", "nov.", "dec.", "e.g.", "i.e.",
}


def sentence_units(text: str) -> list[str]:
    """Split into sentences, keeping each one's own punctuation.

    A terminator only ends a unit when what follows is whitespace, so
    ``Dr. King`` and ``3.50`` stay inside their sentence, and a closing quote
    or bracket after the mark travels with the sentence.
    """

    units: list[str] = []
    start = 0
    i = 0
    n = len(text)
    while i < n:
        char = text[i]
        if char not in SENTENCE_TERMINALS:
            i += 1
            continue
        # Absorb a run of terminators plus closing marks ("...", `?"`).
        end = i + 1
        while end < n and text[end] in SENTENCE_TERMINALS:
            end += 1
        while end < n and text[end] in CLOSERS:
            end += 1
        if end < n and not text[end].isspace():
            i = end
            continue
        candidate = text[start:end].strip()
        last = candidate.split()[-1].lower() if candidate.split() else ""
        if char == "." and last in ABBREVIATIONS:
            i = end
            continue
        if candidate:
            units.append(candidate)
        start = end
        i = end
    tail = text[start:].strip()
    if tail:
        units.append(tail)
    return units


def split_oversized(unit: str, max_chars: int) -> list[str]:
    """Cut one over-long sentence at a clause, then a word, then a raw slice."""

    if len(unit) <= max_chars:
        return [unit]
    for pattern in (r"(?<=[,;:])\s+", r"\s+"):
        parts: list[str] = []
        current = ""
        for word in re.split(pattern, unit):
            candidate = f"{current} {word}".strip() if current else word
            if len(candidate) <= max_chars:
                current = candidate
                continue
            if current:
                parts.append(current)
            current = word
        if current:
            parts.append(current)
        if all(len(part) <= max_chars for part in parts):
            return parts
    # A single token longer than the cap: slice it so the row still fits.
    return [unit[i : i + max_chars] for i in range(0, len(unit), max_chars)]


def plan_pieces(
    text: str,
    *,
    chars_per_second: float,
    target_s: float = PIECE_TARGET_S,
    max_s: float = PIECE_MAX_S,
) -> list[str]:
    """Sentence-aligned pieces inside OmniVoice's coherent window.

    `chars_per_second` comes from the model's own duration estimate for this
    row, so the window follows the reference's pace rather than a constant
    typed here. Pieces are packed up to `target_s` of audio and never exceed
    `max_s`; a single sentence that long is cut further by
    `split_oversized`. Text that is already short comes back as one piece, so
    a short row is unchanged.
    """

    body = text.strip()
    if not body:
        return []
    rate = chars_per_second if chars_per_second > 0 else 0.0
    if rate <= 0:
        return [body]
    target_chars = max(1, int(target_s * rate))
    max_chars = max(1, int(max_s * rate))
    pieces: list[str] = []
    current = ""
    for unit in sentence_units(body):
        for part in split_oversized(unit, max_chars):
            candidate = f"{current} {part}".strip() if current else part
            if len(candidate) <= target_chars:
                current = candidate
                continue
            if current:
                pieces.append(current)
            current = part
    if current:
        pieces.append(current)
    return pieces


def crossfade_samples(sample_rate: int, overlap_s: float = JOIN_CROSSFADE_S) -> int:
    """Samples of equal-power overlap used to join two pieces."""

    return max(0, int(overlap_s * sample_rate))


def crossfade_gains(count: int) -> tuple[list[float], list[float]]:
    """`(outgoing, incoming)` weights for an equal-power join of `count` samples.

    `cos`/`sin` over a quarter turn, so `out**2 + in**2 == 1` at every sample:
    the join holds constant power instead of dipping. Upstream ramps the
    outgoing tail linearly to **zero** and then inserts digital zeros, which
    is the −180 dB dip; here the outgoing gain never has to reach zero across
    a gap, because the incoming piece starts at the same instant.

    Stdlib only so `pytest modal` can check the curve without numpy.
    """

    import math

    if count <= 0:
        return [], []
    if count == 1:
        return [1.0], [0.0]
    step = (math.pi / 2.0) / (count - 1)
    outgoing = [math.cos(step * i) for i in range(count)]
    incoming = [math.sin(step * i) for i in range(count)]
    return outgoing, incoming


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


def _audio_field(body: dict[str, Any], field: str, label: str) -> bytes:
    raw = body.get(field)
    if not isinstance(raw, str) or not raw.strip():
        raise OmniVoiceRequestError(f"{field} is required")
    try:
        audio = base64.b64decode(raw, validate=True)
    except (binascii.Error, ValueError) as err:
        raise OmniVoiceRequestError(f"{field} is not valid base64") from err
    if not audio:
        raise OmniVoiceRequestError(f"{label} audio is empty")
    if len(audio) > REFERENCE_MAX_BYTES:
        raise OmniVoiceRequestError(f"{label} audio is over 15 MiB")
    return audio


def is_pace_request(body: Any) -> bool:
    """The once-per-clone pace measurement. It carries no items to speak."""

    return isinstance(body, dict) and body.get("pace") is True and not body.get("items")


def parse_pace_request(body: Any) -> dict[str, Any]:
    """The reference clip and the whole sample it was cut from, each with its words."""

    if not isinstance(body, dict):
        raise OmniVoiceRequestError("body must be a JSON object")
    clip = _audio_field(body, "reference_audio_base64", "reference")
    sample = _audio_field(body, "sample_audio_base64", "sample")
    texts: dict[str, str] = {}
    for field in ("reference_transcript", "sample_transcript"):
        text = body.get(field)
        if not isinstance(text, str) or not text.strip():
            raise OmniVoiceRequestError(f"{field} is required")
        texts[field] = text.strip()
    if len(texts["reference_transcript"]) > TRANSCRIPT_MAX_CHARS:
        raise OmniVoiceRequestError("reference_transcript is too long")
    return {
        "reference_audio": clip,
        "reference_transcript": texts["reference_transcript"],
        "sample_audio": sample,
        "sample_transcript": texts["sample_transcript"],
    }


def pace_from_estimate(clip_tokens: int, clip_words_at_sample_pace: float) -> float:
    """How the clone's own pace compares with the pace of its whole sample.

    `clip_words_at_sample_pace` is the model's duration estimate (in tokens)
    for the clip's own words using the whole sample as the reference. The clip
    is `clip_tokens` long. A clip with fewer pauses per word than its sample
    reads as a faster speaker, so the ratio is below 1 and slows the output to
    the sample's pace. It is a ratio of two of the model's own estimates, with
    no rate typed here, and it does not depend on the text being spoken. The
    request range 0.75–1.0 is the only bound, as for any other speed.
    """

    if not (clip_tokens > 0) or not (clip_words_at_sample_pace > 0):
        return SPEED_MAX
    return _parse_speed(clip_tokens / clip_words_at_sample_pace)


def parse_batch_request(body: Any, *, batch_max: int = BATCH_MAX) -> dict[str, Any]:
    """Validate a synthesize body. Returns the fields the GPU call needs.

    One reference for the whole call. Rows from two books must not share it.
    """

    if not isinstance(body, dict):
        raise OmniVoiceRequestError("body must be a JSON object")
    audio = _audio_field(body, "reference_audio_base64", "reference")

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
    seed = body.get("seed")
    seed_int = int(seed) if isinstance(seed, int) and not isinstance(seed, bool) else 0
    speed = _parse_speed(body.get("speed")) if "speed" in body else None
    pause_raw = body.get("pause_style", body.get("pauseStyle"))
    pause_style = "sparse" if pause_raw == "sparse" else "normal"

    return {
        "reference_audio": audio,
        "reference_transcript": transcript,
        "items": parsed_items,
        "num_step": step,
        "seed": seed_int & 0x7FFFFFFF,
        "speed": speed,
        "recipe": recipe_id(num_step=step),
        "pause_style": pause_style,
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
