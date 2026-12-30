"""Fujisaki prosody inside one Kokoro forward.

The contour follows TGSpeechBox ``pitch_fujisaki.cpp`` and the DSP filters in
``pitchModel.h``: exponential declination, one phrase command, accent pulses,
and the clause multipliers from the English packs. Amplitudes are the A/B
preset Joel picked (``phraseAmp`` 0.24, primary 0.24, secondary 0.12,
declination 0.0003/ms, inflection scale 0.56, phrase peak ~193 ms, accent
attack ~46 ms, accent pulse ~340 ms, monosyllable pulse 0.7).

The edit lands on the F0 and ``pred_dur`` tensors before the decoder. There
is no waveform pitch shift. Yes/no questions rise on the last voiced vowel,
not on a voiceless coda such as the ``/p/`` in ``stop``. wh-questions keep
the statement fall.

Fujisaki is Arthur-only in production: Drew stays on Prosody G and Heart
and Walter render the stock forward on every fleet, whatever request field
arrives. ``KOKORO_FUJISAKI=0`` is Arthur's rollback to the Track 8 / G path.
"""

from __future__ import annotations

import hashlib
import math
import os
from typing import Mapping, Sequence

from prosody_rules import _split_sentences

# Proof value. The take-home cache suffix and ``x-kokoro-prosody`` use this
# same id, so a container that did not run this forward cannot fill the key.
FUJISAKI_ID = "fujisaki-v1"
FUJISAKI_CACHE_SUFFIX = "-fujisaki1"

# A/B preset, matching TGSpeechBox defaults named in Tuning.md.
PHRASE_AMP = 0.24
PRIMARY_ACCENT_AMP = 0.24
SECONDARY_ACCENT_AMP = 0.12
DECLINATION_RATE = 0.0003
INFLECTION_SCALE = 0.56
REF_PHRASE_MS = 1500.0
PHRASE_PEAK_MS = 193.0
ACCENT_ATTACK_MS = 46.0
ACCENT_PULSE_MS = 340.0
MONO_ACCENT_SCALE = 0.7
PITCH_CURVE_EXPONENT = 1.4
COMPOUND_DECLIN_STEP = 0.05

# Clause multipliers: phrase, accent, declination, base pitch, final rise, final drop.
CLAUSE = {
    ".": (1.0, 1.0, 1.0, 1.0, 0.0, 0.0),
    "?": (0.3, 1.3, 0.15, 1.18, 2.5, 0.0),
    "!": (2.5, 1.8, 2.5, 1.15, 0.0, 0.12),
    ",": (0.5, 1.0, 0.4, 1.04, 0.0, 0.0),
}
QUESTION_FINAL_VOWEL = 1.25
STATEMENT_FINAL_VOWEL = 0.85

# Kokoro predictor frame. arthur.py records 600 samples at 24 kHz.
# F0 is two frames per duration frame, so 80 Hz. A 160 Hz clock would
# stretch every TGSpeechBox filter to twice its real time.
FRAME_MS = 25.0
FPS_F0 = 80.0
# Voiced floor for the yes/no rise and the exclamation hold. 50 Hz sits
# above unvoiced noise and below a male phrase end. Drew's median is about
# 107 Hz, so a 110 Hz gate skipped his audible ending and rewrote an
# earlier frame. Heart's stop release falls from about 140 Hz to 99 Hz;
# that cliff is dropped separately, because 99 Hz is still above this floor.
VOICED_FLOOR_HZ = 50.0
# Heart "stop" drops about 6 st in one step (140 Hz to 99 Hz). A male
# decline moves a fraction of a semitone per frame, down through 75–90 Hz.
RELEASE_DROP_ST = 4.0

# Gentle phrase-final lengthening. en-us nucleus scale 1.22 on a short vowel
# is about this window; the cap keeps a long vowel from dragging.
PHRASE_FINAL_MIN_MS = 40.0
PHRASE_FINAL_MAX_MS = 75.0

# Paragraph pause sits this far above the voice's own full-stop pause.
# 100 ms is four predictor frames, the margin the A/B paragraph tier lost
# when a short period was scaled without a floor.
PARAGRAPH_MARGIN_MS = 100.0

