import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/errors";
import { SessionRequiredError } from "@/lib/auth/guard";
import { SESSION_COOKIE, verifySessionToken } from "@/lib/auth/session";
import { createRateLimiter, rateLimitIdentity } from "@/lib/rate-limit";
import { ensureTtsJobColumns } from "@/lib/tts/schema-migrate";
import { getClonedVoiceForUser } from "@/lib/turso/cloned-voices";
import { requestWorkerCloneReference } from "@/lib/jobs/takehome-worker-client";
import {
  OMNIVOICE_PREWARM_DISPATCH_MS,
  OMNIVOICE_PREWARM_VISIT_HOLD_MS,
  claimOmniVoicePrewarm,
  dispatchOmniVoicePrewarm,
  dispatchOmniVoicePrewarmStop,
  dispatchOmniVoiceTabVisible,
  dropOmniVoicePrewarmClaim,
  noteOmniVoicePrewarmHold,
  omnivoicePrewarmClaimAgeMs,
  omnivoicePrewarmDispatching,
  omnivoicePrewarmHoldMs,
  omnivoiceWorkerTarget,
  probeOmniVoicePrewarm,
  releaseOmniVoicePrewarm,
  takeOmniVoicePrewarmHold,
} from "@/lib/tts/omnivoice-prewarm";

export const runtime = "nodejs";

const limitPrewarm = createRateLimiter("omnivoice-prewarm", 4, 10 * 60 * 1000, {
  onError: "closed",
});
const limitReferencePrep = createRateLimiter("clone-reference-prep", 8, 10 * 60 * 1000, {
  onError: "closed",
});

function logWarm(event: Record<string, unknown>): void {
  console.info(`[omnivoice-warm] ${JSON.stringify(event)}`);
}

/**
 * One OmniVoice container warm for a saved clone this person owns.
 * The body is a catalog id, not a secret. A stock voice and a clone
 * that is not theirs do not start a GPU. A second request inside the
 * claim window does not POST again.
 */
