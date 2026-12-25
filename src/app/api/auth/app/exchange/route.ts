import { NextRequest, NextResponse } from "next/server";
import { consumeAppHandoff } from "@/lib/auth/app-handoff";
import { safeNextPath } from "@/lib/auth/email-login";
import { lookupUserById, mergeAnonymousOwnership } from "@/lib/auth/google";
import {
  attachNameHint,
  attachSessionCookie,
  isAnonymousUserId,
  mintSessionFor,
  readSession,
} from "@/lib/auth/session";
import { handleApiError } from "@/lib/errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function trustedHosts(request: NextRequest): Set<string> {
  const hosts = new Set([request.nextUrl.host]);
  const configured =
    process.env.AUTH_URL?.trim() || process.env.NEXT_PUBLIC_APP_URL?.trim();
  if (configured) {
    try {
      hosts.add(new URL(configured).host);
    } catch {
      /* ignore a malformed override */
    }
  }
  return hosts;
}

function isSameOriginSubmit(request: NextRequest): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site) return site === "same-origin";

  const origin = request.headers.get("origin");
  if (!origin) return false;
  try {
    return trustedHosts(request).has(new URL(origin).host);
  } catch {
    return false;
  }
}

function json(
  body: unknown,
  status: number
): NextResponse {
  const response = NextResponse.json(body, { status });
  response.headers.set("Cache-Control", "no-store");
  response.headers.set("Referrer-Policy", "no-referrer");
  return response;
}

export async function POST(request: NextRequest) {
  try {
    if (!isSameOriginSubmit(request)) {
      return json({ error: "Sign-in didn't finish." }, 401);
    }

    const body = (await request.json().catch(() => null)) as {
      code?: unknown;
      verifier?: unknown;
    } | null;
    if (!body || typeof body !== "object") {
      return json({ error: "Sign-in didn't finish." }, 401);
    }

    const handoff = await consumeAppHandoff({
      code: body.code,
      verifier: body.verifier,
    });
    if (!handoff) {
      return json({ error: "Sign-in didn't finish." }, 401);
    }

    const user = await lookupUserById(handoff.userId);
    if (!user) {
      return json({ error: "Sign-in didn't finish." }, 401);
    }

    const incoming = await readSession(request);
    if (incoming?.userId && isAnonymousUserId(incoming.userId)) {
      await mergeAnonymousOwnership(incoming.userId, user.id);
    }

    const session = await mintSessionFor(user.id);
    const response = json(
      { ok: true, next: safeNextPath(handoff.nextPath) },
      200
    );
    attachSessionCookie(response, session);
    attachNameHint(response, user.name);
    return response;
  } catch (error) {
    return handleApiError(error);
  }
}
