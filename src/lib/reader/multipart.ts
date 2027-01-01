import { randomUUID } from "node:crypto";

export type ReaderAudio = { audio: Uint8Array; durationSeconds: number; mimeType: string };
export type ReaderEvent =
  | { type: "session"; sessionId: string; voice: string; audioFormat: "audio/mpeg" }
  | { type: "audio"; sequence: number; sentenceIndex: number; start: number; end: number; more: boolean; resumeToken?: string; durationSeconds: number; mimeType: string }
  | { type: "completed" }
  | { type: "failed" | "quota_reached" | "cancelled"; error: string; code: string };

export function readerStream(request: Request, sessionId: string, voice: string,
  run: (emit: (event: ReaderEvent, bytes?: Uint8Array) => void, signal: AbortSignal) => Promise<void>) {
  const boundary = randomUUID();
  const encoder = new TextEncoder();
  const cancel = new AbortController();
  const signal = AbortSignal.any([request.signal, cancel.signal]);
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      function part(mime: string, data: Uint8Array) {
        controller.enqueue(encoder.encode(`--${boundary}\r\nContent-Type: ${mime}\r\nContent-Length: ${data.byteLength}\r\n\r\n`));
        controller.enqueue(data);
        controller.enqueue(encoder.encode("\r\n"));
      }
      function emit(event: ReaderEvent, bytes?: Uint8Array) {
        if (cancel.signal.aborted) return;
        part("application/json", encoder.encode(JSON.stringify(event)));
        if (event.type === "audio" && bytes) part(event.mimeType, bytes);
      }
      emit({ type: "session", sessionId, voice, audioFormat: "audio/mpeg" });
      try {
        await run(emit, signal);
      } catch {
        emit(signal.aborted
          ? { type: "cancelled", code: "CANCELLED", error: "Reading stopped." }
          : { type: "failed", code: "READER_FAILED", error: "Couldn't read this sentence. Try again." });
      } finally {
        if (!cancel.signal.aborted) {
          controller.enqueue(encoder.encode(`--${boundary}--\r\n`));
          controller.close();
        }
      }
    },
    cancel() { cancel.abort(); },
  });
  return new Response(body, { headers: {
    "Content-Type": `multipart/mixed; boundary=${boundary}`,
    "Cache-Control": "private, no-store, no-transform",
    "X-Content-Type-Options": "nosniff",
  } });
}
