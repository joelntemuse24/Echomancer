/**
 * The old domain after the rename to Sonalit.
 *
 * `echomancer.xyz` (and its `www`) no longer serves the app: page requests
 * get one minimal page pointing at sonalit.io. Everything that is not a
 * page — API routes (the Stripe webhook, auth, worker callbacks, storage,
 * cron), Next assets, static files, and the Android app-link paths —
 * passes through to the normal proxy logic so those keep working on the
 * old host. Every other host gets the full app unchanged.
 */

const LEGACY_HOSTS = new Set(["echomancer.xyz", "www.echomancer.xyz"]);

/**
 * Android app-link paths that must keep working on the old host. `/auth/*`
 * covers app-callback/app-return plus app-start/app-handoff, which the
 * Android shell also drives (`proxy.test.ts` pins all of them on this host).
 */
const APP_LINK_PATHS = ["/auth", "/sign-in/confirm"] as const;

/** First host in a (possibly comma-joined) header value, lowercased, port stripped. */
export function normalizeHost(raw: string | null | undefined): string {
  if (!raw) return "";
  const first = raw.split(",")[0]?.trim().toLowerCase() ?? "";
  if (first.startsWith("[")) {
    const end = first.indexOf("]");
    return end >= 0 ? first.slice(0, end + 1) : first;
  }
  return (first.split(":")[0] ?? "").replace(/\.$/, "");
}

export function isLegacyHost(raw: string | null | undefined): boolean {
  return LEGACY_HOSTS.has(normalizeHost(raw));
}

/** Paths that are never replaced by the minimal page, on any host. */
export function isLegacyExemptPath(pathname: string): boolean {
  if (pathname === "/api" || pathname.startsWith("/api/")) return true;
  if (pathname.startsWith("/_next/")) return true;
  if (pathname.startsWith("/.well-known/")) return true;
  // Static files: anything whose last segment carries a file extension
  // (favicon.ico, icons, manifest.webmanifest, voice samples, …).
  if (/\.[^/]+$/.test(pathname)) return true;
  for (const path of APP_LINK_PATHS) {
    if (pathname === path || pathname.startsWith(`${path}/`)) return true;
  }
  return false;
}

/** True when this request should get the minimal page instead of the app. */
export function shouldServeLegacyMinimalPage(
  rawHost: string | null | undefined,
  pathname: string
): boolean {
  return isLegacyHost(rawHost) && !isLegacyExemptPath(pathname);
}

export const LEGACY_MINIMAL_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sonalit</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:wght@300&display=swap" rel="stylesheet">
<style>
html,body{margin:0;height:100%;background:#0a0a0a;color:#f5f5f5}
body{min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:"Cormorant Garamond",Georgia,serif;font-weight:300;font-variant:small-caps;letter-spacing:-0.03em}
p{margin:0;font-size:2rem;line-height:1.4}
a{color:inherit;text-decoration:underline;text-underline-offset:0.18em}
</style>
</head>
<body><p>we make <a href="https://sonalit.io">sonalit</a></p></body>
</html>
`;