# Seeded duration jitter. 0.04 keeps about 95% of draws inside ±8%.
JITTER_SIGMA = 0.04
JITTER_LIMIT = 0.10

# Peak clamp. The A/B widened Arthur's 5th–95th range by 3.0 st and Drew's
# by 2.2 st. Six semitones of edit leaves the Fujisaki shape and stops a
# spike past that measured jump.
MAX_SHIFT_ST = 6.0

_VOWELS = set("ɑɐɒæɛɜɪiɔʊuʌəᵻɨøyʏeoaAIOQWYiuɛɪʊ")
_WH = frozenset({"what", "who", "whom", "whose", "which", "where", "when", "why", "how"})
_OFF = frozenset({"0", "false", "off", "no"})


def fujisaki_enabled(env: Mapping[str, str] | None = None) -> bool:
    """On unless ``KOKORO_FUJISAKI`` is an explicit off value."""
    source = os.environ if env is None else env
    raw = str(source.get("KOKORO_FUJISAKI", "")).strip().lower()
    return raw not in _OFF


def sentence_kind(text: str) -> str:
    """stmt, excl, qyn, or qwh. A wh-question falls like a statement."""
    stripped = text.strip().strip("\"“”'")
    if stripped.endswith("!"):
        return "excl"
    if stripped.endswith("?"):
        words = [w.lower() for w in stripped.replace("'", " ").split() if w[:1].isalpha()]
        first = words[0] if words else ""
        first = "".join(ch for ch in first if ch.isalpha())
        return "qwh" if first in _WH else "qyn"
    return "stmt"


def _seed(text: str) -> int:
    digest = hashlib.sha256(text.encode("utf-8")).digest()
    return int.from_bytes(digest[:8], "little")


def _filter_step(state, impulse, coeff):
    a, b, c = coeff
    y = a * impulse + b * state[0] + c * state[1]
    state[1] = state[0]
    state[0] = y
    return y


def _phrase_coeff(peak_frames: int):
    length = max(1, int(peak_frames))
    nf = -1.0 / length
    r = math.exp(nf)
    c = -(r * r)
    b = 2.0 * r
    p = math.exp(math.e * nf)
    a = 1.0 - b * p - c * p
    return a, b, c


def _accent_coeff(attack_frames: int):
    length = max(1, int(attack_frames))
    nf = -1.0 / length
    r = math.exp(nf)
    c = -(r * r)
    b = 2.0 * r
    a = 1.0 - b - c
    return a, b, c


def fujisaki_multiplier(frame_count: int, accents: Sequence[tuple[int, float, float]], clause: str) -> list[float]:
    """Per-F0-frame multiplier from the TGSpeechBox phrase and accent filters.

    ``accents`` are ``(frame, amplitude, pulse_scale)``. The phrase command
    fires once, on the first frame.
    """
    phrase_scale, accent_boost, _decl, _base, final_rise, _drop = CLAUSE.get(clause, CLAUSE["."])
    phrase_peak = max(1, int(round(PHRASE_PEAK_MS / 1000.0 * FPS_F0)))
    accent_attack = max(1, int(round(ACCENT_ATTACK_MS / 1000.0 * FPS_F0)))
    accent_pulse = max(1, int(round(ACCENT_PULSE_MS / 1000.0 * FPS_F0)))
    phrase_c = _phrase_coeff(phrase_peak)
    accent_c = _accent_coeff(accent_attack)
    phrase_state = [0.0, 0.0]
    accent_state = [0.0, 0.0]
    pending = 0.0
    countdown = 0
    accent_at = {frame: (amp * accent_boost, scale) for frame, amp, scale in accents}
    out = []
    for frame in range(frame_count):
        phr = PHRASE_AMP * phrase_scale if frame == 0 else 0.0
        y1 = _filter_step(phrase_state, phr, phrase_c)
        if frame in accent_at:
            amp, scale = accent_at[frame]
            pending = amp
            countdown = max(1, int(round(accent_pulse * scale)))
        impulse = 0.0
        if countdown > 0:
            impulse = pending
            countdown -= 1
        y2 = _filter_step(accent_state, impulse, accent_c)
        out.append(math.exp(max(-24.0, min(24.0, y1 + y2))))
    if final_rise > 0.0 and frame_count:
        # The rise itself is applied on the last voiced vowel after this
        # envelope, so a voiceless coda cannot swallow it.
        pass
    return out


