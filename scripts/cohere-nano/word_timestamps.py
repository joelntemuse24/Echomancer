"""Align decoded words to the audio using the two Cohere alignment heads."""
# Copyright 2026 Cohere and the HuggingFace Inc. team. All rights reserved.
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

import math
import unicodedata

import numpy as np
from tokenizers import Tokenizer, pre_tokenizers


def _place_word_boundaries(
    start_scores: np.ndarray,
    end_scores: np.ndarray,
    anchors: list[tuple[float, float]],
    window: float,
    penalty: float,
    min_duration: int,
) -> list[tuple[int, int]] | None:
    """
    Dynamic program which places the start and end of every word, `start_1 < end_1 <= start_2 < end_2 <= ...` with each
    word at least `min_duration` frames long, each boundary within `window` frames of its anchor, maximizing the sum of
    the boundary scores minus `penalty` per frame away from the anchors. Returns the frame indices, or `None` if no
    placement satisfies the constraints.
    """
    if not anchors:
        return []
    num_positions = len(start_scores)
    unreachable = -1e18
    previous_start = previous_values = previous_best = previous_best_index = None
    backpointers = []
    for boundary in range(2 * len(anchors)):
        anchor = anchors[boundary // 2][boundary % 2]
        low = int(max(0, math.floor(anchor - window)))
        high = int(min(num_positions - 1, math.ceil(anchor + window)))
        if low > high:
            return None
        positions = np.arange(low, high + 1)
        scores = (start_scores if boundary % 2 == 0 else end_scores)[low : high + 1] - penalty * np.abs(
            positions - anchor
        )
        if previous_values is None:
            values = scores
            backpointers.append(None)
        else:
            # an end comes at least `min_duration` frames after its start, a start no earlier than the previous end
            gap = min_duration if boundary % 2 == 1 else 0
            latest = np.minimum(positions - gap, previous_start + len(previous_values) - 1) - previous_start
            reachable = latest >= 0
            latest = np.clip(latest, 0, None)
            best = np.where(reachable, previous_best[latest], unreachable)
            values = np.where(best > unreachable / 2, scores + best, unreachable)
            backpointers.append((previous_start, np.where(reachable, previous_best_index[latest], 0)))
        if values.max() < unreachable / 2:
            return None
        previous_start, previous_values = low, values
        previous_best = np.maximum.accumulate(values)
        # among equal running maxima, the latest position
        indices = np.arange(len(values))
        previous_best_index = np.maximum.accumulate(np.where(values >= previous_best, indices, 0))

    position = previous_start + int(np.argmax(previous_values))
    path = [position]
    window_start = previous_start
    for boundary in range(2 * len(anchors) - 1, 0, -1):
        start, index = backpointers[boundary]
        position = start + int(index[position - window_start])
        window_start = start
        path.append(position)
    path.reverse()
    return [(path[2 * word], path[2 * word + 1]) for word in range(len(anchors))]


def _is_chinese_or_japanese_char(char: str) -> bool:
    """
    Similar to Qwen3 ASR's `_is_cjk_char`, and including Japanese kana: hiragana, katakana, and its phonetic
    extensions, halfwidth katakana.
    """
    codepoint = ord(char)
    return (
        (0x4E00 <= codepoint <= 0x9FFF)
        or (0x3400 <= codepoint <= 0x4DBF)
        or (0x20000 <= codepoint <= 0x2A6DF)
        or (0x2A700 <= codepoint <= 0x2B73F)
        or (0x2B740 <= codepoint <= 0x2B81F)
        or (0x2B820 <= codepoint <= 0x2CEAF)
        or (0xF900 <= codepoint <= 0xFAFF)
        or (0x2F800 <= codepoint <= 0x2FA1F)
        or (0x3040 <= codepoint <= 0x30FF)
        or (0x31F0 <= codepoint <= 0x31FF)
        or (0xFF66 <= codepoint <= 0xFF9F)
    )


def _is_chinese_or_japanese_script(text: str) -> bool:
    """
    Whether most letters of `text` are Chinese characters or kana: a naive guess of Chinese and Japanese, which are
    written without spaces, for `language=None`, under which the model doesn't output the language it detected.
    """
    letters = [char for char in text if unicodedata.category(char).startswith("L")]
    return 2 * sum(_is_chinese_or_japanese_char(char) for char in letters) > len(letters)


def label_spans(scores, labels, blank, subsampling):
    # The best CTC path can stay, advance one state, or skip a blank between
    # different labels. Normalize only implicitly: frame offsets cancel across paths.
    needed = len(labels) + sum(a == b for a, b in zip(labels, labels[1:]))
    split = next((parts for parts in (1, 2) if len(scores) * parts >= needed), None)
    if split is None:
        return None
    states = np.full(2 * len(labels) + 1, blank)
    states[1::2] = labels
    skip = np.r_[False, False, (states[2:] != blank) & (states[2:] != states[:-2])]
    previous = np.full(len(states), -np.inf)
    previous[:2] = scores[0, states[:2]]
    back = np.zeros((len(scores) * split, len(states)), dtype=np.uint8)
    for t in range(1, len(back)):
        paths = np.stack((previous, np.r_[-np.inf, previous[:-1]], np.r_[-np.inf, -np.inf, previous[:-2]]))
        paths[2, ~skip] = -np.inf
        back[t] = paths.argmax(axis=0)
        previous = paths.max(axis=0) + scores[t // split, states]
    state = len(states) - 2 + int(previous[-1] > previous[-2])
    path = np.empty(len(back), dtype=np.int32)
    for t in range(len(path) - 1, -1, -1):
        path[t] = state
        state -= int(back[t, state])
    # States occur in order, so both label edges are binary searches on the path.
    indices = np.arange(1, len(states), 2)
    hop = subsampling // split
    return np.column_stack((path.searchsorted(indices), path.searchsorted(indices, side="right"))) * hop


class WordAligner:
    def __init__(self, directory, tokenizer, settings):
        self.text = tokenizer
        self.alignment = Tokenizer.from_file(str(directory / "alignment_tokenizer/tokenizer.json"))
        self.blank = self.alignment.token_to_id("▁")
        self.splitter = pre_tokenizers.Metaspace(replacement="▁", prepend_scheme="never", split=True)
        self.settings = settings

    def align(self, text, language, outputs, valid, offset):
        no_spaces = language in ("ja", "zh") or (language == "auto" and _is_chinese_or_japanese_script(text))
        if no_spaces:
            pieces = self.text.encode(text, add_special_tokens=False).tokens
        else:
            normalized = self.text.normalizer.normalize_str(text)
            pieces = [piece for piece, _ in self.splitter.pre_tokenize_str(normalized)]
        words, labels, counts = [], [], []
        for piece in pieces:
            word = self.text.decoder.decode([piece])
            normalized = unicodedata.normalize("NFKC", word).casefold()
            ids = [v for v in self.alignment.encode(normalized, add_special_tokens=False).ids if v != self.blank]
            if ids:
                words.append(word)
                counts.append(len(ids))
                labels.extend(ids)
        if not words:
            return [], None
        factor = self.settings["subsampling_factor"]
        frames = (valid + factor - 1) // factor
        spans = label_spans(outputs["word_timestamp_logits"][0, :frames], labels, self.blank, factor)
        if spans is None:
            return [{"word": w, "start": None, "end": None} for w in words], "Too few audio frames to align the decoded words."
        ends = np.cumsum(counts)
        anchors = list(zip(spans[np.r_[0, ends[:-1]], 0], spans[ends - 1, 1]))
        scores = -np.logaddexp(0, -outputs["word_boundary_logits"][0, :valid]).astype(np.float64)
        scores = np.concatenate((scores, scores[-1:]))
        bounds = _place_word_boundaries(scores[:, 0], scores[:, 1], anchors,
                                        self.settings["word_boundary_window_frames"],
                                        self.settings["word_boundary_penalty"],
                                        self.settings["word_boundary_min_duration_frames"])
        warning = None
        if bounds is None:
            bounds = anchors
            warning = "Used CTC times where word boundary refinement could not place all words."
        hop = self.settings["feature_extractor"]["hop_length"] / self.settings["feature_extractor"]["sampling_rate"]
        return [{"word": w, "start": round(offset + int(a) * hop, 5),
                 "end": round(offset + min(int(b), valid) * hop, 5)} for w, (a, b) in zip(words, bounds)], warning
