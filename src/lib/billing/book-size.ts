/**
 * Book size used for price and the monthly hour quota.
 *
 * The browser may send `charCount`, but that number is not evidence. The
 * stored upload is. A waiting take-home can be created before extract
 * finishes, and that row's count is still zero until the worker reads the
 * real text.
 */

export function storedBookCharCount(
  upload: { char_count?: number | null } | null | undefined,
  fallback = 0
): number {
  const stored = Number(upload?.char_count ?? 0);
  if (Number.isFinite(stored) && stored > 0) return Math.floor(stored);
  const next = Number(fallback);
  if (Number.isFinite(next) && next > 0) return Math.floor(next);
  return 0;
}
