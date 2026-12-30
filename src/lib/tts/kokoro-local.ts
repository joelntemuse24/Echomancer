/**
 * Kokoro served on this host instead of the Modal fleet.
 *
 * `KOKORO_LOCAL=1` means Drew, Walter, Heart, and Arthur come from a
 * process on this box (`scripts/kokoro/server.py`, bound to 127.0.0.1).
 * That changes exactly two things:
 *
 * 1. The take-home worker may point at loopback. `WORKER=1` otherwise
 *    refuses a loopback URL, because the only Kokoro endpoint used to be a
 *    remote app and a local one meant a misconfigured deploy.
 * 2. The fleet is one process with `KOKORO_LOCAL_CONCURRENCY` lanes, not
 *    a Modal fleet. The lane count and the `kokoro` provider-slot cap both
 *    use that number, so the worker cannot ask for more calls than the
 *    server has lanes.
 *
 * The server reads the same two names, so one pair of values keeps the two
 * sides in step. Nothing here changes the audio: the server runs the same
 * `onnx_engine.OnnxEngine.speak` the ONNX container runs.
 */

/** Lanes on this host when `KOKORO_LOCAL_CONCURRENCY` is unset. */
export const KOKORO_LOCAL_CONCURRENCY_DEFAULT = 5;
/**
 * Ceiling on local lanes. Six cores leave one for the worker's ffmpeg and
 * Node, so five is the planned shape; a bigger host may ask for eight.
 */
export const KOKORO_LOCAL_CONCURRENCY_CEILING = 8;

export function kokoroLocalEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.KOKORO_LOCAL === "1";
}

/**
 * Lanes this host serves at once, or null when Kokoro is the Modal fleet.
 *
 * Clamped to 1..{@link KOKORO_LOCAL_CONCURRENCY_CEILING}. The server clamps
 * its own copy to `cores - 1`, so a value too large here still answers 429
 * instead of oversubscribing the box.
 */
export function kokoroLocalConcurrency(
  env: NodeJS.ProcessEnv = process.env
): number | null {
  if (!kokoroLocalEnabled(env)) return null;
  const raw = env.KOKORO_LOCAL_CONCURRENCY?.trim();
  const parsed = raw ? Number(raw) : KOKORO_LOCAL_CONCURRENCY_DEFAULT;
  const n = Number.isFinite(parsed)
    ? Math.floor(parsed)
    : KOKORO_LOCAL_CONCURRENCY_DEFAULT;
  return Math.max(1, Math.min(KOKORO_LOCAL_CONCURRENCY_CEILING, n));
}

/**
 * True when a loopback Kokoro URL is the intended endpoint rather than a
 * misconfiguration. Only the take-home worker's own guard uses this.
 */
export function kokoroLocalLoopbackAllowed(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return kokoroLocalEnabled(env);
}

/**
 * Skip reason for Drew on the local opener daemon. Contabo's daemon at
 * `127.0.0.1:8794` lacks the two-stage ONNX graphs (`drew_pre.onnx` /
 * `drew_dec.onnx`) and refuses Prosody G, so Drew must route to the Modal
 * CPU ONNX fleet, which HAS those graphs. Only an operator who has
 * installed them locally may opt in with `KOKORO_LOCAL_DREW_PROSODY_G=1`.
 */
export const KOKORO_LOCAL_DREW_PROSODY_G_SKIP_REASON =
  "local opener lacks Drew Prosody G two-stage ONNX" as const;

/** True only when the local daemon is known to carry Drew's G graphs. */
export function kokoroLocalDrewProsodyGAllowed(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env.KOKORO_LOCAL_DREW_PROSODY_G === "1";
}
