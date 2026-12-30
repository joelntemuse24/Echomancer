/**
 * When a warm POST answered, measured at the responder — not when this
 * process got around to processing the reply.
 *
 * A busy event loop (a big book's text prep) can process a warm response
 * tens of seconds after it arrived. Timing the hold from `Date.now()` at
 * processing time then stretches the idle window past the container's real
 * scaledown and drops the pings that were due in between. The HTTP `Date`
 * header is the responder's send time at one-second resolution, on the same
 * epoch as `Date.now()`, so it survives a late processing. It is used only
 * when sane: a responder clock can sit a little either side of this one, so
 * a generous skew bound rejects garbage while accepting a reply that was
 * processed late. Anything else falls back to when the response settled.
 */

export const WARM_DATE_SKEW_MS = 60_000;

export function responseAnsweredAt(
  response: { headers: { get(name: string): string | null } } | null | undefined,
  postedAt: number,
  settledAt: number
): number {
  const raw = response?.headers.get("date");
  if (!raw) return settledAt;
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) return settledAt;
  if (parsed < postedAt - WARM_DATE_SKEW_MS || parsed > settledAt + WARM_DATE_SKEW_MS) {
    return settledAt;
  }
  return parsed;
}
