import type { IncomingMessage, ServerResponse } from "node:http";
import { isDurableUserId } from "@/lib/auth/session";
import { VERCEL_FUNCTION_BODY_LIMIT_BYTES } from "@/lib/document-formats";
import { AppError } from "@/lib/errors";
import { synthesizeReaderPrefix, synthesizeReaderSentence } from "@/lib/reader/synthesize";
import { authorizeWorkerRequest } from "@/worker/auth";

export async function handleReaderSynthesis(req: IncomingMessage, res: ServerResponse) {
  res.setHeader("cache-control", "private, no-store");
  function fail(status: number, code: string) {
    if (res.destroyed) return;
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ code }));
  }
  const first = (value: string | string[] | undefined) => Array.isArray(value) ? value[0] : value;
  if (!authorizeWorkerRequest({
    authorization: req.headers.authorization,
    workerSecret: first(req.headers["x-worker-secret"]),
    internalSecret: first(req.headers["x-internal-secret"]),
  })) return fail(401, "UNAUTHORIZED");

  const controller = new AbortController();
  const cancel = () => controller.abort();
  res.once("close", cancel);
  try {
    // A selection can exceed the worker's 16 KiB job-notification envelope.
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      bytes += chunk.length;
      if (bytes > VERCEL_FUNCTION_BODY_LIMIT_BYTES) {
        req.resume();
        return fail(413, "PAYLOAD_TOO_LARGE");
      }
      chunks.push(chunk);
    }
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return fail(400, "INVALID_REQUEST");
    }
    const { userId, catalogVoiceId, text } = body ?? {};
    if (typeof userId !== "string" || !isDurableUserId(userId) ||
        typeof catalogVoiceId !== "string" || !catalogVoiceId.trim() ||
        typeof text !== "string" || !text.trim()) return fail(400, "INVALID_REQUEST");
    if (res.destroyed) return;
    const input = { userId, catalogVoiceId, text, signal: controller.signal };
    const result = req.headers["x-reader-delivery"] === "prefix"
      ? await synthesizeReaderPrefix(input)
      : await synthesizeReaderSentence(input);
    if (controller.signal.aborted) return;
    res.writeHead(200, {
      "content-type": result.mimeType,
      "content-length": result.audio.length,
      ...("sourceEnd" in result ? { "x-reader-source-end": String(result.sourceEnd) } : {}),
      "x-audio-duration-seconds": String(result.durationSeconds),
    });
    res.end(result.audio);
  } catch (error) {
    // Provider errors and JSON parse errors may include the user's selection.
    if (controller.signal.aborted) return;
    if (error instanceof AppError && ["VOICE_NOT_FOUND", "VOICE_UNAVAILABLE", "NO_TEXT"].includes(error.code)) {
      return fail(error.statusCode, error.code);
    }
    fail(502, "SYNTHESIS_FAILED");
  } finally {
    res.off("close", cancel);
  }
}