def plan_durations(
    durations,
    phonemes: str,
    vocab: Mapping[str, int],
    text: str,
    *,
    paragraph_end: bool,
    arthur_stops: bool,
):
    """Edit predictor durations. Returns a new int64 vector.

    Commas keep the model's own duration. Phrase-final vowels gain 40–75 ms.
    A paragraph-final stop is raised to at least the full-stop duration plus
    ``PARAGRAPH_MARGIN_MS``. Arthur full stops keep the 2.00 boost from the
    longer-pause change. Jitter is seeded from ``text`` and stays inside ±10%.
    """
    import numpy as np

    planned = _host_int64(durations)
    if planned.size == 0:
        return planned
    ids = _token_ids(phonemes, vocab, planned.size)
    comma_id = vocab.get(",")
    stop_ids = {vocab.get(mark) for mark in ".!?"}
    space_id = vocab.get(" ")
    rng = np.random.default_rng(_seed(text))

    # Content jitter first, punctuation left alone so the pause tiers stay ordered.
    for index, token in enumerate(ids):
        if token in stop_ids or token == comma_id or token == space_id or token is None:
            continue
        draw = float(rng.normal(0.0, JITTER_SIGMA))
        draw = max(-JITTER_LIMIT, min(JITTER_LIMIT, draw))
        planned[index] = max(1, int(round(planned[index] * (1.0 + draw))))

    if arthur_stops:
        for index, token in enumerate(ids):
            if token in stop_ids:
                planned[index] = max(1, int(round(planned[index] * 2.00)))

    # Phrase-final vowel of each sentence, not only the last sentence of a
    # multi-sentence phoneme run.
    for vowel_at in _sentence_final_vowels(phonemes, vocab, ids):
        current_ms = planned[vowel_at] * FRAME_MS
        extra = min(PHRASE_FINAL_MAX_MS, max(PHRASE_FINAL_MIN_MS, current_ms * 0.22))
        planned[vowel_at] = planned[vowel_at] + max(1, int(round(extra / FRAME_MS)))

    stop_at = _last_stop_token(ids, stop_ids)
    if paragraph_end and stop_at is not None:
        floor = int(planned[stop_at]) + max(1, int(round(PARAGRAPH_MARGIN_MS / FRAME_MS)))
        planned[stop_at] = max(int(planned[stop_at]), floor)
    return planned


def edit_contour(f0, durations, phonemes: str, vocab: Mapping[str, int], text: str):
    """Return F0 with the Fujisaki contour. Unvoiced frames stay unvoiced."""
    import numpy as np

    contour, shape = _as_contour(f0)
    durs = np.maximum(_host_int64(durations), 1)
    if contour.size == 0 or durs.size == 0:
        return f0
    chars = _token_chars(phonemes, vocab)
    token_at = np.repeat(np.arange(durs.shape[0]), durs * 2)
    if token_at.size < contour.size:
        token_at = np.pad(token_at, (0, contour.size - token_at.size), constant_values=-1)
    else:
        token_at = token_at[: contour.size]

    # A phoneme run can hold several sentences. Classify each one, or a
    # yes/no question inside a paragraph that ends on a period never rises.
    spans = _sentence_spans(text, phonemes, chars, durs, contour.size)
    edited = contour.copy()
    voiced = contour > 40.0
    for start, end, kind, clause in spans:
        piece = contour[start:end]
        if piece.size == 0:
            continue
        local_tokens = token_at[start:end]
        accents = _accent_frames(phonemes, chars, durs, local_tokens)
        edited[start:end] = _edit_span(piece, accents, kind, clause, phonemes, chars, durs, start)
    if not bool(np.isfinite(edited).all()):
        return f0
    return _from_contour(edited, f0, shape)


