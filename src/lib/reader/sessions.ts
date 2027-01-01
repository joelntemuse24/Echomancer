import type { NextRequest } from "next/server";
import { z } from "zod";
import { authenticateCompanion } from "@/lib/auth/companion";
import { companionError, jsonBody, reply } from "@/lib/auth/companion-http";
import { completeReaderChunk, releaseReaderChunk, renewReaderChunk, reserveReaderChunk } from "@/lib/billing/reader-usage";
import { createRateLimiter } from "@/lib/rate-limit";
import { getCatalogVoice } from "@/lib/tts/catalog";
import { LEASE_TTL_SECONDS } from "@/lib/tts/lease-ttl";
import { readerStream, type ReaderAudio } from "./multipart";
import { findSession, fingerprint, markStopped, openSession, reconnectWindow } from "./session-store";
import { ReaderVoiceUnavailable, requestReaderAudio } from "./worker-client";

const sentence = z.object({ text: z.string().refine((s) => !!s.trim()), start: z.number().int().nonnegative().default(0) });
const first = sentence.extend({ idempotencyKey: z.string().uuid(), sentenceIndex: z.literal(0).default(0) }).strict();
const seek = sentence.extend({ sentenceIndex: z.number().int().nonnegative() }).strict();
// Same admission budget as /api/tts/live, per account and only on new reads.
const allowStart = createRateLimiter("reader-start", 20, 60_000, { onError: "closed" });
const active = new Map<string, Set<AbortController>>();
const recent = new Map<string, Map<string, ReaderAudio>>();
const unauthorized = () => reply({ error: "Connect to Sonalit." }, 401);
const missing = () => reply({ error: "Reading not found." }, 404);

function remember(id: string, key: string, take: ReaderAudio) {
  const cache = recent.get(id) ?? new Map<string, ReaderAudio>();
  cache.set(key, take);
  recent.set(id, cache);
  setTimeout(() => {
    cache.delete(key);
    if (!cache.size && recent.get(id) === cache) recent.delete(id);
  }, reconnectWindow).unref();
}

export async function stopReading(request: NextRequest, id: string) {
  try {
    const client = await authenticateCompanion(request);
    if (!client) return unauthorized();
    if (!(await markStopped(client, id))) return missing();
    for (const controller of active.get(id) ?? []) controller.abort();
    recent.delete(id);
    return reply(null, 204);
  } catch (error) { return companionError(error); }
}

export async function readSentence(request: NextRequest, id?: string) {
  try {
    const client = await authenticateCompanion(request);
    if (!client) return unauthorized();
    const { userId } = client;
    const input = (id === undefined ? first : seek).safeParse(await jsonBody(request));
    if (!input.success) return reply({ error: "Select some text to read." }, 400);
    const { sentenceIndex, start, text } = input.data;
    if (id === undefined && !(await allowStart(userId))) return reply({ error: "Try again shortly." }, 429);
    const session = "idempotencyKey" in input.data && typeof input.data.idempotencyKey === "string"
      ? await openSession(client, input.data.idempotencyKey)
      : await findSession(client, id!);
    if (!session) return missing();
    if (session.stopped) return reply({ error: "Reading stopped." }, 409);
    const voice = await getCatalogVoice(session.voice_id, { userId });
    if (!voice) return reply({ error: "Choose another reading voice.", settingsUrl: "/dashboard/voice" }, 409);
    const sessionId = session.id;
    const key = fingerprint(sessionId, sentenceIndex, text);
    return readerStream(request, sessionId, voice.displayName, async (emit, signal) => {
      const send = (take: ReaderAudio) => {
        emit({ type: "audio", sentenceIndex, sequence: sentenceIndex, start, end: start + text.length,
          mimeType: take.mimeType, durationSeconds: take.durationSeconds }, take.audio);
        emit({ type: "completed" });
      };
      const cached = recent.get(sessionId)?.get(key);
      if (cached) return send(cached);
      const hold = await reserveReaderChunk({ userId, sessionId, chunkId: String(sentenceIndex), chars: text.length });
      if (hold.status === "refused") {
        return emit({ type: "quota_reached", code: hold.code, error: "Monthly hours used up. See /pricing." });
      }
      if (hold.status !== "reserved") {
        return emit({ type: "failed", code: hold.status === "pending" ? "IN_PROGRESS" : "ALREADY_GENERATED",
          error: hold.status === "pending" ? "Still reading. Try again shortly." : "Replay the buffered sentence." });
      }
      const controller = new AbortController();
      const calls = active.get(sessionId) ?? new Set<AbortController>();
      calls.add(controller);
      active.set(sessionId, calls);
      const abort = AbortSignal.any([signal, controller.signal]);
      const heartbeat = setInterval(async () => {
        try {
          const current = await findSession(client, sessionId);
          if (!current || current.stopped || !(await renewReaderChunk(hold.reservation))) controller.abort();
        } catch { controller.abort(); }
      }, Math.floor(LEASE_TTL_SECONDS * 1000 / 3));
      let committed = false;
      try {
        abort.throwIfAborted();
        const take = await requestReaderAudio(userId, session.voice_id, text, abort);
        const current = await findSession(client, sessionId);
        if (!current || current.stopped || abort.aborted) {
          return emit({ type: "cancelled", code: "CANCELLED", error: "Reading stopped." });
        }
        committed = await completeReaderChunk(hold.reservation, take.durationSeconds);
        if (!committed) throw new Error("Lost reader reservation");
        remember(sessionId, key, take);
        send(take);
      } catch (error) {
        if (error instanceof ReaderVoiceUnavailable) {
          return emit({ type: "failed", code: "VOICE_UNAVAILABLE", error: "Choose another reading voice in Sonalit voice settings." });
        }
        if (!abort.aborted) throw error;
        emit({ type: "cancelled", code: "CANCELLED", error: "Reading stopped." });
      } finally {
        clearInterval(heartbeat);
        calls.delete(controller);
        if (!calls.size) active.delete(sessionId);
        if (!committed) await releaseReaderChunk(hold.reservation);
      }
    });
  } catch (error) { return companionError(error); }
}
