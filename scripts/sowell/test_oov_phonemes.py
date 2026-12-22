"""OOV words must get phonemes, and a missing word must fail the spoken check.

misaki leaves ``phonemes`` empty when the lexicon misses and the fallback
returns nothing. A neighbour can still make the chunk non-empty, so the
word used to stay in the graphemes and disappear from the audio.
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from oov_phonemes import (  # noqa: E402
    cover_empty_word_phonemes,
    spell_alnum,
    words_missing_phonemes,
)
from phoneme_runs import Tokenizer, spoken_words_match  # noqa: E402


class Tok:
    def __init__(self, text: str, phonemes: str | None, whitespace: str = "") -> None:
        self.text = text
        self.phonemes = phonemes
        self.whitespace = whitespace


class CoverEmptyPhonemes(unittest.TestCase):
    def test_espeak_fallback_fills_a_proper_noun(self) -> None:
        tokens = [Tok("Zorblax", "", " "), Tok("arrived", "əɹˈIv", ".")]

        def fallback(token: Tok):
            if token.text == "Zorblax":
                return "zˈɔɹblæks", 4
            return None, None

        g2p = type("G2P", (), {})()
        g2p.fallback = fallback
        cover_empty_word_phonemes(tokens, g2p)
        self.assertEqual(tokens[0].phonemes, "zˈɔɹblæks")
        self.assertEqual(words_missing_phonemes(tokens), [])
        self.assertTrue(spoken_words_match(Tokenizer, tokens))

    def test_an_acronym_is_spelled_when_espeak_returns_nothing(self) -> None:
        tokens = [Tok("NASA", None, " "), Tok("launched", "lˈɔnʧt", ".")]
        g2p = type("G2P", (), {})()
        g2p.fallback = lambda token: ("", None)
        cover_empty_word_phonemes(tokens, g2p)
        self.assertEqual(tokens[0].phonemes, spell_alnum("NASA"))
        self.assertTrue(tokens[0].phonemes)
        self.assertEqual(words_missing_phonemes(tokens), [])

    def test_punctuation_stays_empty(self) -> None:
        tokens = [Tok("Hello", "həˈloʊ", ""), Tok(".", "", "")]
        g2p = type("G2P", (), {})()
        g2p.fallback = None
        cover_empty_word_phonemes(tokens, g2p)
        self.assertEqual(tokens[1].phonemes, "")
        self.assertEqual(words_missing_phonemes(tokens), [])

    def test_a_word_that_cannot_be_filled_is_reported(self) -> None:
        tokens = [Tok("Hello", "həˈloʊ", " "), Tok("???", "", "")]
        # "???" is not a spoken word, so it is not a missing-phoneme word.
        self.assertEqual(words_missing_phonemes(tokens), [])
        tokens = [Tok("Hello", "həˈloʊ", " "), Tok("Zorblax", "", "")]
        self.assertEqual(words_missing_phonemes(tokens), ["Zorblax"])
        self.assertFalse(spoken_words_match(Tokenizer, tokens))


if __name__ == "__main__":
    unittest.main()