def _edit_span(contour, accents, kind, clause, phonemes, chars, durs, frame_offset):
    import numpy as np

    _phrase, _accent, decl_scale, base_scale, final_rise, final_drop = CLAUSE[clause]
    multiplier = np.asarray(fujisaki_multiplier(contour.size, accents, clause), dtype=np.float64)
    voiced = contour > 40.0
    edited = contour.copy()
    if bool(voiced.any()):
        phrase_ms = contour.size / FPS_F0 * 1000.0
        length_factor = REF_PHRASE_MS / max(REF_PHRASE_MS, phrase_ms)
        rate = DECLINATION_RATE * INFLECTION_SCALE * decl_scale * length_factor
        time_ms = np.arange(contour.size) / FPS_F0 * 1000.0
        decl = np.exp(-rate * time_ms)
        shaped = contour * multiplier * decl * base_scale
        src_med = float(np.median(contour[voiced]))
        dst = shaped[voiced]
        dst_med = float(np.median(dst)) if dst.size else src_med
        if dst_med > 1.0:
            shaped = shaped * (src_med / dst_med)
        edited[voiced] = shaped[voiced]
    vowel = _span_final_vowel_frames(phonemes, chars, durs, frame_offset, contour.size)
    edited = _shape_ending(edited, voiced, kind, final_rise, final_drop, vowel)
    log_src = np.log2(np.clip(contour, 1.0, None)) * 12.0
    log_dst = np.log2(np.clip(edited, 1.0, None)) * 12.0
    delta = np.clip(log_dst - log_src, -MAX_SHIFT_ST, MAX_SHIFT_ST)
    edited = np.where(voiced, np.power(2.0, (log_src + delta) / 12.0), contour)
    if kind == "qyn":
        edited = _hold_question_rise(edited, contour)
    elif kind == "excl":
        edited = _hold_exclaim_ending(edited, contour)
    return edited


def _sentence_texts(text: str) -> list[str]:
    """Sentence texts, using the same abbreviation breaks as Prosody G.

    ``Mr.``, ``Mrs.``, ``Ms.``, ``Dr.``, and ``etc.`` have no period in the
    misaki phonemes. Splitting the graphemes there made the text count
    disagree with the phoneme stops, and the whole run was then classified
    from its final punctuation.
    """
    stripped = text.strip()
    if not stripped:
        return []
    return [part.strip() for part in _split_sentences(stripped) if part.strip()]


def _sentence_spans(text, phonemes, chars, durs, frame_count):
    """Frame spans and clause kinds for each sentence in one phoneme run."""
    import numpy as np

    texts = _sentence_texts(text)
    stops = []
    for index, char_index in enumerate(chars[: durs.shape[0]]):
        if 0 <= char_index < len(phonemes) and phonemes[char_index] in ".!?":
            stops.append(index)
    token_at = np.repeat(np.arange(durs.shape[0]), np.maximum(durs, 1) * 2)
    if token_at.size < frame_count:
        token_at = np.pad(token_at, (0, frame_count - token_at.size), constant_values=durs.shape[0] - 1)
    else:
        token_at = token_at[:frame_count]
    if not texts or len(texts) != len(stops):
        kind = sentence_kind(text)
        clause = "?" if kind == "qyn" else "!" if kind == "excl" else "."
        if text.strip().endswith(","):
            clause = ","
        return [(0, frame_count, kind, clause)]
    spans = []
    start_token = 0
    for sentence, stop_token in zip(texts, stops):
        frames = np.flatnonzero((token_at >= start_token) & (token_at <= stop_token))
        if frames.size:
            kind = sentence_kind(sentence)
            clause = "?" if kind == "qyn" else "!" if kind == "excl" else "."
            spans.append((int(frames[0]), int(frames[-1]) + 1, kind, clause))
        start_token = stop_token + 1
    return spans or [(0, frame_count, sentence_kind(text), ".")]


