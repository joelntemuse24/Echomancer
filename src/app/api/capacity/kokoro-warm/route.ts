import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/errors";
import { SessionRequiredError } from "@/lib/auth/guard";
import { SESSION_COOKIE, verifySessionToken } from "@/lib/auth/session";
import { createRateLimiter, rateLimitIdentity } from "@/lib/rate-limit";
import { ensureTtsJobColumns } from "@/lib/tts/schema-migrate";
import {
  dispatchKokoroPrewarm,
  dispatchKokoroPrewarmStop,
  dispatchKokoroTabVisible,
  kokoroPrewarmHoldMs,
  kokoroWorkerTarget,
} from "@/lib/tts/kokoro-prewarm";
import { kokoroWarmVoiceId } from "@/lib/tts/kokoro-voice-ids";

export const runtime = "nodejs";

const limitPrewarm = createRateLimiter("kokoro-prewarm", 4, 10 * 60 * 1000, {
  onError: "closed",
});

function logWarm(event: Record<string, unknown>): void {
  console.info(`[kokoro-warm] ${JSON.stringify(event)}`);
}

/**
 * One Kokoro CPU container warm for a stock narrator.
 * A clone id does not start this path. A missing URL fails open.
 */
export async function POST(request: NextRequest) {
  try {
    const session = await verifySessionToken(request.cookies.get(SESSION_COOKIE)?.value);
    if (!session) throw new SessionRequiredError();
    await ensureTtsJobColumns();
    const body = (await request.json().catch(() => ({}))) as {
      voiceId?: unknown;
      hold?: unknown;
      release?: unknown;
      tabId?: unknown;
    };
    const tabId = typeof body.tabId === "string" ? body.tabId.trim() : "";
    if (body.release === true) {
      await dispatchKokoroPrewarmStop(session.userId, process.env, fetch, tabId || null);
      logWarm({ userId: session.userId, posted: false, released: true, tabId: tabId || null });
      return NextResponse.json({ ok: true, posted: false, released: true });
    }
    const voiceId = kokoroWarmVoiceId(typeof body.voiceId === "string" ? body.voiceId : "");
    if (!voiceId) {
      logWarm({ userId: session.userId, posted: false, reason: "not-kokoro" });
      return NextResponse.json({ ok: true, posted: false });
    }
    const worker = kokoroWorkerTarget();
    if (!worker.origin || !worker.hasWorkerSecret) {
      logWarm({
        userId: session.userId,
        posted: false,
        reason: "unconfigured",
        hasWorkerUrl: worker.hasWorkerUrl,
        hasWorkerSecret: worker.hasWorkerSecret,
      });
      return NextResponse.json({ ok: true, posted: false, reason: "unconfigured" });
    }
    const identity = await rateLimitIdentity({ userId: session.userId });
    if (!(await limitPrewarm(identity))) {
      logWarm({ userId: session.userId, status: 429, posted: false });
      return NextResponse.json(
        { error: "Too many voice starts. Wait a few minutes." },
        { status: 429 }
      );
    }
    if (tabId) {
      await dispatchKokoroTabVisible(session.userId, tabId, process.env, fetch);
    }
    const dispatched = await dispatchKokoroPrewarm(
      session.userId,
      process.env,
      fetch,
      kokoroPrewarmHoldMs(body.hold),
      tabId || null
    );
    if (dispatched !== "started") {
      logWarm({
        userId: session.userId,
        dispatch: dispatched,
        posted: false,
      });
      return NextResponse.json({ ok: true, posted: false });
    }
    logWarm({ userId: session.userId, dispatch: dispatched, posted: true, voiceId });
    return NextResponse.json({ ok: true, posted: true });
  } catch (err) {
    return handleApiError(err);
  }
}
