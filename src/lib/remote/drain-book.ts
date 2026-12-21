import {
  haltBook,
  releaseJobFlights,
  remoteFlights,
  type DrainReport,
} from "@/lib/remote/layer";
import { abortOmniVoiceFetches } from "@/lib/tts/providers/omnivoice";


export function bookCallIds(jobId: string): string[] {
  const ids = new Set<string>();
  for (const flight of remoteFlights()) {
    if (flight.jobId !== jobId) continue;
    if (flight.status !== "running" && flight.status !== "still_live") continue;
    if (flight.callId) ids.add(flight.callId);
  }
  return [...ids];
}

export function otherLiveBookCount(jobId: string): number {
  const books = new Set<string>();
  for (const flight of remoteFlights()) {
    if (!flight.jobId || flight.jobId === jobId) continue;
    if (flight.status !== "running" && flight.status !== "still_live") continue;
    books.add(flight.jobId);
  }
  return books.size;
}

/**
 * Stop one book's in-flight clone calls.
 *
 * OmniVoice fetches are aborted in this process. There is no shared
 * autoscaler to brake.
 */
export async function drainBookCalls(jobId: string, reason: string): Promise<DrainReport | null> {
  haltBook(jobId, reason);
  abortOmniVoiceFetches(jobId);
  releaseJobFlights(jobId);
  return null;
}
