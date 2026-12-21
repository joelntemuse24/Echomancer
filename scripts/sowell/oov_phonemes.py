"""Fill empty phonemes on spoken word tokens.

misaki leaves ``phonemes`` empty (``unk=""`` on Kokoro's G2P) when the
lexicon misses and the fallback returns nothing. A neighbouring word can
still give the chunk a non-empty phoneme string, so the word stays in the
graphemes and disappears from the audio. This pass runs after G2P:

* espeak-ng, via the G2P fallback already on the pipeline, or a fresh
  ``EspeakFallback`` when that object is missing
* a deterministic spelling of an alphanumeric token when espeak returns
  nothing

Punctuation and junk tokens stay empty. A word that still has no phonemes
after this pass fails ``spoken_words_match``.
"""

from __future__ import annotations

import re

_WORD = re.compile(r"[A-Za-z0-9']+")

# Kokoro / misaki American letter names. Used only when espeak returns
# nothing for an alphanumeric token, so the word is still spoken.
_LETTER_IPA = {
    "a": "ˈA",
    "b": "bˈi",
    "c": "sˈi",
    "d": "dˈi",
    "e": "ˈi",
    "f": "ˈɛf",
    "g": "ʤˈi",
    "h": "ˈAʧ",
    "i": "ˈI",
    "j": "ʤˈA",
    "k": "kˈA",
    "l": "ˈɛl",
    "m": "ˈɛm",
    "n": "ˈɛn",
    "o": "ˈO",
    "p": "pˈi",
    "q": "kjˈu",
    "r": "ˈɑɹ",
    "s": "ˈɛs",
    "t": "tˈi",
    "u": "jˈu",
    "v": "vˈi",
    "w": "dˈʌbəljˌu",
    "x": "ˈɛks",
    "y": "wˈI",
    "z": "zˈi",
}
_DIGIT_IPA = {
    "0": "zˈɪɹO",
    "1": "wˈʌn",
    "2": "tˈu",
    "3": "θɹˈi",
    "4": "fˈɔɹ",
    "5": "fˈIv",
    "6": "sˈɪks",
    "7": "sˈɛvən",
    "8": "ˈAt",
    "9": "nˈIn",
}


def is_spoken_word(text: str) -> bool:
    return bool(_WORD.search(text or ""))


def token_phonemes(token: object) -> str:
    raw = getattr(token, "phonemes", None)
    return "" if raw is None else str(raw)


def spell_alnum(text: str) -> str:
    """Letter and digit names for an alphanumeric token. Empty if none."""
    parts: list[str] = []
    for char in text:
        lower = char.lower()
        if lower in _LETTER_IPA:
            parts.append(_LETTER_IPA[lower])
        elif char in _DIGIT_IPA:
            parts.append(_DIGIT_IPA[char])
    return " ".join(parts)


def _fallback_phonemes(fallback: object, token: object) -> str:
    if fallback is None or not callable(fallback):
        return ""
    try:
        result = fallback(token)
    except Exception:
        return ""
    if isinstance(result, tuple):
        phonemes = result[0] if result else None
    else:
        phonemes = result
    return "" if phonemes is None else str(phonemes).strip()


def _espeak_fallback(british: bool):
    try:
        from misaki import espeak

        return espeak.EspeakFallback(british=british)
    except Exception:
        return None


def ensure_espeak_fallback(g2p: object, british: bool = False) -> object | None:
    """Keep espeak-ng as the OOV fallback on this G2P object.

    Kokoro's ``KPipeline`` already tries ``EspeakFallback`` and passes
    ``None`` when that constructor throws. misaki then installs its BART
    ``FallbackNetwork``, which the ONNX process cannot load (torch is
    blocked). Replacing a missing fallback, or that BART network, keeps
    OOV words on espeak-ng on both engines.
    """
    if g2p is None:
        return None
    current = getattr(g2p, "fallback", None)
    name = type(current).__name__ if current is not None else ""
    # Keep espeak, and keep a test double. Replace only a missing fallback
    # or misaki's BART FallbackNetwork, which the ONNX process cannot load.
    if current is not None and name != "FallbackNetwork":
        return current
    fallback = _espeak_fallback(british)
    if fallback is None:
        return current
    try:
        setattr(g2p, "fallback", fallback)
    except Exception:
        return fallback
    return fallback


def cover_empty_word_phonemes(tokens, g2p: object | None = None, british: bool = False) -> None:
    """Give every spoken word token phonemes. Mutates ``tokens`` in place."""
    fallback = None
    if g2p is not None:
        fallback = ensure_espeak_fallback(g2p, british=british)
        if fallback is None:
            fallback = getattr(g2p, "fallback", None)
    elif fallback is None:
        fallback = _espeak_fallback(british)

    for token in tokens:
        if not hasattr(token, "text"):
            continue
        text = str(getattr(token, "text", "") or "")
        if not is_spoken_word(text):
            continue
        if token_phonemes(token).strip():
            continue
        filled = _fallback_phonemes(fallback, token)
        if not filled:
            filled = spell_alnum(text)
        if filled:
            token.phonemes = filled


def words_missing_phonemes(tokens) -> list[str]:
    """Word tokens whose phonemes are empty. Continuations with no word stay out."""
    missing: list[str] = []
    for token in tokens:
        if not hasattr(token, "text"):
            continue
        text = str(getattr(token, "text", "") or "")
        if is_spoken_word(text) and not token_phonemes(token).strip():
            missing.append(text)
    return missing
