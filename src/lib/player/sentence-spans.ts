/** A sentence ends here unless the period belongs to a title or initial. */
const ABBREV_BEFORE_PERIOD =
  /(?:^|\s)(?:mr|mrs|ms|dr|st|jr|sr|vs|etc)\.?$/i;

function skipWhitespace(text: string, from: number): number {
  let i = Math.max(0, Math.min(text.length, from));
  while (i < text.length && /\s/.test(text[i]!)) i += 1;
  return i;
}

/**
 * Sentence boundaries as readable-text offsets. Abbreviations (Mr., Dr.,
 * St., …) do not split. Offsets are stable: callers store them, so the
 * client maps time without the section text.
 */
export function sentenceSpans(text: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  // Sentence punctuation ends a span at the mark itself (the following
  // whitespace belongs to the boundary); a blank line also ends a span even
  // with no punctuation, so headings split into their own sentence.
  const re = /(?:[.!?…]+["”’)\]]*(?=\s|$)|\n[ \t]*\n+)/g;
  let start = skipWhitespace(text, 0);
  let match: RegExpExecArray | null;
  const pushTo = (end: number) => {
    let trimmedEnd = end;
    while (trimmedEnd > start && /\s/.test(text[trimmedEnd - 1]!)) trimmedEnd -= 1;
    if (trimmedEnd > start) spans.push({ start, end: trimmedEnd });
    start = skipWhitespace(text, end);
  };
  while ((match = re.exec(text))) {
    const paragraphBreak = match[0].includes("\n");
    if (!paragraphBreak) {
      const before = text.slice(Math.max(0, match.index - 5), match.index + 1);
      if (ABBREV_BEFORE_PERIOD.test(before)) continue;
    }
    pushTo(paragraphBreak ? match.index : match.index + match[0].length);
  }
  pushTo(text.length);
  return spans;
}
