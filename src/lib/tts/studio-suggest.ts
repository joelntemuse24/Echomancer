/**
 * Deterministic proper-noun and acronym suggestions for the Pronunciation tab.
 * No model call. Ranked by frequency, capped at a short list.
 */

const STOPWORDS = new Set(
  `
a an the and or but if then else when while of at by for with about against between
into through during before after above below to from up down in out on off over under
again further once here there all any both each few more most other some such no nor
not only own same so than too very can will just should now i you he she it we they
me him her us them my your his its our their this that these those am is are was were
be been being have has had do does did doing would could ought i'm you're he's she's
it's we're they're i've you've we've they've i'd you'd he'd she'd we'd they'd i'll
you'll he'll she'll we'll they'll isn't aren't wasn't weren't hasn't haven't hadn't
doesn't don't didn't won't wouldn't shan't shouldn't can't cannot couldn't mustn't
let's that's who's what's here's there's when's where's why's how's mr mrs ms dr
chapter section part book page volume act scene prologue epilogue appendix
monday tuesday wednesday thursday friday saturday sunday
january february march april may june july august september october november december
`.
    trim()
    .split(/\s+/)
);

export const SUGGESTION_LIMIT = 12;

function alreadySaved(term: string, saved: readonly string[]): boolean {
  const needle = term.toLowerCase();
  return saved.some((phrase) => phrase.trim().toLowerCase() === needle);
}

function pushCount(counts: Map<string, number>, raw: string): void {
  const term = raw.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9'-]+$/g, "");
  if (term.length < 2 || term.length > 40) return;
  if (STOPWORDS.has(term.toLowerCase())) return;
  counts.set(term, (counts.get(term) ?? 0) + 1);
}

export function suggestPronunciationTerms(
  text: string,
  savedPhrases: readonly string[] = [],
  limit = SUGGESTION_LIMIT
): string[] {
  const counts = new Map<string, number>();
  const sentences = text.split(/(?<=[.!?])\s+/);
  for (const sentence of sentences) {
    const tokens = sentence.trim().split(/\s+/);
    tokens.forEach((token, index) => {
      const clean = token.replace(/^["'“‘(\[]+|["'”’)\].,!?;:]+$/g, "");
      if (!clean) return;
      if (/^[A-Z]{2,6}$/.test(clean)) {
        pushCount(counts, clean);
        return;
      }
      if (/^[A-Za-z]+(?:-[A-Za-z]+)+$/.test(clean) && /[A-Z]/.test(clean)) {
        pushCount(counts, clean);
        return;
      }
      if (/[A-Z].*[A-Z]|[a-z][A-Z]|\d/.test(clean) && /[A-Za-z]/.test(clean) && clean.length >= 3) {
        if (!/^[A-Z][a-z]+$/.test(clean)) pushCount(counts, clean);
      }
      if (index === 0) return;
      if (/^[A-Z][a-z]+(?:'[A-Za-z]+)?$/.test(clean)) {
        pushCount(counts, clean);
      }
    });
  }
  return [...counts.entries()]
    .filter(([term]) => !alreadySaved(term, savedPhrases))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, Math.max(1, Math.min(limit, SUGGESTION_LIMIT)))
    .map(([term]) => term);
}
