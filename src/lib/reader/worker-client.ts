import { takehomeWorkerSecret, takehomeWorkerUrl } from "@/lib/jobs/takehome-worker-client";
import { isEmptyOrSilentAudio } from "@/lib/tts/audio-guard";
import type { ReaderAudio } from "./multipart";

export class ReaderVoiceUnavailable extends Error {}

export async function requestReaderAudio(userId: string, catalogVoiceId: string, text: string, signal: AbortSignal, prefix: boolean): Promise<ReaderAudio & { sourceEnd: number }> {
  const url = takehomeWorkerUrl();
  const secret = takehomeWorkerSecret();
  if (!url || !secret) throw new Error("Reader worker unavailable");
  const response = await fetch(`${url}/reader/synthesize`, {
    method: "POST", redirect: "error", cache: "no-store", signal,
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json",
      ...(prefix ? { "X-Reader-Delivery": "prefix" } : {}) },
    body: JSON.stringify({ userId, catalogVoiceId, text }),
  });
  if (!response.ok && response.headers.get("content-type")?.startsWith("application/json")) {
    const code = (await response.json().catch(() => null))?.code;
    if (code === "VOICE_UNAVAILABLE" || code === "VOICE_NOT_FOUND") throw new ReaderVoiceUnavailable();
    throw new Error("Reader worker unavailable");
  }
  const durationSeconds = Number(response.headers.get("x-audio-duration-seconds"));
  const mimeType = response.headers.get("content-type")?.split(";")[0]?.trim();
  if (!response.ok || mimeType !== "audio/mpeg" || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    await response.body?.cancel();
    throw new Error("Reader worker did not return measured audio");
  }
  // Legacy workers return one complete MP3. A present but malformed count
  // must never be treated as a claim for the entire submitted suffix.
  const count = response.headers.get("x-reader-source-end");
  const sourceEnd = count === null ? text.length : Number(count);
  if ((count !== null && !/^[1-9]\d*$/.test(count)) || !Number.isSafeInteger(sourceEnd) ||
      (!prefix && sourceEnd !== text.length) || sourceEnd > text.length || !text.slice(0, sourceEnd).trim() ||
      (sourceEnd < text.length && (!text.slice(sourceEnd).trim() ||
        /[\uD800-\uDBFF]/.test(text[sourceEnd - 1]!) && /[\uDC00-\uDFFF]/.test(text[sourceEnd]!)))) {
    await response.body?.cancel();
    throw new Error("Invalid reader source range");
  }
  const audio = new Uint8Array(await response.arrayBuffer());
  if (isEmptyOrSilentAudio(audio)) throw new Error("No audible speech");
  return { audio, mimeType, durationSeconds, sourceEnd };
}
