/**
 * Upload-triggered GPU warm-ups.
 *
 * Starting an upload (presign or paste) is the first moment a book exists,
 * so the Kokoro warm is dispatched then and Modal startup overlaps the
 * browser PUT, extraction, and prep instead of starting at section 0.
 * The OmniVoice warm follows only for a person who actually has a clone:
 * an explicit `clone:` voice id passed with the upload (ownership-checked,
 * as the capacity warm route does) or any live clone on the account. A
 * stock-only person never starts the OmniVoice GPU from an upload.
 *
 * Fire-and-forget: dispatched through `after()` where a request scope
 * exists, and every failure is swallowed, so a warm can never block or
 * fail the upload response.
 */

import { after } from "next/server";
import { dispatchKokoroPrewarm } from "@/lib/tts/kokoro-prewarm";
import { dispatchOmniVoicePrewarm } from "@/lib/tts/omnivoice-prewarm";
import {
  getClonedVoiceForUser,
  userHasClonedVoice,
} from "@/lib/turso/cloned-voices";

async function userHasCloneForUpload(
  userId: string,
  voiceId?: string | null
): Promise<boolean> {
  const candidate = voiceId?.trim() ?? "";
  if (candidate.startsWith("clone:")) {
    const clone = await getClonedVoiceForUser(
      userId,
      candidate.slice("clone:".length)
    ).catch(() => null);
    return Boolean(clone);
  }
  return userHasClonedVoice(userId).catch(() => false);
}

/**
 * Dispatch upload-complete GPU warms without awaiting them on the upload
 * path. Safe to call on every upload start; the worker-side warms dedupe
 * against any page warm already in flight.
 */
export function fireUploadPrewarm(
  userId: string,
  voiceId?: string | null
): void {
  const run = async (): Promise<void> => {
    try {
      const kokoro = dispatchKokoroPrewarm(userId).catch(() => undefined);
      const omnivoice = (async () => {
        if (!(await userHasCloneForUpload(userId, voiceId))) return;
        await dispatchOmniVoicePrewarm(userId).catch(() => undefined);
      })();
      await Promise.allSettled([kokoro, omnivoice]);
    } catch {
      // A warm is an optimization only. It must never surface on upload.
    }
  };
  try {
    // `after` keeps the POSTs alive after the JSON response on Vercel.
    // It does not delay that response.
    after(run);
  } catch {
    // Outside a request scope (unit tests): still start the warm.
    void run();
  }
}
