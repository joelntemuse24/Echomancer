/**
 * Alphabetic ligature presentation forms. Full NFKC is wider than this: it
 * also rewrites compatibility characters that are not ligatures. These seven
 * code points are the ones a PDF or a pasted page uses for ff, fi, fl, and st.
 */

const LIGATURES: Record<string, string> = {
  "\uFB00": "ff",
  "\uFB01": "fi",
  "\uFB02": "fl",
  "\uFB03": "ffi",
  "\uFB04": "ffl",
  "\uFB05": "st",
  "\uFB06": "st",
};

/** Expand U+FB00–U+FB06 to the letters they stand for. Other characters stay. */
export function expandTypographicLigatures(text: string): string {
  if (!text) return text;
  return text.replace(/[\uFB00-\uFB06]/g, (ch) => LIGATURES[ch] ?? ch);
}
