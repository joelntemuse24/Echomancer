/**
 * One fetch admission for Fish, Kokoro, and Modal CPU.
 *
 * A completed HTTP response, including 429 and 5xx, is retryable. An abort
 * of these HTTP calls is also retryable: the section budget is the clock,
 * and this wrapper does not add another one. still_live is reserved for a
 * Modal spawn whose function-call id may still be running.
 */

import { RemoteCallRefused, runRemoteCall, type RemotePath, type RemoteProvider } from "@/lib/remote/layer";
import { kokoroGpuFetch } from "@/lib/tts/kokoro-gpu-fetch";

export function remoteSectionKey(section: string | number | undefined, text: string): string {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const piece = (hash >>> 0).toString(36);
  return `${section ?? "x"}:${piece}`;
}

export async function remoteFetch(opts: {
  provider: RemoteProvider;
  path?: RemotePath;
  jobId?: string;
  section: string;
  url: string;
  init: RequestInit;
}): Promise<Response> {
  // Without a book identity the flight key is just the text hash. Two
  // callers (even different voices) must never join the same Response.
  if (opts.provider === "kokoro" && !opts.jobId) return fetch(opts.url, opts.init);
  return runRemoteCall({
    provider: opts.provider,
    path: opts.path ?? "book",
    jobId: opts.jobId,
    sections: [opts.section],
    signal: opts.init.signal ?? undefined,
    abortSettlesAs: "failure",
    execute: async ({ signal, setCallId }) => {
      const gpuInit = { ...opts.init, signal };
      const response =
        opts.provider === "kokoro-gpu"
          ? await kokoroGpuFetch(opts.url, gpuInit)
          : await fetch(opts.url, gpuInit);
      const callId =
        response.headers.get("x-modal-function-call-id") ||
        response.headers.get("modal-function-call-id");
      if (callId) setCallId(callId);
      return response;
    },
  });
}

/** A cancel never reached a container. in_flight may still be running. */
export function remoteCallRefusal(err: unknown): "cancelled" | "in_flight" | null {
  return err instanceof RemoteCallRefused ? err.code : null;
}

export function remoteCallStillLive(err: unknown): boolean {
  return remoteCallRefusal(err) === "in_flight";
}
