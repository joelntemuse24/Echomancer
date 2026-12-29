/**
 * PDF → blocks.
 *
 * `pdf-furniture.ts` groups pdf.js items into visual lines and marks running
 * heads and page numbers. What it does not do is say which lines are headings —
 * that decision was made later, by regexes over the flattened text, which is why
 * an outline destination could land on the contents page and why
 * "4.2 SQuAD v1.1" could be glued to the sentence above it.
 *
 * Here each visual line is classified once, from the extractor's own evidence:
 *
 * - the line reads like a heading shape (`isLayoutHeadingLine`,
 *   `isSpeakableHeading`), or
 * - it is taller than the document's modal body text and reads like a title, or
 * - it is centered and set apart by extra vertical space.
 *
 * Running heads, footers, page numbers, cataloging lines, and printed TOC rows
 * are not headings. The blocks exist so an embedded outline can name a *block*
 * instead of a page offset that has to be re-found in the prose.
 *
 * Lines are then joined into blocks: a heading is its own block, and body lines
 * are unwrapped with the same `unwrapPdfLines` the flat path uses, so the
 * narration string does not change.
 */

import type { BookBlock } from "@/lib/blocks";
import { isCatalogingLine } from "@/lib/front-matter";
import type { PdfLine, PdfPage } from "@/lib/pdf-furniture";
import { unwrapPdfLines } from "@/lib/pdf-line-unwrap";
import {
  isContentsEntryLine,
  isLayoutHeadingLine,
  isSpeakableHeading,
} from "@/lib/tts/speakable-text";

/** Lines this much taller than the document body text read as headings. */
const HEADING_HEIGHT_RATIO = 1.15;

function median(values: number[]): number {
  if (values.length === 0) return 11;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 11;
}

function documentBodyHeight(pages: PdfPage[]): number {
  const heights = pages
    .map((page) => page.bodyH)
    .filter((value): value is number => typeof value === "number" && value > 0);
  if (heights.length > 0) return median(heights);
  return median(pages.flatMap((page) => page.lines.map((line) => line.h)));
}

function documentSpacing(pages: PdfPage[]): number {
  const values = pages
    .map((page) => page.spacing)
    .filter((value): value is number => typeof value === "number" && value > 0);
  return values.length > 0 ? median(values) : 14;
}

function lineCentered(page: PdfPage, line: PdfLine): boolean {
  const width = page.width ?? 0;
  if (width <= 0 || line.x0 == null || line.x1 == null) return false;
  const mid = (line.x0 + line.x1) / 2;
  const left = line.x0;
  const right = width - line.x1;
  return Math.abs(mid - width / 2) <= width * 0.12 && left > 36 && right > 36;
}

function lineGap(page: PdfPage, index: number): number {
  const line = page.lines[index]!;
  if (typeof line.gap === "number") return line.gap;
  const next = page.lines[index + 1];
  const prev = page.lines[index - 1];
  const below = next ? Math.abs(line.y - next.y) : 0;
  const above = prev ? Math.abs(prev.y - line.y) : 0;
  return Math.max(below, above);
}

/**
 * A heading, from the extractor's own evidence: a heading shape, a line set
 * larger than the document body, or a centered line with extra spacing.
 *
 * Deliberately conservative. A PDF has no markup to say which line is a title,
 * so guessing produces table rows and figure labels as chapters. The embedded
 * outline is the reliable answer for a PDF; this is only its fallback.
 */
function looksLikeHeading(
  text: string,
  tall: boolean,
  centered: boolean,
  spaced: boolean
): boolean {
  const t = text.trim();
  if (!t) return false;
  if (isCatalogingLine(t) || isContentsEntryLine(t)) return false;
  if (isLayoutHeadingLine(t) || isSpeakableHeading(t)) return true;
  if (!headingShapedText(t)) return false;
  if (tall) return true;
  return centered && spaced;
}

/**
 * Font size and centering are not enough. A title, an author line, an
 * affiliation, and a table row can all be taller or centered. A heading is
 * short, starts with a capital or a section label, and is mostly letters.
 */
function headingShapedText(text: string): boolean {
  const t = text.trim();
  if (t.length < 3 || t.length > 80) return false;
  if (/[.!?]$/.test(t) || /^\p{Ll}/u.test(t)) return false;
  if (/@|https?:|university|flops|×|\\times/i.test(t)) return false;
  const letters = t.match(/\p{L}/gu)?.length ?? 0;
  const digits = t.match(/\d/g)?.length ?? 0;
  if (letters < 4 || digits > letters) return false;
  return true;
}

/**
 * Turn per-page lines into blocks.
 *
 * Body lines are unwrapped per page with the same helper the flat extractor
 * uses, so a sentence that crosses a page break still joins and a heading keeps
 * its own line. Each block records the PDF page it started on, which is what an
 * outline destination needs.
 *
 * Call this after `markFurniture`, so running heads and page numbers already
 * carry `role: "furniture"` and are skipped.
 */
export function pdfBlocksFromPages(pages: PdfPage[]): BookBlock[] {
  const blocks: BookBlock[] = [];
  const bodyHeight = documentBodyHeight(pages) || 11;
  const spacing = documentSpacing(pages);
  for (let p = 0; p < pages.length; p++) {
    const page = pages[p]!;
    const lines = page.lines;
    if (lines.length === 0) continue;
    let run: string[] = [];
    const flushRun = () => {
      if (run.length === 0) return;
      for (const para of unwrapPdfLines(run)) {
        const text = para.replace(/\s+/g, " ").trim();
        if (text) blocks.push({ kind: "para", text, source: { page: p } });
      }
      run = [];
    };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (line.role === "furniture" || line.rule) continue;
      const text = line.text.trim();
      if (!text) continue;
      const tall = line.h > bodyHeight * HEADING_HEIGHT_RATIO;
      const spaced = lineGap(page, i) > spacing + 2;
      if (looksLikeHeading(text, tall, lineCentered(page, line), spaced)) {
        flushRun();
        blocks.push({ kind: "heading", level: 1, text, source: { page: p } });
        continue;
      }
      run.push(text);
    }
    flushRun();
  }
  return blocks;
}

/**
 * The block a PDF outline destination starts at.
 *
 * `pageIndex` is 0-based, matching `source.page`. Several outline entries can
 * share a page (arXiv puts Introduction, Background, and Model Architecture on
 * page 2), so the title is looked for among that page's heading blocks first;
 * the page's first block is the fallback.
 */
export function blockForPdfPage(
  blocks: BookBlock[],
  pageIndex: number,
  title = ""
): number {
  const first = blocks.findIndex((block) => block.source?.page === pageIndex);
  if (first < 0) {
    return blocks.length > 0 ? blocks.length - 1 : -1;
  }
  const found = headingOnPage(blocks, first, title);
  return found >= 0 ? found : first;
}

function headingOnPage(blocks: BookBlock[], first: number, title: string): number {
  const wanted = normaliseTitle(title);
  if (!wanted) return -1;
  const page = blocks[first]?.source?.page;
  for (let i = first; i < blocks.length && blocks[i]!.source?.page === page; i++) {
    const block = blocks[i]!;
    if (block.kind !== "heading") continue;
    const printed = normaliseTitle(block.text);
    if (printed === wanted || printed.includes(wanted)) return i;
  }
  return -1;
}

function normaliseTitle(value: string): string {
  return value
    .toLowerCase()
    .replace(/^[\d.]+\s*/, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}
