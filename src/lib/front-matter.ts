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
    String.raw`\blibrary of congress\b`,
    String.raw`\ball rights reserved\b`,
    String.raw`\bisbn(?:-1[03])?\b`,
    String.raw`\bp\.\s*cm\b`,
    String.raw`^cip\b`,
  ].join("|"),
  "i"
);

/** Inverted catalog author line: `TOCQUEVILLE, ALEXIS DE`. */
const INVERTED_AUTHOR_RE =
  /^[\p{Lu}][\p{Lu}\s.'’-]+,\s+[\p{Lu}][\p{Lu}\s.'’-]+$/u;

const CONTENTS_LABEL_RE = /^(?:table of )?contents\.?$/i;

const CHAPTERISH_RE =
  /^(?:chapter|part|book|volume|section|letter|act|scene)\b|^(?:\d{1,3}|[ivxlcdm]{1,8})[.:)]\s+\S/i;

export function isCatalogingLine(text: string): boolean {
  const t = text.replace(/\s+/g, " ").trim();
  if (!t) return false;
  if (/^ISBN\b/i.test(t)) return true;
  if (/^(?:copyright|©)\b/i.test(t) && t.length <= 160) return true;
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
    if (!looksLikeTocRow(paragraphs[i]!.text) && !CONTENTS_LABEL_RE.test(paragraphs[i]!.text)) {
      i += 1;
      continue;
    }
    let end = i;
    let rows = 0;
    while (end < paragraphs.length) {
      const text = paragraphs[end]!.text;
      if (looksLikeTocRow(text) || CONTENTS_LABEL_RE.test(text) || text.length === 0) {
        if (looksLikeTocRow(text) || CONTENTS_LABEL_RE.test(text)) rows += 1;
        end += 1;
        continue;
      }
      break;
    }
    const inOpening = paragraphs[i]!.start <= spoken.length * 0.25;
    if (rows >= 5 && (inOpening || CONTENTS_LABEL_RE.test(paragraphs[i]!.text))) {
      for (let j = i; j < end; j++) skip.add(j);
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