def _span_final_vowel_frames(phonemes, chars, durs, frame_offset, span_size):
    """Local F0 frames of the last vowel inside one sentence span."""
    import numpy as np

    frames = _final_vowel_frames(phonemes, chars, durs, frame_offset + span_size)
    # _final_vowel_frames returns the run's last vowel. Restrict to this span
    # and, when that vowel sits in a later sentence, take the last vowel here.
    local = frames[(frames >= frame_offset) & (frames < frame_offset + span_size)]
    if local.size:
        return local - frame_offset
    token_at = np.repeat(np.arange(durs.shape[0]), np.maximum(durs, 1) * 2)
    last_vowel = None
    end_frame = frame_offset + span_size
    for frame in range(min(end_frame, token_at.size)):
        if frame < frame_offset:
            continue
        token = int(token_at[frame])
        if 0 <= token < len(chars):
            char_index = chars[token]
            if 0 <= char_index < len(phonemes) and phonemes[char_index] in _VOWELS:
                last_vowel = token
    if last_vowel is None:
        return np.zeros(0, dtype=np.int64)
    found = np.flatnonzero(token_at[:end_frame] == last_vowel)
    found = found[found >= frame_offset]
    return found - frame_offset


def _final_vowel_frames(phonemes, chars, durs, frame_count):
    """F0 frames of the last vowel nucleus, excluding a following coda."""
    import numpy as np

    token_at = np.repeat(np.arange(durs.shape[0]), np.maximum(durs, 1) * 2)
    if token_at.size < frame_count:
        token_at = np.pad(token_at, (0, frame_count - token_at.size), constant_values=-1)
    else:
        token_at = token_at[:frame_count]
    last_vowel = None
    for index, char_index in enumerate(chars[: durs.shape[0]]):
        if 0 <= char_index < len(phonemes) and phonemes[char_index] in _VOWELS:
            last_vowel = index
    if last_vowel is None:
        return np.zeros(0, dtype=np.int64)
    return np.flatnonzero(token_at == last_vowel)


def _audible_voiced_frames(original):
    """Frames the decoder still voices, excluding a collapsed stop release.

    The floor is 50 Hz so a male ending at 75–90 Hz stays in the tail.
    A trailing cliff of at least ``RELEASE_DROP_ST`` is the Heart release
    (about 140 Hz down to 99 Hz) and is left out: raising those frames
    made Praat track the decoded ending near 80 Hz.
    """
    import numpy as np

    voiced = np.flatnonzero(original > VOICED_FLOOR_HZ)
    if voiced.size < 2:
        return voiced
    for index in range(voiced.size - 1, 0, -1):
        previous = float(original[voiced[index - 1]])
        current = float(original[voiced[index]])
        if previous <= 1.0 or current <= 1.0:
            continue
        drop_st = 12.0 * float(np.log2(previous / current))
        if drop_st >= RELEASE_DROP_ST:
            return voiced[:index]
    return voiced


def _hold_question_rise(edited, original):
    """Rise across the last clearly voiced frames of the final syllable.

    Measured on Heart: the audible end of "stop" is the stress contour,
    which Kokoro already falls. The ``ɑ`` token is voiced for only its
    first frames, then the release drops in one cliff and the ``/p/`` is
    unvoiced. Raising those collapsed frames does not move the decoded
    pitch. Raising the last audible frames does: Praat then tracks a
    sustained rise through the end of the syllable. The same tail is used
    when the phrase sits under 110 Hz, which is Drew's median.
    """
    import numpy as np

    clear = _audible_voiced_frames(original)
    if clear.size < 4:
        return edited
    # About 200 ms at 80 Hz. Shorter than that, the decoder smooths the
    # rise back into the model's own fall.
    span = min(16, int(clear.size))
    tail = clear[-span:]
    start_hz = float(original[tail[0]])
    target = start_hz * QUESTION_FINAL_VOWEL
    ceiling = start_hz * (2.0 ** (MAX_SHIFT_ST / 12.0))
    target = min(target, ceiling)
    edited[tail] = np.linspace(start_hz, target, tail.size)
    return edited


def _hold_exclaim_ending(edited, original):
    """Keep the last voiced frames of an exclamation from collapsing.

    TGSpeechBox marks ``!`` with ``final_drop`` 0.12, about 2 st. The Heart
    render of "What a quiet place!" still hit the 6 st clamp on the final
    vowel, and Praat then tracked the decoded ending down through 141 Hz.
    The hold uses that same 0.12 drop on the last clearly voiced frames.
    """
    import numpy as np

    clear = _audible_voiced_frames(original)
    if clear.size < 4:
        return edited
    span = min(16, int(clear.size))
    tail = clear[-span:]
    # Keep the model's own ending shape. A flat floor pulled the Heart
    # "place!" vowel down into a creak; a 0.12 drop under the original
    # contour stops the 6 st collapse and leaves the diphthong.
    floor = original[tail] / (1.0 + CLAUSE["!"][5])
    edited[tail] = np.maximum(edited[tail], floor)
    return edited


