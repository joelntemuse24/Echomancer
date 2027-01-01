import { takehomeWorkerSecret, takehomeWorkerUrl } from "@/lib/jobs/takehome-worker-client";
import { isEmptyOrSilentAudio } from "@/lib/tts/audio-guard";
import type { ReaderAudio } from "./multipart";

export class ReaderVoiceUnavailable extends Error {}

export async function requestReaderAudio(userId: string, catalogVoiceId: string, text: string, signal: AbortSignal): Promise<ReaderAudio> {
  const url = takehomeWorkerUrl();
  const secret = takehomeWorkerSecret();
  if (!url || !secret) throw new Error("Reader worker unavailable");
  const response = await fetch(`${url}/reader/synthesize`, {
    method: "POST", redirect: "error", cache: "no-store", signal,
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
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
  const audio = new Uint8Array(await response.arrayBuffer());
  if (isEmptyOrSilentAudio(audio)) throw new Error("No audible speech");
  return { audio, mimeType, durationSeconds };
}
