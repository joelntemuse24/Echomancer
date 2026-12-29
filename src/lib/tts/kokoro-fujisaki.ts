/**
 * Fujisaki prosody for Arthur, Heart, and Walter. Drew stays on Prosody G.
 * The torch forward edits F0 and pred_dur before the decoder. ONNX cannot:
 * the exported graph returns waveform and duration only.
 *
 * On unless `KOKORO_FUJISAKI` is `0`, `false`, `off`, or `no`. That rollback
 * restores Arthur's Track 8 path and stock Heart and Walter.
 */

export const KOKORO_FUJISAKI_ID = "fujisaki-v1";
export const KOKORO_FUJISAKI_SUFFIX = "-fujisaki1";
export const KOKORO_FUJISAKI_HEADER = "x-kokoro-prosody";

type FujisakiEnv = {
  KOKORO_FUJISAKI?: string;
  KOKORO_RUNTIME?: string;
  readonly [key: string]: string | undefined;
};

export function kokoroFujisakiEnabled(env: FujisakiEnv = process.env): boolean {
  const raw = (env.KOKORO_FUJISAKI ?? "").trim().toLowerCase();
  return raw !== "0" && raw !== "false" && raw !== "off" && raw !== "no";
}

/** Request field. Omitted on rollback so an older container stays on its previous forward. */
export function kokoroFujisakiField(
  env: FujisakiEnv = process.env
): typeof KOKORO_FUJISAKI_ID | undefined {
  return kokoroFujisakiEnabled(env) ? KOKORO_FUJISAKI_ID : undefined;
}

export function kokoroFujisakiSuffix(env: FujisakiEnv = process.env): string {
  return kokoroFujisakiEnabled(env) ? KOKORO_FUJISAKI_SUFFIX : "";
}

/**
 * ONNX cannot apply Fujisaki. A CPU fallback in that state would either
 * refuse the request or, on an older image, speak stock audio.
 */
export function kokoroFujisakiCpuBlocked(env: FujisakiEnv = process.env): boolean {
  const runtime = (env.KOKORO_RUNTIME ?? "").trim().toLowerCase();
  return kokoroFujisakiEnabled(env) && runtime === "onnx";
}

export const KOKORO_FUJISAKI_CPU_BLOCKED =
  "Kokoro Fujisaki prosody needs the L4 or KOKORO_RUNTIME=torch";

/** Null when the response carries the Fujisaki proof header. */
export function kokoroFujisakiMismatch(
  headers: { get(name: string): string | null },
  env: FujisakiEnv = process.env
): string | null {
  if (!kokoroFujisakiEnabled(env)) return null;
  const spoken = headers.get(KOKORO_FUJISAKI_HEADER);
  if (spoken === KOKORO_FUJISAKI_ID) return null;
  return `Kokoro endpoint prosody was ${spoken ?? "unknown"}, not ${KOKORO_FUJISAKI_ID}. The audio was not stored.`;
}
