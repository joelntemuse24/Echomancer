import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/errors";
import { SessionRequiredError } from "@/lib/auth/guard";
import { SESSION_COOKIE, verifySessionToken } from "@/lib/auth/session";
import { createRateLimiter, rateLimitIdentity } from "@/lib/rate-limit";
import { ensureTtsJobColumns } from "@/lib/tts/schema-migrate";
import { getClonedVoiceForUser } from "@/lib/turso/cloned-voices";
import {
  OMNIVOICE_PREWARM_DISPATCH_MS,
  claimOmniVoicePrewarm,
  dispatchOmniVoicePrewarm,
  dropOmniVoicePrewarmClaim,
  omnivoicePrewarmClaimAgeMs,
  omnivoicePrewarmDispatching,
  omnivoiceWorkerTarget,
  probeOmniVoicePrewarm,
  releaseOmniVoicePrewarm,
} from "@/lib/tts/omnivoice-prewarm";

export const runtime = "nodejs";

const limitPrewarm = createRateLimiter("omnivoice-prewarm", 4, 10 * 60 * 1000, {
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
    await ensureTtsJobColumns();
    const body = (await request.json().catch(() => ({}))) as { voiceId?: unknown };
    const voiceId = typeof body.voiceId === "string" ? body.voiceId.trim() : "";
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
      // This process is still handing the first warm to the worker.
      // Dropping the claim here starts a second GPU.
      if (omnivoicePrewarmDispatching(session.userId)) {
        logWarm({ userId: session.userId, claimed: false, posted: false, reason: "inflight" });
        return NextResponse.json({ ok: true, posted: false });
      }
      // Null means the worker did not answer. That is not proof the warm
      // is live, and keeping the claim skips the POST Make needs.
      probe = await probeOmniVoicePrewarm(session.userId);
      if (probe === true) {
        logWarm({ userId: session.userId, claimed: false, probe, posted: false });
        return NextResponse.json({ ok: true, posted: false });
      }
      // A young claim whose worker says it has no slot is the other tab's
      // POST, still on the way. An older one is a warm that did not stick.
      if (probe === false) {
        const age = await omnivoicePrewarmClaimAgeMs(session.userId);
        if (age != null && age < OMNIVOICE_PREWARM_DISPATCH_MS) {
          logWarm({
            userId: session.userId,
            claimed: false,
            probe,
            posted: false,
            reason: "inflight",
          });
          return NextResponse.json({ ok: true, posted: false });
        }
      }
      await dropOmniVoicePrewarmClaim(session.userId);
      claim = await claimOmniVoicePrewarm(session.userId);
      if (!claim.claimed) {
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
    const dispatched = await dispatchOmniVoicePrewarm(session.userId);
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
