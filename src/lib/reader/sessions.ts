import type { NextRequest } from "next/server";
import { z } from "zod";
import { authenticateCompanion } from "@/lib/auth/companion";
import { companionError, jsonBody, reply } from "@/lib/auth/companion-http";
import { releaseReaderChunk, renewReaderChunk, reserveReaderChunk } from "@/lib/billing/reader-usage";
import { JOB_POLL_FIRST_AUDIO_MS } from "@/lib/player/poll-schedule";
import { createRateLimiter } from "@/lib/rate-limit";
import { getCatalogVoice } from "@/lib/tts/catalog";
import { LEASE_TTL_SECONDS } from "@/lib/tts/lease-ttl";
import { readerStream, type ReaderAudio } from "./multipart";
import { trackReaderCall } from "./active";
import {
  checkRepair, claimRepair, commitAudio, findSession, fingerprint, markStopped, openSession,
  readerChunkId, retainPrefixes, retryAudio, signReaderResume, verifyReaderResume, type SentenceKey,
} from "./session-store";
import { ReaderVoiceUnavailable, requestReaderAudio } from "./worker-client";

const sentence = z.object({ text: z.string().refine((s) => !!s.trim()), start: z.number().int().nonnegative().default(0) });
const first = sentence.extend({ idempotencyKey: z.string().uuid(), sentenceIndex: z.literal(0).default(0) }).strict();
const seek = sentence.extend({
  sentenceIndex: z.number().int().nonnegative(),
  resumeOffset: z.number().int().positive().optional(),
  resumeToken: z.string().min(1).optional(),
}).strict();
// Same admission budget as /api/tts/live, per account and only on new reads.
const allowStart = createRateLimiter("reader-start", 20, 60_000, { onError: "closed" });
// A seek is also the normal next sentence, including at 2x. Use the existing
// clone audio fetch budget (two requests/second), separate from new reads.
const allowSeek = createRateLimiter("reader-seek", 120, 60_000, { onError: "closed" });
// Each missing range costs a fresh synthesis even if one seek repairs many.
// Use the existing live speech start budget independently of ordinary seeks.
const allowRepair = createRateLimiter("reader-repair", 20, 60_000, { onError: "closed" });
const unauthorized = () => reply({ error: "Connect to Sonalit." }, 401);
const missing = () => reply({ error: "Reading not found." }, 404);

function fittingPrefix(text: string, remaining: number) {
  // Offsets and metering both count original UTF-16 units. Never send half a pair.
  const end = remaining > 0 && /[\uD800-\uDBFF]/.test(text[remaining - 1]!) ? remaining - 1 : remaining;
  return text.slice(0, end);
}

function watchSession(key: SentenceKey, signal: AbortSignal) {
  const { sessionId } = key;
  const controller = new AbortController();
  const untrack = trackReaderCall(controller, sessionId, key.familyId);
  const abort = AbortSignal.any([signal, controller.signal]);
  const checkSession = async () => {
    const current = await findSession(key, sessionId);
    if (!current || current.stopped) controller.abort();
  };
  let checking = false;
  const poll = setInterval(async () => {
    if (checking || abort.aborted) return;
    checking = true;
    try { await checkSession(); } catch { controller.abort(); } finally { checking = false; }
  }, JOB_POLL_FIRST_AUDIO_MS);
  return { abort, controller, checkSession, close() { clearInterval(poll); untrack(); } };
}

