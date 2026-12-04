/**
 * Browser side of a shared warm. The request carries no provider secret.
 * Navigation does not wait on it.
 */

import { readStockVoicePick } from "@/lib/stock-voice-pick";
import { isKokoroCpuVoiceId } from "@/lib/tts/kokoro-voice-ids";

/**
 * What a picker selection may warm on the shared CPU apps.
 *
 * Kokoro narrators warm their CPU app. A clone does not use this path.
 * A saved clone warms OmniVoice through `requestOmniVoicePrewarm`, which
 * never starts S2 and never runs for Drew.
 */
export function capacityWarmForVoiceSelect(
  voiceId: string
): { voiceId: string; reason: "voice" } | null {
  if (!voiceId || voiceId.startsWith("clone:")) return null;
  if (!isKokoroCpuVoiceId(voiceId)) return null;
  return { voiceId, reason: "voice" };
}

/**
 * One browser warm. A re-selection in this tab joins the request already
 * sent. A reload or another tab is the server claim. A stock id, including
 * Drew, does not leave the browser.
 */
const OMNIVOICE_CLIENT_WARM_MS = 180_000;
let omnivoiceWarmInflight = false;
let omnivoiceWarmUntil = 0;

export function resetOmniVoicePrewarmClientForTests(): void {
  omnivoiceWarmInflight = false;
  omnivoiceWarmUntil = 0;
}

export function requestOmniVoicePrewarm(voiceId: string): void {
  if (!voiceId.startsWith("clone:")) return;
  if (omnivoiceWarmInflight || Date.now() < omnivoiceWarmUntil) return;
  omnivoiceWarmInflight = true;
  void fetch("/api/capacity/omnivoice-warm", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ voiceId }),
    keepalive: true,
  })
    .then((res) => {
      if (res.ok) omnivoiceWarmUntil = Date.now() + OMNIVOICE_CLIENT_WARM_MS;
    })
    .catch(() => {})
    .finally(() => {
      omnivoiceWarmInflight = false;
    });
}

export function requestCapacityWarm(input: {
  voiceId?: string | null;
  reason: "create" | "voice";
}): void {
  void fetch("/api/capacity/warm", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      voiceId: input.voiceId ?? null,
      reason: input.reason,
    }),
    keepalive: true,
  }).catch(() => {});
}

/**
 * Warm CPU, and Kokoro when that is the saved voice. A saved clone still
 * posts this create warm: the server answers with CPU only, and the clone
 * GPU starts on the first synthesis after the book is submitted.
 * Navigation does not wait on it.
 */
export function prepareNewAudiobook(): void {
  const pick = readStockVoicePick();
  requestCapacityWarm({
    voiceId: pick?.catalogVoiceId ?? null,
    reason: "create",
  });
}
