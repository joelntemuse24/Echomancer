import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/errors";
import { SessionRequiredError } from "@/lib/auth/guard";
import { SESSION_COOKIE, verifySessionToken } from "@/lib/auth/session";
import { createRateLimiter, rateLimitIdentity } from "@/lib/rate-limit";
import { ensureTtsJobColumns } from "@/lib/tts/schema-migrate";
import { getClonedVoiceForUser } from "@/lib/turso/cloned-voices";
import { omnivoiceConfigured } from "@/lib/tts/providers/omnivoice-config";
import {
  claimOmniVoicePrewarm,
  dispatchOmniVoicePrewarm,
  dropOmniVoicePrewarmClaim,
  probeOmniVoicePrewarm,
  releaseOmniVoicePrewarm,
} from "@/lib/tts/omnivoice-prewarm";

export const runtime = "nodejs";

const limitPrewarm = createRateLimiter("omnivoice-prewarm", 4, 10 * 60 * 1000, {
  onError: "closed",
});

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
    const identity = await rateLimitIdentity({ userId: session.userId });
    if (!(await limitPrewarm(identity))) {
      return NextResponse.json(
        { error: "Too many voice starts. Wait a few minutes." },
        { status: 429 }
      );
    }
    await ensureTtsJobColumns();
    const body = (await request.json().catch(() => ({}))) as { voiceId?: unknown };
    const voiceId = typeof body.voiceId === "string" ? body.voiceId.trim() : "";
    if (!voiceId.startsWith("clone:")) {
      return NextResponse.json({ ok: true, posted: false });
    }
    const clone = await getClonedVoiceForUser(session.userId, voiceId.slice("clone:".length));
    if (!clone) {
      return NextResponse.json({ ok: true, posted: false });
    }
    if (!omnivoiceConfigured()) {
      return NextResponse.json({ ok: true, posted: false });
    }
    let claim = await claimOmniVoicePrewarm(session.userId);
    if (!claim.claimed) {
      // A worker restart drops the in-memory slot and leaves this row.
      // Probe first. An unreachable worker, or one that has not been
      // restarted onto the status route, keeps the claim.
      const live = await probeOmniVoicePrewarm(session.userId);
      if (live !== false) return NextResponse.json({ ok: true, posted: false });
      await dropOmniVoicePrewarmClaim(session.userId);
      claim = await claimOmniVoicePrewarm(session.userId);
      if (!claim.claimed) return NextResponse.json({ ok: true, posted: false });
    }
    const dispatched = await dispatchOmniVoicePrewarm(session.userId);
    if (dispatched !== "started") {
      await releaseOmniVoicePrewarm(session.userId, claim.startedAt).catch(() => undefined);
      return NextResponse.json({ ok: true, posted: false });
    }
    return NextResponse.json({ ok: true, posted: true });
  } catch (err) {
    return handleApiError(err);
  }
}
