/**
 * Auth.js (NextAuth) v5 — Google OAuth broker only.
 *
 * Identity lives in `ec_session`. After a successful Google callback we mint a
 * `user_*` HMAC cookie and expire Auth.js session-token cookies so the two never
 * fight. CSRF stays with Auth.js (`authjs.csrf-token`). The Auth.js
 * `callback-url` cookie is kept through `/csrf` and `/signin` so the Google
 * callback can return to `/auth/app-handoff` or the web `next` path.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import NextAuth from "next-auth";
import Google from "next-auth/providers/google";
import { NextRequest, NextResponse } from "next/server";
import {
  completeGoogleSignIn,
  GoogleAuthNotConfiguredError,
  isGoogleOAuthConfigured,
} from "@/lib/auth/google";
import { handleApiError } from "@/lib/errors";
import {
  SESSION_COOKIE,
  attachNameHint,
  attachSessionCookie,
  expireAuthjsCallbackUrlCookies,
  getAuthSecret,
  mintSessionFor,
  stripAuthjsSessionTokenCookies,
  verifySessionToken,
} from "@/lib/auth/session";

type PendingSignIn = { appUserId?: string; name?: string | null };

const pendingSignIn = new AsyncLocalStorage<PendingSignIn>();

function googleImage(
  profile: { picture?: unknown; image?: unknown } | undefined
): string | null {
  if (typeof profile?.picture === "string" && profile.picture) {
    return profile.picture;
  }
  if (typeof profile?.image === "string" && profile.image) {
    return profile.image;
  }
  return null;
}

async function readIncomingAnonId(): Promise<string | null> {
  try {
    const { cookies } = await import("next/headers");
    const token = (await cookies()).get(SESSION_COOKIE)?.value;
    const session = await verifySessionToken(token);
    return session?.userId ?? null;
  } catch {
    return null;
  }
}

function createNextAuth() {
  const clientId = process.env.AUTH_GOOGLE_ID?.trim() ?? "";
  const clientSecret = process.env.AUTH_GOOGLE_SECRET?.trim() ?? "";

  return NextAuth({
    secret: getAuthSecret(),
    trustHost: true,
    session: { strategy: "jwt", maxAge: 60 },
    providers:
      clientId && clientSecret
        ? [
            Google({
              clientId,
              clientSecret,
              checks: ["pkce", "state"],
              authorization: "https://accounts.google.com/o/oauth2/v2/auth",
              token: "https://oauth2.googleapis.com/token",
              userinfo: "https://openidconnect.googleapis.com/v1/userinfo",
            }),
          ]
        : [],
    callbacks: {
      async jwt({ token, account, profile }) {
        if (account?.provider === "google" && account.providerAccountId) {
          const result = await completeGoogleSignIn({
            googleSub: account.providerAccountId,
            email: profile?.email,
            emailVerified: profile?.email_verified === true,
            name: profile?.name,
            image: googleImage(profile),
            anonUserId: await readIncomingAnonId(),
          });
          token.appUserId = result.user.id;
          const store = pendingSignIn.getStore();
          if (store) {
            store.appUserId = result.user.id;
            store.name = result.user.name;
          }
        }
        return token;
      },
    },
    pages: {
      error: "/",
    },
  });
}

let cached: ReturnType<typeof createNextAuth> | null = null;

export function getAuthjs() {
  if (!cached) cached = createNextAuth();
  return cached;
}

export function signIn(
  ...args: Parameters<ReturnType<typeof createNextAuth>["signIn"]>
) {
  return getAuthjs().signIn(...args);
}

export function signOut(
  ...args: Parameters<ReturnType<typeof createNextAuth>["signOut"]>
) {
  return getAuthjs().signOut(...args);
}

function isGoogleSignInPath(url: string): boolean {
  try {
    const path = new URL(url).pathname.replace(/\/$/, "");
    return (
      path.endsWith("/api/auth/signin/google") ||
      path.endsWith("/auth/signin/google")
    );
  } catch {
    return false;
  }
}

function authActionPath(url: string): string {
  try {
    return new URL(url).pathname.replace(/\/$/, "");
  } catch {
    return "";
  }
}

/** Keep the OAuth redirect cookie until Google returns or the user signs out. */
export function shouldPreserveAuthjsCallbackUrl(url: string): boolean {
  const path = authActionPath(url);
  return (
    path.endsWith("/api/auth/csrf") ||
    path.endsWith("/auth/csrf") ||
    path.includes("/api/auth/signin/") ||
    path.includes("/auth/signin/")
  );
}

export function shouldExpireAuthjsCallbackUrl(url: string): boolean {
  const path = authActionPath(url);
  return (
    path.includes("/api/auth/callback/") ||
    path.includes("/auth/callback/") ||
    path.endsWith("/api/auth/signout") ||
    path.endsWith("/auth/signout")
  );
}

async function finalizeAuthResponse(
  res: Response,
  requestUrl: string
): Promise<NextResponse> {
  const out = new NextResponse(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });

  const pending = pendingSignIn.getStore();
  const appUserId = pending?.appUserId;
  if (typeof appUserId === "string" && appUserId.startsWith("user_")) {
    attachSessionCookie(out, await mintSessionFor(appUserId));
    attachNameHint(out, pending?.name);
  }

  stripAuthjsSessionTokenCookies(out);
  if (shouldExpireAuthjsCallbackUrl(requestUrl)) {
    expireAuthjsCallbackUrlCookies(out);
  }
  return out;
}

export async function handleAuthRequest(
  request: NextRequest,
  method: "GET" | "POST"
): Promise<NextResponse> {
  if (isGoogleSignInPath(request.url) && !isGoogleOAuthConfigured()) {
    return handleApiError(new GoogleAuthNotConfiguredError());
  }

  try {
    return await pendingSignIn.run({}, async () => {
      const handlers = getAuthjs().handlers;
      const res =
        method === "GET"
          ? await handlers.GET(request)
          : await handlers.POST(request);
      return finalizeAuthResponse(res, request.url);
    });
  } catch (error) {
    return handleApiError(error);
  }
}
