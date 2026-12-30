/**
 * Signed bytes for one clone preview, served only to its owner.
 *
 * The signature names the object; it is not the grant. This handler checks
 * the signature, then requires a session and confirms that session owns
 * the clone named by the object key and that the clone is not deleted.
 * Same-origin `<audio>` requests from the voices picker send the session
 * cookie, so the owner's previews keep playing; a forwarded URL without
 * that session is refused. Responses are `private, no-store` (browser and
 * CDN alike) — nothing here may be kept by a shared cache.
 */

import { NextRequest } from "next/server";
import { requireSession, SessionRequiredError } from "@/lib/auth/guard";
import { verifyClonePreviewMediaToken } from "@/lib/tts/clone-preview-media";
import { clonePreviewStreamResponse } from "@/lib/tts/clone-preview-stream";
import { getClonedVoiceForUser } from "@/lib/turso/cloned-voices";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MISS = {
  "Cache-Control": "private, no-store",
  "CDN-Cache-Control": "no-store",
  "Vercel-CDN-Cache-Control": "no-store",
  Vary: "Range, Cookie",
} as const;

export async function GET(
  request: NextRequest,
  ctx: { params: Promise<{ token: string }> }
) {
  const startedAt = performance.now();
  const { token } = await ctx.params;
  let storagePath: string | null = null;
  try {
    storagePath = verifyClonePreviewMediaToken(decodeURIComponent(token));
  } catch {
    storagePath = null;
  }
  if (!storagePath) {
    return new Response(null, { status: 404, headers: MISS });
  }

  // previews/clones/<cloneId>/<hash>.mp3 — the verified path shape pins
  // the clone segment, so ownership is one user-scoped lookup. A deleted
  // clone resolves to nothing, exactly like another user's clone.
  const cloneId = storagePath.split("/")[2] ?? "";
  let session: Awaited<ReturnType<typeof requireSession>>;
  try {
    session = await requireSession(request);
  } catch (err) {
    if (err instanceof SessionRequiredError) {
      return new Response(null, { status: 401, headers: MISS });
    }
    console.warn(
      "[clone-preview] session check failed",
      err instanceof Error ? err.name : "error"
    );
    return new Response(null, { status: 503, headers: MISS });
  }
  let clone;
  try {
    clone = await getClonedVoiceForUser(session.userId, cloneId);
  } catch (err) {
    console.warn(
      "[clone-preview] ownership check failed",
      err instanceof Error ? err.name : "error"
    );
    return new Response(null, { status: 503, headers: MISS });
  }
  if (!clone) {
    return new Response(null, { status: 404, headers: MISS });
  }

  try {
    const streamed = await clonePreviewStreamResponse(request, storagePath, {
      resolve: "stored",
      startedAt,
    });
    if (!streamed) return new Response(null, { status: 404, headers: MISS });
    // The stream's private browser-cache headers are for the authenticated
    // preview route. A signed URL must not be retained by any cache.
    streamed.headers.set("Cache-Control", "private, no-store");
    streamed.headers.set("CDN-Cache-Control", "no-store");
    streamed.headers.set("Vercel-CDN-Cache-Control", "no-store");
    streamed.headers.set("Vary", "Range, Cookie");
    return streamed;
  } catch (err) {
    console.warn(
      "[clone-preview] media read failed",
      err instanceof Error ? err.name : "error"
    );
    return new Response(null, {
      status: 503,
      headers: {
        ...MISS,
        "Server-Timing": `total;dur=${(performance.now() - startedAt).toFixed(1)}`,
      },
    });
  }
}