async function recoverRange(key: SentenceKey, offset: number, admitted: number, text: string,
  voiceId: string, prefix: boolean, signal: AbortSignal) {
  const claim = await claimRepair(key, offset, admitted, prefix);
  if (!claim || claim === "pending") return claim;
  const { abort, controller, checkSession, close } = watchSession(key, signal);
  const heartbeat = setInterval(async () => {
    try { if (!(await checkRepair(claim, false))) controller.abort(); }
    catch { controller.abort(); }
  }, Math.floor(LEASE_TTL_SECONDS * 1000 / 3));
  let released = false;
  try {
    if (!(await allowRepair(key.userId))) return "limited";
    await checkSession();
    abort.throwIfAborted();
    // One exact range, not a new prefix decision. Never use a changed
    // pronunciation expansion to choose a different billing boundary.
    const take = await requestReaderAudio(key.userId, voiceId, text.slice(offset, offset + claim.chars), abort, false);
    abort.throwIfAborted();
    released = await checkRepair(claim, true);
    if (!released || abort.aborted) return "cancelled";
    return { ...take, chars: claim.chars, admitted: claim.admitted };
  } catch (error) {
    if (abort.aborted) return "cancelled";
    if (error instanceof ReaderVoiceUnavailable) return "unavailable";
    throw error;
  } finally {
    clearInterval(heartbeat);
    close();
    if (!released) await checkRepair(claim, true);
  }
}

export async function stopReading(request: NextRequest, id: string) {
  try {
    const client = await authenticateCompanion(request);
    if (!client) return unauthorized();
    if (!(await markStopped(client, id))) return missing();
    return reply(null, 204);
  } catch (error) { return companionError(error); }
}

