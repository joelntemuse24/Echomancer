"""Fujisaki planner checks. No model weights."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))

from fujisaki import (  # noqa: E402
    FRAME_MS,
    PARAGRAPH_MARGIN_MS,
    edit_contour,
    fujisaki_enabled,
    plan_durations,
    sentence_kind,
)
from pronounce import prepare_kokoro_text  # noqa: E402


VOCAB = {ch: index + 1 for index, ch in enumerate("abcdefghijklmnopqrstuvwxyzɑæɛɪɔʊəˈˌ .,!?")}


class Kinds(unittest.TestCase):
    def test_yes_no_and_wh(self) -> None:
        self.assertEqual(sentence_kind("Does the current ever stop?"), "qyn")
        self.assertEqual(sentence_kind("Where does all that water go?"), "qwh")
        self.assertEqual(sentence_kind("What a quiet place!"), "excl")
        self.assertEqual(sentence_kind("The banks stay green."), "stmt")

    def test_paragraph_break_survives_prep(self) -> None:
        prepared = prepare_kokoro_text("One stop.\n\nTwo starts.")
        self.assertEqual(prepared, "One stop.\n\nTwo starts.")

    def test_rollback_flag(self) -> None:
        self.assertTrue(fujisaki_enabled({}))
        self.assertFalse(fujisaki_enabled({"KOKORO_FUJISAKI": "0"}))


class Durations(unittest.TestCase):
    def test_pause_tiers_and_deterministic_jitter(self) -> None:
        phonemes = "mil, tid. next."
        kept = [index for index, char in enumerate(phonemes) if VOCAB.get(char) is not None]
        # Pad, one slot per known phoneme, pad. Same layout as the forward.
        durations = np.array([4] * (len(kept) + 2), dtype=np.int64)
        text = "the mill, the tide. Next."
        first = plan_durations(durations, phonemes, VOCAB, text, paragraph_end=False, arthur_stops=True)
        second = plan_durations(durations, phonemes, VOCAB, text, paragraph_end=False, arthur_stops=True)
        np.testing.assert_array_equal(first, second)
        comma = 1 + kept.index(phonemes.index(","))
        period = 1 + kept.index(phonemes.index("."))
        self.assertEqual(int(first[comma]), int(durations[comma]))
        self.assertGreater(int(first[period]), int(durations[period]))
        para = plan_durations(durations, phonemes, VOCAB, text, paragraph_end=True, arthur_stops=True)
        last_stop = 1 + max(i for i, char_index in enumerate(kept) if phonemes[char_index] == ".")
        margin = max(1, int(round(PARAGRAPH_MARGIN_MS / FRAME_MS)))
        self.assertGreaterEqual(int(para[last_stop]), int(first[last_stop]) + margin)

    def test_yes_no_rise_lands_on_the_voiced_ending(self) -> None:
        # Kokoro's "stop" contour: the vowel stays voiced, then the release
        # drops under 110 Hz and the /p/ is silent. A rise written only on
        # that collapsed tail is not the pitch the decoder speaks.
        voiced = np.linspace(180, 140, 36)
        release = np.array([99, 80, 40, 0, 0, 0, 0, 0, 0, 0, 0, 0], dtype=np.float64)
        f0 = np.concatenate([voiced, release]).astype(np.float32)
        import torch

        tensor = torch.from_numpy(f0)
        durations = np.ones(4, dtype=np.int64) * 12
        edited = edit_contour(tensor, durations, "stɑp?", VOCAB, "Does it stop?")
        out = edited.detach().cpu().numpy().reshape(-1)
        clear = np.flatnonzero(f0 > 110)
        self.assertGreater(out[clear[-1]], out[clear[-8]])
        self.assertGreater(out[clear[-1]], 140)
        # The collapsed release stays unvoiced. Voicing it pulled the
        # decoded ending back down in the Heart measurement.
        self.assertLess(float(np.max(np.abs(out[-8:]))), 40)
        wh = edit_contour(tensor, durations, "stɑp?", VOCAB, "Where does it stop?")
        wh_out = wh.detach().cpu().numpy()
        wh_clear = np.flatnonzero(wh_out > 110)
        self.assertLess(wh_out[wh_clear[-1]], wh_out[wh_clear[0]])

    def test_yes_no_inside_a_paragraph_run_still_rises(self) -> None:
        # One Kokoro run can hold the question and the next statement. The
        # run ends on a period, so classifying the whole run as a statement
        # left "Does the current ever stop?" falling in the passage render.
        import torch

        phonemes = "stɑp? bænks."
        kept = [i for i, ch in enumerate(phonemes) if VOCAB.get(ch) is not None]
        durations = np.ones(len(kept) + 2, dtype=np.int64)
        # Two F0 frames per duration frame. The question occupies the first
        # tokens through `?`; the statement follows.
        need = int(durations.sum() * 2)
        question_frames = (phonemes.index("?") + 2) * 2
        f0 = np.concatenate(
            [
                np.linspace(180, 140, question_frames - 4),
                np.array([90, 0, 0, 0], dtype=np.float64),
                np.linspace(170, 130, need - question_frames),
            ]
        ).astype(np.float32)
        edited = edit_contour(
            torch.from_numpy(f0),
            durations,
            phonemes,
            VOCAB,
            "Does it stop? The banks stay green.",
        )
        out = edited.detach().cpu().numpy().reshape(-1)
        clear = np.flatnonzero(f0[:question_frames] > 110)
        self.assertGreater(out[clear[-1]], out[clear[0]])
        self.assertGreater(out[clear[-1]], 160)

    def test_exclamation_ending_does_not_collapse(self) -> None:
        # A falling contour on the last vowel. The 6 st clamp alone still
        # let "place!" drop through 141 Hz in the decoded Heart take.
        voiced = np.linspace(190, 150, 40)
        release = np.array([90, 70, 0, 0, 0, 0, 0, 0], dtype=np.float64)
        f0 = np.concatenate([voiced, release]).astype(np.float32)
        import torch

        durations = np.ones(4, dtype=np.int64) * 12
        edited = edit_contour(torch.from_numpy(f0), durations, "plˈes!", VOCAB, "What a quiet place!")
        out = edited.detach().cpu().numpy().reshape(-1)
        clear = np.flatnonzero(f0 > 110)
        tail = clear[-16:]
        floor = f0[tail] / 1.12
        self.assertTrue(np.all(out[tail] + 1.0 >= floor))
        # The hold follows the original contour. A flat floor erased the
        # ending shape on the Heart "place!" render.
        self.assertGreater(float(out[tail[0]]), float(out[tail[-1]]))
        self.assertLess(float(np.max(np.abs(out[-6:]))), 40)


class _Tensor:
    def __init__(self, array: np.ndarray) -> None:
        self._array = array
        self.device = "cpu"
        self.dtype = "float32"

    def detach(self):
        return self

    def cpu(self):
        return self

    def float(self):
        return self

    def numpy(self):
        return self._array


if __name__ == "__main__":
    unittest.main()
