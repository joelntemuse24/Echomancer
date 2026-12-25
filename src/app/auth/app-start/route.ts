import { NextRequest, NextResponse } from "next/server";
import { handleAuthRequest } from "@/lib/auth/authjs";
import {
  attachAppChallengeCookie,
  isValidChallenge,
} from "@/lib/auth/app-handoff";
import { safeNextPath } from "@/lib/auth/email-login";
import {
  GoogleAuthNotConfiguredError,
  isGoogleOAuthConfigured,
} from "@/lib/auth/google";
import { handleApiError } from "@/lib/errors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const HANDOFF_PATH = "/auth/app-handoff";

function noStore(response: NextResponse): NextResponse {
  response.headers.set("Cache-Control", "no-store");
  response.headers.set("Referrer-Policy", "no-referrer");
  return response;
}

function cookieName(raw: string): string {
  return raw.split("=")[0]?.trim() ?? "";
}

function isCallbackUrlCookie(raw: string): boolean {
  const name = cookieName(raw);
  return name === "authjs.callback-url" || name === "__Secure-authjs.callback-url";
}

function isExpiredCookie(raw: string): boolean {
  return /(?:^|;)\s*Max-Age=0(?:;|$)/i.test(raw);
}

function copySetCookieHeaders(
  from: Response,
  to: NextResponse,
  options?: { skipCallbackUrl?: boolean }
): void {
  const cookies =
    typeof from.headers.getSetCookie === "function"
      ? from.headers.getSetCookie()
      : [];
  for (const cookie of cookies) {
    if (options?.skipCallbackUrl && isCallbackUrlCookie(cookie)) continue;
    if (isCallbackUrlCookie(cookie) && isExpiredCookie(cookie)) continue;
    to.headers.append("Set-Cookie", cookie);
  }
}

function cookieHeaderFromSetCookie(
  existing: string | null,
  responses: Response[]
): string {
  const jar = new Map<string, string>();
  if (existing) {
    for (const part of existing.split(";")) {
      const trimmed = part.trim();
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      jar.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
    }
  }
  for (const response of responses) {
    const cookies =
      typeof response.headers.getSetCookie === "function"
        ? response.headers.getSetCookie()
        : [];
    for (const raw of cookies) {
      const [pair] = raw.split(";");
      const eq = pair?.indexOf("=") ?? -1;
      if (eq <= 0 || !pair) continue;
      jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }
  return Array.from(jar.entries())
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
}

function csrfTokenFromSetCookie(response: Response): string | null {
  const cookies =
    typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : [];
  for (const raw of cookies) {
    const [pair] = raw.split(";");
    if (!pair) continue;
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    if (name === "authjs.csrf-token" || name === "__Host-authjs.csrf-token") {
      const value = decodeURIComponent(pair.slice(eq + 1).trim());
      const token = value.split("|")[0];
      return token || null;
    }
  }
  return null;
}

export async function GET(request: NextRequest) {
  try {
    const challenge = request.nextUrl.searchParams.get("challenge");
    if (!isValidChallenge(challenge)) {
      return noStore(
        NextResponse.json({ error: "Invalid challenge." }, { status: 400 })
      );
    }
    const nextPath = safeNextPath(request.nextUrl.searchParams.get("next"));

    if (!isGoogleOAuthConfigured()) {
      return handleApiError(new GoogleAuthNotConfiguredError());
    }

    const csrfUrl = new URL("/api/auth/csrf", request.url);
    const csrfRequest = new NextRequest(csrfUrl, {
      headers: request.headers,
    });
    const csrfResponse = await handleAuthRequest(csrfRequest, "GET");
    const csrfBody = (await csrfResponse.clone().json().catch(() => null)) as {
      csrfToken?: string;
    } | null;
    const csrfToken =
      csrfBody?.csrfToken ?? csrfTokenFromSetCookie(csrfResponse);
    if (!csrfToken) {
      return noStore(
        NextResponse.json({ error: "Could not start Google sign-in." }, { status: 503 })
      );
    }

    const signInUrl = new URL("/api/auth/signin/google", request.url);
    const signInHeaders = new Headers(request.headers);
    signInHeaders.set("content-type", "application/x-www-form-urlencoded");
    signInHeaders.set(
      "cookie",
      cookieHeaderFromSetCookie(request.headers.get("cookie"), [csrfResponse])
    );
    const signInRequest = new NextRequest(signInUrl, {
      method: "POST",
      headers: signInHeaders,
      body: new URLSearchParams({
        csrfToken,
        // Relative path: Auth.js default redirect accepts `/…` against the
        // request origin. An absolute URL is dropped when AUTH_URL's host
        // (for example localhost:3000) does not match request.url.
        callbackUrl: HANDOFF_PATH,
      }).toString(),
    });
    const signInResponse = await handleAuthRequest(signInRequest, "POST");
    const location = signInResponse.headers.get("location");
    if (!location) {
      return noStore(
        NextResponse.json({ error: "Could not start Google sign-in." }, { status: 503 })
      );
    }

    const redirect = NextResponse.redirect(
      new URL(location, request.url),
      signInResponse.status === 303 ? 303 : 302
    );
    // CSRF may set callback-url to the site origin. Keep only the sign-in
    // cookie that points at /auth/app-handoff, and never copy a Max-Age=0 wipe.
    copySetCookieHeaders(csrfResponse, redirect, { skipCallbackUrl: true });
    copySetCookieHeaders(signInResponse, redirect);
    attachAppChallengeCookie(redirect, challenge, nextPath);
    return noStore(redirect);
  } catch (error) {
    return handleApiError(error);
  }
}
