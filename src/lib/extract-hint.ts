/**
 * Attach a structured extractor's blocks to the chapter hint.
 *
 * `extractDocument` returns `blocks`, `outline`, and `blockStart` beside the
 * hint. Production extract used to drop those three fields and re-find titles
 * in the prose, which is how a valid PDF outline or EPUB spine was replaced by
 * heading-line guesses. Every intake path that resolves chapters from an
 * extracted document goes through this helper.
 */

import type { ChapterHint } from "@/lib/book-chapters";
import { locateBlockStarts, placeOutlineTitles } from "@/lib/block-projection";
import { relocatePageStarts } from "@/lib/page-offsets";
import type { ExtractedDocument } from "@/lib/text-extraction";

export function chapterHintFromExtracted(
  extracted: ExtractedDocument,
  spoken: string
): ChapterHint {
  const hint: ChapterHint = { ...extracted.hint };
  if (extracted.blocks?.length) hint.blocks = extracted.blocks;
  if (extracted.outline?.length) hint.blockOutline = extracted.outline;
  const pageStarts = spokenPageStarts(extracted, spoken);
  if (extracted.blocks?.length) {
    hint.blockStart = locateBlockStarts(spoken, extracted.blocks, pageStarts);
  } else if (extracted.blockStart?.length) {
    hint.blockStart = extracted.blockStart;
  }
  if (hint.blockOutline?.length && extracted.blocks?.length && pageStarts?.length) {
    hint.blockOutline = placeOutlineTitles(
      spoken,
      hint.blockOutline,
      extracted.blocks,
      pageStarts,
      hint.blockStart
    );
  }
  return hint;
}

function spokenPageStarts(extracted: ExtractedDocument, spoken: string): number[] | undefined {
  const expected = extracted.hint.pageStarts;
  const probes = extracted.hint.pageProbes;
  if (!expected?.length) return undefined;
  if (probes?.length) return relocatePageStarts(spoken, probes, expected);
  return expected;
}
