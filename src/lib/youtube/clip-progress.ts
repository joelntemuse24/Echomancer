/**
 * Quiet fill for the server clip wait. It stays under 1 until the voice is ready.
 */

export type ClipWaitPhase = "starting" | "fetching" | "fallback" | "preparing";

export function clipWaitProgress(elapsedMs: number, phase: ClipWaitPhase): number {
  const elapsed = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0;
  switch (phase) {
    case "preparing":
      return Math.min(0.95, 0.72 + Math.min(1, elapsed / 20_000) * 0.23);
    case "starting":
      return Math.min(0.12, (elapsed / 4_000) * 0.12);
    case "fallback":
      // Same clock as fetching, with a slightly higher cap so the bar
      // never steps backward and stays under preparing.
      return Math.min(0.71, (elapsed / 40_000) * 0.71);
    case "fetching":
      return Math.min(0.7, (elapsed / 40_000) * 0.7);
    default: {
      const exhaustive: never = phase;
      return exhaustive;
    }
  }
}

export function clipPhaseFromStatus(
  status: string | null | undefined,
  phase: string | null | undefined
): ClipWaitPhase {
  if (!status || status === "queued") return "starting";
  if (phase === "preparing") return "preparing";
  if (phase === "fallback") return "fallback";
  return "fetching";
}
