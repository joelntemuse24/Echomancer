import { NextResponse, type NextRequest } from "next/server";
import {
  SESSION_HEADER,
  attachAuthHint,
  attachSessionCookie,
  isSessionConfigured,
  mintSession,
  readSession,
} from "@/lib/auth/session";
import {
  LEGACY_MINIMAL_PAGE_HTML,
  shouldServeLegacyMinimalPage,
} from "@/lib/legacy-host";

/**
 * Give every signed-out visitor a signed anonymous session before they reach
 * a route. Existing `user_*` cookies are left alone.
 *
 * Route handlers re-verify via `resolveSessionUserId()`, so this is purely
 * about *issuing* the cookie early enough that the first upload already has
 * an owner. The header is always overwritten — a client cannot smuggle in an
 * identity of its own.
 */
export async function proxy(request: NextRequest) {
  // The old domain serves only the minimal page (see `@/lib/legacy-host`):
  // API routes, assets, static files, the Android app-link paths, and the
  // installed Android app (recognised by `X-Requested-With: <package>`)
  // are exempt and fall through to the session logic below. No session
  // cookie is minted for the minimal page itself.
  const host =
    request.headers.get("x-forwarded-host") ??
    request.headers.get("host") ??
    request.nextUrl.host;
  if (
    shouldServeLegacyMinimalPage(
      host,
      request.nextUrl.pathname,
      request.headers.get("x-requested-with")
    )
  ) {
    return new NextResponse(LEGACY_MINIMAL_PAGE_HTML, {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        Vary: "X-Requested-With",
      },
    });
  }

  // Companion APIs never issue a browser session. Consent remains cookie-only.
  const path = request.nextUrl.pathname;
  if (path === "/api/auth/companion/token" || path.startsWith("/api/reader/")) {
    const headers = new Headers(request.headers);
    headers.delete(SESSION_HEADER);
    headers.delete("cookie");
    return NextResponse.next({ request: { headers } });
  }

  // Signed clone-preview bytes are cached at the edge. A session cookie on
  // this response would make that cache refuse the entry, and minting one
  // for a cookieless fetch would do the same.
  if (request.nextUrl.pathname.startsWith("/api/tts/clone-preview/")) {
    return NextResponse.next();
  }

  if (!isSessionConfigured()) return NextResponse.next();

  const existing = await readSession(request);
  const session = existing ?? (await mintSession());

  const headers = new Headers(request.headers);
  headers.set(SESSION_HEADER, session.token);

  const response = NextResponse.next({ request: { headers } });
  if (!existing) attachSessionCookie(response, session);
  else if (!request.nextUrl.pathname.startsWith("/api/auth/")) {
    // Login and logout set the hint on their own response. Setting it here
    // from the incoming session would race that Set-Cookie.
    attachAuthHint(response, session.userId);
  }
  return response;
}

/**
 * Static public files (committed voice samples, images, robots.txt,
 * `/.well-known/assetlinks.json`, …) skip the proxy: each match is a Node
 * function invocation on Vercel, and they need no session. A cookie on
 * assetlinks would also keep the TWA verification response from being a
 * plain static file. API routes always match, whatever their extension —
 * `/api/storage/…/full.mp3` reads the session this proxy forwards.
 * `proxy.test.ts` pins which paths match.
 */
export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon\\.ico|voice-previews/|\\.well-known/|(?!api/).*\\.(?:mp3|wav|ogg|png|jpe?g|gif|svg|ico|webp|txt|xml|webmanifest|woff2?|map)$).*)",
  ],
};
