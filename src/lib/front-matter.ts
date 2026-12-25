/**
 * Front-matter and printed-contents regions, marked before heading detection.
 *
 * Copyright pages, Library of Congress CIP blocks, and a dense printed Table
 * of Contents all look like chapter lists to a heading regex: short lines,
 * often in capitals, sometimes numbered. They are packaging, not chapters.
 *
 * The marks here only affect *detection*. The words stay in the narration.
 */

import { isContentsEntryLine } from "@/lib/tts/speakable-text";

const CATALOGING_RE = new RegExp(
  [
    String.raw`\bincludes bibliographical references\b`,
    String.raw`\bprinted library materials\b`,
    String.raw`\bcatalogu?ing[- ]in[- ]publication\b`,
    String.raw`\blibrary of congress catalog(?:u?ing|ue)?\b`,
    String.raw`\ball rights reserved\b`,
    String.raw`\bp\.\s*cm\b`,
    String.raw`^cip\b`,
  ].join("|"),
  "i"
);

const ISBN_METADATA_RE =
  /^(?:ISBN(?:-1[03])?\b[:\s-]*)?(?:97[89][-\s]?)?\d(?:[-\s]?\d){8,}[\dXx]\b|^ISBN(?:-1[03])?\s*[:#]/i;

const COPYRIGHT_METADATA_RE =
  /^(?:copyright\s*©|©|\(c\)|copyright\s+(?:©\s*)?(?:19|20)\d{2}\b|copyright\b.{0,80}\ball rights reserved\b)/i;

/** Inverted catalog author line: `TOCQUEVILLE, ALEXIS DE`. */
const INVERTED_AUTHOR_RE =
  /^[\p{Lu}][\p{Lu}\s.'’-]+,\s+[\p{Lu}][\p{Lu}\s.'’-]+$/u;

const CONTENTS_LABEL_RE = /^(?:table of )?contents\.?$/i;

const CHAPTERISH_RE =
  /^(?:chapter|part|book|volume|section|letter|act|scene)\b|^(?:\d{1,3}|[ivxlcdm]{1,8})[.:)]\s+\S/i;

export function isCatalogingLine(text: string): boolean {
  const t = text.replace(/\s+/g, " ").trim();
  if (!t) return false;
  if (ISBN_METADATA_RE.test(t) && t.length <= 80) return true;
  if (COPYRIGHT_METADATA_RE.test(t) && t.length <= 160) return true;
  if (
    /^library of congress catalog(?:u?ing|ue)?(?:[- ]in[- ]publication)?(?:\s+data)?\b/i.test(t) &&
    t.length <= 200
  ) {
    return true;
  }
  if (CATALOGING_RE.test(t) && t.length <= 200) return true;
  if (INVERTED_AUTHOR_RE.test(t) && t.length <= 80) return true;
  return false;
}

function looksLikeTocRow(text: string): boolean {
  const t = text.replace(/\s+/g, " ").trim();
  if (!t || t.length > 160) return false;
  if (CONTENTS_LABEL_RE.test(t)) return true;
  if (isContentsEntryLine(t)) return true;
  if (CHAPTERISH_RE.test(t) && /\d{1,4}\s*$/.test(t) && t.length <= 80) return true;
  return false;
}

function looksLikePlainTocEntry(text: string): boolean {
  const t = text.replace(/\s+/g, " ").trim();
  if (!t || t.length > 80) return false;
  if (looksLikeTocRow(t)) return true;
  return CHAPTERISH_RE.test(t) && !/[.!?]$/.test(t);
}

function paragraphList(spoken: string): { text: string; start: number }[] {
  const text = spoken.replace(/\r\n/g, "\n");
  const out: { text: string; start: number }[] = [];
  const re = /\S[\s\S]*?(?=\n\s*\n|$)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    out.push({ text: match[0]!.replace(/\s+/g, " ").trim(), start: match.index });
  }
  return out;
}

export type DetectionMask = {
  skip: Set<number>;
  paragraphs: { text: string; start: number }[];
};

/**
 * Paragraphs that sit in a copyright/CIP block or a dense printed contents
 * region. Heading detection consults this mask and leaves those lines alone.
 */
export function frontMatterMask(spoken: string): DetectionMask {
  const paragraphs = paragraphList(spoken);
  const skip = new Set<number>();
  if (paragraphs.length === 0) return { skip, paragraphs };

  const openingLimit = Math.max(12, Math.ceil(paragraphs.length * 0.12));
  let catalogRun = 0;
  for (let i = 0; i < Math.min(paragraphs.length, openingLimit); i++) {
    const text = paragraphs[i]!.text;
    if (isCatalogingLine(text) || CONTENTS_LABEL_RE.test(text)) {
      skip.add(i);
      catalogRun += 1;
      continue;
    }
    if (catalogRun >= 2) break;
    catalogRun = 0;
  }

  let i = 0;
  while (i < paragraphs.length) {
    const startText = paragraphs[i]!.text;
    if (!looksLikePlainTocEntry(startText) && !CONTENTS_LABEL_RE.test(startText)) {
      i += 1;
      continue;
    }
    let end = i;
    let rows = 0;
    while (end < paragraphs.length) {
      const text = paragraphs[end]!.text;
      if (looksLikePlainTocEntry(text) || CONTENTS_LABEL_RE.test(text) || text.length === 0) {
        if (looksLikePlainTocEntry(text) || CONTENTS_LABEL_RE.test(text)) rows += 1;
        end += 1;
        continue;
      }
      break;
    }
    const labelled = CONTENTS_LABEL_RE.test(startText);
    const inOpening = paragraphs[i]!.start <= spoken.length * 0.25;
    if ((labelled && rows >= 3) || (rows >= 5 && inOpening)) {
      // Contents rows are followed by more short headings. The body opens at
      // the last heading cluster that reaches prose: `BOOK ONE` then
      // `CHAPTER I` then a paragraph, not the matching contents rows above.
      let stop = end;
      if (stop > i && stop < paragraphs.length && paragraphs[stop]!.text.length > 80) {
        stop -= 1;
        while (stop > i) {
          const prev = paragraphs[stop - 1]!.text;
          if (looksLikePlainTocEntry(prev) && /^(?:book|part|volume)\b/i.test(prev)) {
            stop -= 1;
            continue;
          }
          break;
        }
      }
      for (let j = i; j < stop; j++) skip.add(j);
    }
    i = Math.max(end, i + 1);
  }

  return { skip, paragraphs };
}

export function headingFlagsWithoutFrontMatter(
  spoken: string,
  paragraphs: string[],
  flags: boolean[]
): boolean[] {
  const { skip, paragraphs: masked } = frontMatterMask(spoken);
  return flags.map((flag, i) => {
    if (!flag) return false;
    const text = (paragraphs[i] ?? "").replace(/\s+/g, " ").trim();
    if (isCatalogingLine(text) || isContentsEntryLine(text)) return false;
    if (masked.length === paragraphs.length && skip.has(i)) return false;
    return true;
  });
}
