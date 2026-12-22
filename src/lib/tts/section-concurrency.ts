/**
 * Edge and Google whole-book sections do not use the Fish account, so they
 * do not share the Fish fan-out (4, or 5 when nothing live is in flight).
 * Fish and clones stay on {@link takehomeFanoutCap}.
 *
 * The in-memory halving below is this process only. The same number is
 * written to `provider_throttle` so every other process's slot acquire
 * uses it until it expires. There is no poller.
 */

import {
  clearProviderThrottle,
  EDGE_THROTTLE_TTL_SECONDS,
  writeProviderThrottle,
} from "@/lib/tts/provider-slots";

export const EDGE_GOOGLE_SECTION_CONCURRENCY_DEFAULT = 8;
export const EDGE_GOOGLE_SECTION_CONCURRENCY_MAX = 16;

export function isEdgeOrGoogleProvider(provider?: string | null): boolean {
  const id = provider?.toLowerCase() || "";
  return id === "edge" || id === "google";
}

/**
 * Parallel sections for one Edge or Google book. Default 8, clamped 1–16.
 * A 429 or 503 halves the in-flight count from this starting width.
 */
export function edgeGoogleSectionConcurrency(): number {
  const raw = Number(process.env.TTS_EDGE_GOOGLE_SECTION_CONCURRENCY);
  const chosen =
    Number.isFinite(raw) && raw > 0
      ? Math.floor(raw)
      : EDGE_GOOGLE_SECTION_CONCURRENCY_DEFAULT;
  return Math.max(1, Math.min(EDGE_GOOGLE_SECTION_CONCURRENCY_MAX, chosen));
}

export function isUpstreamThrottle(message: string): boolean {
  return /\b(?:429|503)\b/.test(message) || /too many requests|rate limit/i.test(message);
}

export type InFlightGate = {
  acquire: () => Promise<void>;
  release: () => void;
  shrinkTo: (limit: number) => void;
};

/** Caps how many section requests run at once. `shrinkTo` applies to the next acquire. */
export function createInFlightGate(limit: number): InFlightGate {
  let cap = Number.isFinite(limit) ? Math.max(1, Math.floor(limit) || 1) : Number.POSITIVE_INFINITY;
  let active = 0;
  const waiters: Array<() => void> = [];
  const pump = () => {
    while (waiters.length > 0 && active < cap) {
      active += 1;
      waiters.shift()?.();
    }
  };
  return {
    async acquire() {
      if (active < cap) {
        active += 1;
        return;
      }
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
      });
    },
    release() {
      active = Math.max(0, active - 1);
      pump();
    },
    shrinkTo(next: number) {
      const n = Math.max(1, Math.floor(next) || 1);
      if (n < cap) cap = n;
    },
  };
}

let throttledCap: number | null = null;
let liveGate: InFlightGate | null = null;

export function bindEdgeGoogleGate(gate: InFlightGate | null): void {
  liveGate = gate;
}

/** Configured concurrency, halved after each Edge/Google 429 or 503. */
export function edgeGoogleInFlightLimit(): number {
  const configured = edgeGoogleSectionConcurrency();
  if (throttledCap == null) return configured;
  return Math.max(1, Math.min(configured, throttledCap));
}

export function noteEdgeGoogleThrottle(): number {
  const current = edgeGoogleInFlightLimit();
  const next = Math.max(1, Math.floor(current / 2));
  throttledCap = next;
  liveGate?.shrinkTo(next);
  void writeProviderThrottle("edge", next, EDGE_THROTTLE_TTL_SECONDS).catch(
    () => undefined
  );
  return next;
}

export function resetEdgeGoogleThrottle(): void {
  throttledCap = null;
  liveGate = null;
  void clearProviderThrottle("edge").catch(() => undefined);
}
