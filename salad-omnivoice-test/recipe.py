"""The live OmniVoice recipe, minus Modal.

Mirrors `modal/omnivoice_contract.py` at commit c770788: the same sentence
piece planning inside OmniVoice's coherent window, and the same equal-power
join over 0.1 s. Stdlib only, so `python -m pytest salad-omnivoice-test` can
check the maths without torch, without a GPU, and without OmniVoice.

The numbers are duplicated here on purpose. A test asserts they match the
Modal contract, so a change there fails this file instead of silently
drifting: the Salad benchmark has to measure the recipe that is live.
"""

from __future__ import annotations

import math
import re

UPSTREAM_COMMIT = "4d5ed0f0621507e8aebd4560bde316549e85c553"
SAMPLE_RATE = 24_000

# Rows one `generate` call may carry.
BATCH_MAX = 8
BATCH_DEFAULT = 6
NUM_STEP_DEFAULT = 16
NUM_STEP_MIN = 8
NUM_STEP_MAX = 64

# The coherent window inside one row, measured in the model's own estimated
# duration. 15 s is upstream's `audio_chunk_duration`; 25 s is the ceiling for
# a single over-long sentence.
PIECE_TARGET_S = 15.0
PIECE_MAX_S = 25.0
JOIN_CROSSFADE_S = 0.1
FALLBACK_THRESHOLD_FRAMES = 75 * 60

ITEM_TEXT_MAX_CHARS = 4000
REFERENCE_MAX_BYTES = 15 * 1024 * 1024
TRANSCRIPT_MAX_CHARS = 2_000
SPEED_MIN = 0.75
SPEED_MAX = 1.0

SENTENCE_TERMINALS = ".!?…"
CLOSERS = "\"'”’)]}»"
ABBREVIATIONS = {
    "mr.", "mrs.", "ms.", "dr.", "prof.", "sr.", "jr.", "rev.", "fr.",
    "hon.", "pres.", "gov.", "capt.", "gen.", "sen.", "rep.", "col.",
    "maj.", "lt.", "cmdr.", "sgt.", "cpl.", "co.", "corp.", "inc.",
    "ltd.", "est.", "dept.", "st.", "ave.", "blvd.", "rd.", "mt.",
    "ft.", "no.", "vs.", "etc.", "approx.", "fig.", "def.",
    "jan.", "feb.", "mar.", "apr.", "jun.", "jul.", "aug.", "sep.",
    "sept.", "oct.", "nov.", "dec.", "e.g.", "i.e.",
}


class RecipeError(ValueError):
    """The body cannot be rendered. The server answers 422."""


def piece_recipe_id() -> str:
    """Only what changes the audio: the piece window and the join."""
    return f"p{PIECE_TARGET_S:g}-{PIECE_MAX_S:g}j{JOIN_CROSSFADE_S:g}"


def recipe_id(*, num_step: int, preprocess_prompt: bool) -> str:
    step = _clamp_int(num_step, NUM_STEP_DEFAULT, NUM_STEP_MIN, NUM_STEP_MAX)
    trim = "trim" if preprocess_prompt else "raw"
    return f"omnivoice-fp16-step{step}-{trim}-{piece_recipe_id()}"


def sentence_units(text: str) -> list[str]:
    """Split into sentences, keeping each one's own punctuation.

    A terminator only ends a unit when whitespace follows it, so ``Dr. King``
    and ``3.50`` stay inside their sentence, and a closing quote or bracket
    after the terminator belongs to the unit that just ended.
    """
    units: list[str] = []
    start = 0
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if ch not in SENTENCE_TERMINALS:
            i += 1
            continue
        # Consume a run of terminators ("?!" "...").
        j = i
        while j < n and text[j] in SENTENCE_TERMINALS:
            j += 1
        # A closing quote or bracket stays with the sentence.
        k = j
        while k < n and text[k] in CLOSERS:
            k += 1
        if k < n and not text[k].isspace():
            i = k
            continue
        word = _trailing_word(text[start:k])
        if word in ABBREVIATIONS:
            i = k
            continue
        units.append(text[start:k].strip())
        start = k
        i = k
    tail = text[start:].strip()
    if tail:
        units.append(tail)
    return [unit for unit in units if unit]


def _trailing_word(chunk: str) -> str:
    match = re.search(r"([A-Za-z.]+)\.$", chunk)
    return match.group(1).lower() + "." if match else ""