export async function POST(request: NextRequest) {
  try {
    const session = await verifySessionToken(request.cookies.get(SESSION_COOKIE)?.value);
    if (!session) throw new SessionRequiredError();
    const [, rawBody] = await Promise.all([
      ensureTtsJobColumns(),
      request.json().catch(() => ({})),
    ]);
    const body = rawBody as {
      voiceId?: unknown;
      hold?: unknown;
      release?: unknown;
      prepareReference?: unknown;
      tabId?: unknown;
    };
    const tabId = typeof body.tabId === "string" ? body.tabId.trim() : "";
    if (body.release === true) {
      await dispatchOmniVoicePrewarmStop(session.userId, process.env, fetch, tabId || null);
      logWarm({ userId: session.userId, posted: false, released: true, tabId: tabId || null });
      return NextResponse.json({ ok: true, posted: false, released: true });
    }
    const voiceId = typeof body.voiceId === "string" ? body.voiceId.trim() : "";
    const holdMs = omnivoicePrewarmHoldMs(body.hold);
    // A stock id, a missing clone, or a page that only restored state
    // does not spend the 4-per-10-minute budget. That budget is for POSTs
    // that can start a GPU. No-ops were 429ing the real selection.
    if (!voiceId.startsWith("clone:")) {
      logWarm({ userId: session.userId, posted: false, reason: "not-clone" });
      return NextResponse.json({ ok: true, posted: false });
    }
    const clone = await getClonedVoiceForUser(session.userId, voiceId.slice("clone:".length));
    if (!clone) {
      logWarm({ userId: session.userId, posted: false, reason: "not-owned" });
      return NextResponse.json({ ok: true, posted: false });
    }
    if (body.prepareReference === true) {
      const identity = await rateLimitIdentity({ userId: session.userId });
      if (!(await limitReferencePrep(identity))) {
        return NextResponse.json({ ok: true, posted: false, accepted: false });
      }
      const accepted = await requestWorkerCloneReference(session.userId, voiceId);
      return NextResponse.json({ ok: true, posted: false, accepted });
    }

    const noteTab = async () => {
      if (!tabId) return;
      await dispatchOmniVoiceTabVisible(session.userId, tabId, process.env, fetch);
    };
    const worker = omnivoiceWorkerTarget();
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
    let claim = await claimOmniVoicePrewarm(session.userId);
    let probe: boolean | null | undefined;
    if (!claim.claimed) {
      // Selecting, uploading, or Make lengthens the open warm. It does
      // not drop the claim and it does not start a second container.
      if (holdMs > OMNIVOICE_PREWARM_VISIT_HOLD_MS) {
        if (omnivoicePrewarmDispatching(session.userId)) {
          noteOmniVoicePrewarmHold(session.userId, holdMs);
          logWarm({ userId: session.userId, claimed: false, posted: false, extended: true });
          return NextResponse.json({ ok: true, posted: false, extended: true });
        }
        const extended = await dispatchOmniVoicePrewarm(
          session.userId,
          process.env,
          fetch,
          holdMs,
          tabId || null
        );
        logWarm({
          userId: session.userId,
          claimed: false,
          posted: false,
          extended: extended === "started",
        });
        return NextResponse.json({ ok: true, posted: false, extended: extended === "started" });
      }
      // This process is still handing the first warm to the worker.
      if (omnivoicePrewarmDispatching(session.userId)) {
        await noteTab();
        logWarm({ userId: session.userId, claimed: false, posted: false, reason: "inflight" });
        return NextResponse.json({ ok: true, posted: false });
      }
      probe = await probeOmniVoicePrewarm(session.userId);
      // Live, or a probe that did not answer. Unknown is not "no slot":
      // dropping the claim would POST again inside the 180s window.
      if (probe === true || probe === null) {
        await noteTab();
        logWarm({ userId: session.userId, claimed: false, probe, posted: false });
        return NextResponse.json({ ok: true, posted: false });
      }
      // A young claim whose worker says it has no slot is the other tab's
      // POST, still on the way. An older one is a warm that did not stick.
      const age = await omnivoicePrewarmClaimAgeMs(session.userId);
      if (age != null && age < OMNIVOICE_PREWARM_DISPATCH_MS) {
        await noteTab();
        logWarm({
          userId: session.userId,
          claimed: false,
          probe,
          posted: false,
          reason: "inflight",
        });
        return NextResponse.json({ ok: true, posted: false });
      }
      await dropOmniVoicePrewarmClaim(session.userId);
      claim = await claimOmniVoicePrewarm(session.userId);
      if (!claim.claimed) {
        await noteTab();
        logWarm({ userId: session.userId, claimed: false, probe, posted: false });
        return NextResponse.json({ ok: true, posted: false });
      }
    }
    const identity = await rateLimitIdentity({ userId: session.userId });
    if (!(await limitPrewarm(identity))) {
      await releaseOmniVoicePrewarm(session.userId, claim.startedAt).catch(() => undefined);
      logWarm({ userId: session.userId, claimed: true, probe: probe ?? null, status: 429, posted: false });
      return NextResponse.json(
        { error: "Too many voice starts. Wait a few minutes." },
        { status: 429 }
      );
    }
    const dispatched = await dispatchOmniVoicePrewarm(
      session.userId,
      process.env,
      fetch,
      holdMs,
      tabId || null
    );
    const extra = takeOmniVoicePrewarmHold(session.userId);
    if (dispatched === "started" && extra > holdMs) {
      await dispatchOmniVoicePrewarm(session.userId, process.env, fetch, extra, tabId || null);
    }
    if (dispatched !== "started") {
      await releaseOmniVoicePrewarm(session.userId, claim.startedAt).catch(() => undefined);
      logWarm({
        userId: session.userId,
        claimed: true,
        probe: probe ?? null,
        dispatch: dispatched,
        posted: false,
      });
      return NextResponse.json({ ok: true, posted: false });
    }
    logWarm({
      userId: session.userId,
      claimed: true,
      probe: probe ?? null,
      dispatch: dispatched,
      posted: true,
    });
    return NextResponse.json({ ok: true, posted: true });
  } catch (err) {
    return handleApiError(err);
  }
}