def _shape_ending(edited, voiced, kind: str, final_rise: float, final_drop: float, vowel=None):
    """Clause ending on the last vowel nucleus.

    A yes/no rise is written across that vowel so the decoded ending is
    higher than the start of the vowel. The statement fall and the
    exclamation drop use the same nucleus, so a voiceless coda is not
    treated as the pitch ending.
    """
    import numpy as np

    if vowel is not None and getattr(vowel, "size", 0) >= 3:
        run = vowel
    else:
        frames = np.flatnonzero(voiced)
        if frames.size < 4:
            return edited
        breaks = np.flatnonzero(np.diff(frames) > 1)
        start = int(frames[breaks[-1] + 1]) if breaks.size else int(frames[0])
        run = frames[frames >= start]
        if run.size < 3:
            return edited
    if kind == "qyn":
        # TGSpeechBox ends the final vowel 25% above its start, and the
        # question rise scale adds the accent. Hold the top through the last
        # voiced frames so the decoder cannot fall away on the release.
        start_hz = float(edited[run[0]])
        target = start_hz * QUESTION_FINAL_VOWEL
        if final_rise > 0.0:
            target = max(target, start_hz * (1.0 + 0.08 * final_rise))
        ramp = np.linspace(start_hz, target, run.size)
        edited[run] = np.maximum(edited[run], ramp)
        hold = max(2, run.size // 3)
        edited[run[-hold:]] = np.maximum(edited[run[-hold:]], target)
    elif kind in ("stmt", "qwh"):
        edited[run] = edited[run] * np.linspace(1.0, STATEMENT_FINAL_VOWEL, run.size)
    elif kind == "excl" and final_drop > 0.0:
        # Keep the drop, but do not let the last frames collapse past 3 st
        # under the run's own median. The A/B ending fell off sharply.
        dropped = edited[run] / (1.0 + final_drop)
        floor = float(np.median(edited[run])) * (2.0 ** (-3.0 / 12.0))
        edited[run] = np.maximum(dropped, floor)
    return edited


def _accent_frames(phonemes, chars, durs, token_at):
    accents = []
    # Primary stress mark ˈ, secondary ˌ, placed on the following vowel.
    frame_of_token = {}
    for frame, token in enumerate(token_at):
        if token >= 0 and int(token) not in frame_of_token:
            frame_of_token[int(token)] = frame
    nuclei = 0
    for index, char_index in enumerate(chars):
        if char_index < 0 or char_index >= len(phonemes):
            continue
        char = phonemes[char_index]
        if char in _VOWELS:
            nuclei += 1
    seen = 0
    pending = 0
    for index, char_index in enumerate(chars):
        if char_index < 0 or char_index >= len(phonemes):
            continue
        char = phonemes[char_index]
        if char == "ˈ":
            pending = 1
        elif char == "ˌ":
            pending = 2
        elif char in _VOWELS:
            seen += 1
            frame = frame_of_token.get(index)
            if frame is None or pending == 0:
                pending = 0
                continue
            amp = PRIMARY_ACCENT_AMP if pending == 1 else SECONDARY_ACCENT_AMP
            scale = MONO_ACCENT_SCALE if nuclei <= 1 else 1.0
            accents.append((frame, amp, scale))
            pending = 0
    return accents


def _sentence_final_vowels(phonemes, vocab, ids):
    chars = _token_chars(phonemes, vocab)
    vowels = []
    last_vowel = None
    for index, char_index in enumerate(chars[: len(ids)]):
        if not (0 <= char_index < len(phonemes)):
            continue
        char = phonemes[char_index]
        if char in _VOWELS:
            last_vowel = index
        elif char in ".!?" and last_vowel is not None:
            vowels.append(last_vowel)
            last_vowel = None
    if last_vowel is not None and not vowels:
        vowels.append(last_vowel)
    return vowels


def _last_vowel_token(phonemes, vocab, ids):
    last = None
    chars = _token_chars(phonemes, vocab)
    for index, char_index in enumerate(chars[: len(ids)]):
        if 0 <= char_index < len(phonemes) and phonemes[char_index] in _VOWELS:
            last = index
    return last


def _last_stop_token(ids, stop_ids):
    last = None
    for index, token in enumerate(ids):
        if token in stop_ids:
            last = index
    return last


def _token_ids(phonemes, vocab, count):
    chars = _token_chars(phonemes, vocab)
    ids = []
    for char_index in chars[:count]:
        if char_index < 0 or char_index >= len(phonemes):
            ids.append(None)
        else:
            ids.append(vocab.get(phonemes[char_index]))
    while len(ids) < count:
        ids.append(None)
    return ids


def _token_chars(phonemes: str, vocab) -> list[int]:
    keep = [index for index, char in enumerate(phonemes) if vocab.get(char) is not None]
    return [-1, *keep, len(phonemes)]


def _host_int64(durations):
    """Copy predictor durations to a host int64 vector.

    ``np.asarray`` on a CUDA tensor raises ``can't convert cuda:0 device
    type tensor to numpy``. The L4 forward keeps ``pred_dur`` on the model
    device, so the planner has to ``detach().cpu()`` before that conversion.
    """
    import numpy as np

    value = durations
    if hasattr(value, "detach"):
        value = value.detach()
    if hasattr(value, "cpu"):
        value = value.cpu()
    if hasattr(value, "numpy"):
        value = value.numpy()
    return np.array(value, dtype=np.int64, copy=True).reshape(-1)


def _as_contour(f0):
    import numpy as np

    array = f0.detach().cpu().float().numpy()
    shape = tuple(array.shape)
    if array.ndim == 2 and array.shape[0] == 1:
        return np.array(array[0], dtype=np.float64, copy=True), shape
    if array.ndim == 1:
        return np.array(array, dtype=np.float64, copy=True), shape
    raise ValueError(f"F0 shape {shape} is not a single contour")


def _from_contour(edited, f0, shape):
    import numpy as np
    import torch

    array = np.ascontiguousarray(edited, dtype=np.float32).reshape(shape)
    return torch.from_numpy(array).to(device=f0.device, dtype=f0.dtype)


def fujisaki_forward(kmodel, input_ids, ref_s, speed, phonemes: str, text: str, *, paragraph_end: bool, arthur: bool):
    """Kokoro forward with Fujisaki duration and F0 edits before the decoder."""
    import torch

    speed_t = torch.as_tensor(speed, dtype=torch.float32, device=input_ids.device).reshape(-1)
    effective = speed_t * (1.06 if arthur else 1.0)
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
    duration = torch.sigmoid(duration).sum(axis=-1) / effective
    pred = torch.round(duration).clamp(min=1).long().squeeze(0)
    planned = plan_durations(
        pred,
        phonemes,
        kmodel.vocab,
        text,
        paragraph_end=paragraph_end,
        arthur_stops=arthur,
    )
    # Alignment and the decoder stay on the model device. The contour edit
    # reads a host copy, because NumPy cannot convert a CUDA duration tensor.
    pred_dur = torch.as_tensor(planned, device=input_ids.device, dtype=torch.long)
    indices = torch.repeat_interleave(
        torch.arange(input_ids.shape[1], device=kmodel.device), pred_dur
    )
    pred_aln = torch.zeros((input_ids.shape[1], indices.shape[0]), device=kmodel.device)
    pred_aln[indices, torch.arange(indices.shape[0], device=kmodel.device)] = 1
    pred_aln = pred_aln.unsqueeze(0)
    aligned = encoded.transpose(-1, -2) @ pred_aln
    f0_pred, n_pred = kmodel.predictor.F0Ntrain(aligned, style)
    f0_pred = edit_contour(f0_pred, pred_dur.detach().cpu(), phonemes, kmodel.vocab, text)
    t_en = kmodel.text_encoder(input_ids, input_lengths, text_mask)
    asr = t_en @ pred_aln
    audio = kmodel.decoder(asr, f0_pred, n_pred, ref_s[:, :128]).squeeze()
    return audio, pred_dur