def split_oversized(unit: str, max_chars: int) -> list[str]:
    """Cut a single sentence that is longer than one piece.

    Tries a clause break first (comma, semicolon, colon, dash), then word
    boundaries, and only slices mid-word when one token alone is too long.
    """
    if len(unit) <= max_chars:
        return [unit]
    parts: list[str] = []
    remaining = unit
    while len(remaining) > max_chars:
        cut = -1
        for marker in (", ", "; ", ": ", " — ", " - "):
            at = remaining.rfind(marker, 0, max_chars)
            if at > cut:
                cut = at + len(marker)
        if cut <= 0:
            at = remaining.rfind(" ", 0, max_chars)
            cut = at + 1 if at > 0 else 0
        if cut <= 0:
            parts.append(remaining[:max_chars])
            remaining = remaining[max_chars:]
            continue
        parts.append(remaining[:cut].strip())
        remaining = remaining[cut:].strip()
    if remaining:
        parts.append(remaining)
    return [part for part in parts if part]


def plan_pieces(
    text: str,
    *,
    chars_per_second: float,
    target_s: float = PIECE_TARGET_S,
    max_s: float = PIECE_MAX_S,
) -> list[str]:
    """Sentence-aligned pieces inside OmniVoice's coherent window."""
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
    return max(0, int(overlap_s * sample_rate))


def crossfade_gains(count: int) -> tuple[list[float], list[float]]:
    """`(outgoing, incoming)` weights for an equal-power join."""
    if count <= 0:
        return [], []
    if count == 1:
        return [1.0], [0.0]
    step = (math.pi / 2.0) / (count - 1)
    outgoing = [math.cos(step * i) for i in range(count)]
    incoming = [math.sin(step * i) for i in range(count)]
    return outgoing, incoming


def parse_synthesize_request(body: object, *, batch_max: int = BATCH_MAX) -> dict:
    """Validate a `/synthesize` body. One reference for the whole call.

    Accepts `items` (the live contract) and the singular `text` shim, which
    becomes one item. `reference_audio_base64` or `reference_audio_wav_b64`
    name the same field; the second exists because the name is clearer in a
    curl test.
    """
    import base64
    import binascii

    if not isinstance(body, dict):
        raise RecipeError("body must be a JSON object")

    raw_b64 = body.get("reference_audio_base64")
    if raw_b64 is None:
        raw_b64 = body.get("reference_audio_wav_b64")
    if not isinstance(raw_b64, str) or not raw_b64.strip():
        raise RecipeError("reference_audio_base64 is required")
    try:
        audio = base64.b64decode(raw_b64, validate=True)
    except (binascii.Error, ValueError) as err:
        raise RecipeError("reference_audio_base64 is not valid base64") from err
    if not audio:
        raise RecipeError("reference audio is empty")
    if len(audio) > REFERENCE_MAX_BYTES:
        raise RecipeError("reference audio is over 15 MiB")

    transcript = body.get("reference_transcript")
    if not isinstance(transcript, str) or not transcript.strip():
        raise RecipeError(
            "reference_transcript is required (the prompt stores it on the clone)"
        )
    transcript = transcript.strip()
    if len(transcript) > TRANSCRIPT_MAX_CHARS:
        raise RecipeError("reference_transcript is too long")

    items = body.get("items")
    text = body.get("text")
    if items is None and isinstance(text, str) and text.strip():
        items = [{"key": "single", "text": text}]
    if not isinstance(items, list) or not items:
        raise RecipeError("items must be a non-empty list, or send one `text`")
    if len(items) > batch_max:
        raise RecipeError(f"batch is {len(items)} rows; the cap is {batch_max}")

    parsed_items: list[dict[str, str]] = []
    seen: set[str] = set()
    for item in items:
        if not isinstance(item, dict):
            raise RecipeError("each item must be an object")
        key = item.get("key")
        item_text = item.get("text")
        if not isinstance(key, str) or not key.strip():
            raise RecipeError("each item needs a key")
        if key in seen:
            raise RecipeError(f"duplicate item key {key}")
        seen.add(key)
        if not isinstance(item_text, str) or not item_text.strip():
            raise RecipeError(f"item {key} has no text")
        if len(item_text) > ITEM_TEXT_MAX_CHARS:
            raise RecipeError(
                f"item {key} is {len(item_text)} characters; the cap is "
                f"{ITEM_TEXT_MAX_CHARS}"
            )
        parsed_items.append({"key": key, "text": item_text})

    step = _clamp_int(
        _maybe_int(body.get("num_step")),
        NUM_STEP_DEFAULT,
        NUM_STEP_MIN,
        NUM_STEP_MAX,
    )
    preprocess = body.get("preprocess_prompt") is True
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


def _parse_speed(raw: object) -> float:
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise RecipeError("speed must be a number")
    value = float(raw)
    if value != value or value in (float("inf"), float("-inf")):
        raise RecipeError("speed must be a number")
    return max(SPEED_MIN, min(SPEED_MAX, value))


def _maybe_int(raw: object) -> int | None:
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
