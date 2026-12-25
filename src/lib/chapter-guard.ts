/**
 * Reject a heuristic chapter list that cannot be the book's structure.
 *
 * A copyright page that leaked five catalog lines, or an Introduction that
 * swallowed most of a long book while the remaining markers sit in the
 * endnotes, is worse than labelled length parts. Structured sources (PDF
 * outline, EPUB spine, Kindle TOC, DOCX headings) are never second-guessed
 * here: the source named those chapters.
 */

import type { BookChapter } from "@/lib/book-chapters";

const HEURISTIC_SOURCES = new Set(["heading-lines", "printed-toc", "pdf-layout"]);

export function isHeuristicChapterSource(source: string): boolean {
  return HEURISTIC_SOURCES.has(source);
}

function flatten(chapters: BookChapter[]): BookChapter[] {
  const out: BookChapter[] = [];
  const walk = (nodes: BookChapter[]) => {
    for (const node of nodes) {
      out.push(node);
      if (node.children?.length) walk(node.children);
    }
  };
  walk(chapters);
  return out.sort((a, b) => a.charStart - b.charStart);
}

function spanOf(chapter: BookChapter, nextStart: number, end: number): number {
  const stop = Math.min(chapter.charEnd || nextStart, nextStart, end);
  return Math.max(0, stop - chapter.charStart);
}

/**
 * True when a heuristic outline is bunched at the front, or one chapter
 * swallowed most of a long book while the rest cluster at the back.
 */
export function outlineLooksDegenerate(
  spoken: string,
  chapters: BookChapter[]
): boolean {
  const flat = flatten(chapters);
  if (flat.length < 2 || spoken.length < 2_000) return false;
  const end = spoken.length;

  const early = flat.filter((chapter) => chapter.charStart <= end * 0.005);
  if (early.length >= 3) return true;

  let longest = 0;
  for (let i = 0; i < flat.length; i++) {
    const next = flat[i + 1]?.charStart ?? end;
    longest = Math.max(longest, spanOf(flat[i]!, next, end));
  }
  if (longest <= end * 0.75) return false;

  const tail = flat.filter((chapter) => chapter.charStart >= end * 0.9);
  const others = flat.length - 1;
  return others >= 2 && tail.length >= Math.ceil(others * 0.6);
}
