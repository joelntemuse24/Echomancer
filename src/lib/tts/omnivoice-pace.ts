/**
 * The pace of a clone's reference clip against its whole sample.
 *
 * Asked of the OmniVoice container once, when a clone's reference is built,
 * and stored with the clone, so a book renders with no extra work. The
 * container tokenizes the clip and the sample the way a render prepares its
 * reference, asks the model's own duration estimator how long the clip's words
 * should take at the sample's pace, and returns the clip's length over that.
 * See `_pace` in `modal/omnivoice_worker.py`.
 */

import { omnivoiceBatchUrl } from "@/lib/tts/providers/omnivoice";
import { omnivoiceTimeoutMs } from "@/lib/tts/providers/omnivoice-config";

export type PaceAudio = { audio: Buffer; transcript: string };

/**
 * The pace multiplier, or null when the container cannot say (not configured,
 * busy, unreachable, or a reply without a number). The caller then renders at
 * the clip's own pace and measures again on the next use.
 */
export async function measureOmniVoicePace(
  clip: PaceAudio,
  sample: PaceAudio,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<number | null> {
  try {
    const url = omnivoiceBatchUrl(env);
    const token = (env.OMNIVOICE_TOKEN || "").trim();
    if (!token) return null;
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "x-echomancer-token": token,
      },
      body: JSON.stringify({
        pace: true,
        reference_audio_base64: clip.audio.toString("base64"),
        reference_transcript: clip.transcript,
        sample_audio_base64: sample.audio.toString("base64"),
        sample_transcript: sample.transcript,
      }),
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(omnivoiceTimeoutMs(env))])
        : AbortSignal.timeout(omnivoiceTimeoutMs(env)),
    });
    if (!response.ok) {
      console.warn(`[omnivoice-pace] HTTP ${response.status}`);
      return null;
    }
    const payload = (await response.json().catch(() => null)) as { pace?: unknown } | null;
    const pace = payload?.pace;
    return typeof pace === "number" && Number.isFinite(pace) && pace > 0 ? pace : null;
  } catch (err) {
    console.warn(`[omnivoice-pace] ${err instanceof Error ? err.message : "failed"}`);
    return null;
  }
}