export async function readSentence(request: NextRequest, id?: string) {
  try {
    const client = await authenticateCompanion(request);
    if (!client) return unauthorized();
    const { userId } = client;
    const prefix = request.headers.get("x-reader-delivery") === "prefix";
    const input = (id === undefined ? first : seek).safeParse(await jsonBody(request));
    if (!input.success) return reply({ error: "Select some text to read." }, 400);
    const { sentenceIndex, start, text } = input.data;
    const resumeOffset = "resumeOffset" in input.data ? input.data.resumeOffset : undefined;
    const token = "resumeToken" in input.data ? input.data.resumeToken : undefined;
    const invalidResume = () => reply({ error: "Invalid sentence resume point." }, 400);
    if ((resumeOffset !== undefined || token !== undefined) && (!prefix || !resumeOffset || !token)) return invalidResume();
    const allowed = id === undefined ? allowStart : allowSeek;
    if (!(await allowed(userId))) return reply({ error: "Try again shortly." }, 429);
    const session = "idempotencyKey" in input.data && typeof input.data.idempotencyKey === "string"
      ? await openSession(client, input.data.idempotencyKey)
      : await findSession(client, id!);
    if (!session) return missing();
    if (session.stopped) return reply({ error: "Reading stopped." }, 409);
    const voice = await getCatalogVoice(session.voice_id, { userId });
    if (!voice) return reply({ error: "Choose another reading voice.", settingsUrl: "/dashboard/voice" }, 409);
    const sessionId = session.id;
    const key = { ...client, sessionId, index: sentenceIndex, digest: fingerprint(sessionId, sentenceIndex, start, text) };
    const resume = resumeOffset && token ? await verifyReaderResume(key, resumeOffset, token, text) : null;
    if (resumeOffset && !resume) return invalidResume();
    return readerStream(request, sessionId, voice.displayName, async (emit, signal) => {
      const quota = () => emit({ type: "quota_reached", code: "PLAN_HOURS_EXHAUSTED", error: "Monthly hours used up. See /pricing." });
      const cancelled = () => emit({ type: "cancelled", code: "CANCELLED", error: "Reading stopped." });
      let offset = resumeOffset ?? 0;
      let sequence = sentenceIndex + (resume?.parts ?? 0);
      let admitted = resume?.admitted ?? text.length;
      const send = (take: ReaderAudio, chars: number) => {
        signal.throwIfAborted();
        const from = offset;
        offset += chars;
        emit({ type: "audio", sentenceIndex, sequence: sequence++, start: start + from, end: start + offset,
          more: offset < admitted,
          ...(offset < admitted ? { resumeToken: signReaderResume(key, offset, admitted) } : {}),
          mimeType: take.mimeType, durationSeconds: take.durationSeconds }, take.audio);
      };
      const finish = () => admitted < text.length ? quota() : emit({ type: "completed" });
      const reserve = async (from: number) => {
        const claim = () => reserveReaderChunk({ userId, sessionId,
          chunkId: readerChunkId(sentenceIndex, from), chars: admitted - from });
        let result = await claim();
        while (result.status === "refused") {
          const prefix = fittingPrefix(text.slice(from, admitted), result.remainingChars);
          if (!prefix.trim() || prefix.length >= admitted - from) return result;
          admitted = from + prefix.length;
          result = await claim();
        }
        return result;
      };
      let hold = await reserve(offset);
      // Follow committed ranges in order. A live suffix lease is pending; a
      // released or expired one can be reclaimed without paying for the head.
      if (hold.status === "refused") return quota();
      while (hold.status === "generated") {
        const cached = await retryAudio(key, offset) ??
          await recoverRange(key, offset, admitted, text, session.voice_id, prefix, signal);
        if (cached === "cancelled") return cancelled();
        if (cached === "pending") return emit({ type: "failed", code: "IN_PROGRESS", error: "Still reading. Try again shortly." });
        if (cached === "limited") return emit({ type: "failed", code: "RATE_LIMITED", error: "Try again shortly." });
        if (cached === "unavailable") return emit({ type: "failed", code: "VOICE_UNAVAILABLE", error: "Choose another reading voice in Sonalit voice settings." });
        if (!cached || (!prefix && cached.chars < cached.admitted)) return emit({ type: "failed", code: "ALREADY_GENERATED", error: "Replay the buffered sentence." });
        admitted = cached.admitted;
        const end = offset + cached.chars;
        if (end === admitted) {
          send(cached, cached.chars);
          return finish();
        }
        // Capacity may have changed after an interrupted suffix was released.
        // Resolve it before promising another part in the replay metadata.
        signal.throwIfAborted();
        hold = await reserve(end);
        if (hold.status === "refused") admitted = end;
        try {
          if (hold.status !== "pending") send(cached, cached.chars);
        } catch (error) {
          if (hold.status === "reserved") await releaseReaderChunk(hold.reservation);
          throw error;
        }
        if (hold.status === "refused") return quota();
      }
      if (hold.status !== "reserved") {
        return emit({ type: "failed", code: "IN_PROGRESS", error: "Still reading. Try again shortly." });
      }
      const { reservation } = hold;
      const { abort, controller, checkSession, close } = watchSession(key, signal);
      const heartbeat = setInterval(async () => {
        try {
          if (!(await renewReaderChunk(reservation))) controller.abort();
          else if (offset) await retainPrefixes(key);
        } catch { controller.abort(); }
      }, Math.floor(LEASE_TTL_SECONDS * 1000 / 3));
      let committed = false;
      try {
        while (offset < admitted) {
          abort.throwIfAborted();
          await checkSession();
          abort.throwIfAborted();
          const take = await requestReaderAudio(userId, session.voice_id, text.slice(offset, admitted), abort, prefix);
          abort.throwIfAborted();
          const charged = await commitAudio(key, reservation, take, offset, take.sourceEnd, admitted);
          if (!charged || abort.aborted) return cancelled();
          send(take, take.sourceEnd);
        }
        committed = true;
        finish();
      } catch (error) {
        if (abort.aborted) return cancelled();
        if (error instanceof ReaderVoiceUnavailable) {
          return emit({ type: "failed", code: "VOICE_UNAVAILABLE", error: "Choose another reading voice in Sonalit voice settings." });
        }
        throw error;
      } finally {
        clearInterval(heartbeat);
        close();
        if (!committed) {
          try { if (offset) await retainPrefixes(key); }
          finally { await releaseReaderChunk(reservation); }
        }
      }
    });
  } catch (error) { return companionError(error); }
}
