import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import {
  isAndroidAppRequest,
  isLegacyHost,
  normalizeHost,
  shouldServeLegacyMinimalPage,
} from "@/lib/legacy-host";
import { config, proxy } from "@/proxy";

/** Next compiles the matcher with path-to-regexp; the body is plain JS regex. */
function matches(path: string): boolean {
  const pattern = config.matcher[0];
  if (!pattern) throw new Error("matcher missing");
  return new RegExp(`^${pattern}$`).test(path);
}

describe("proxy matcher", () => {
  it.each([
    "/",
    "/dashboard",
    "/dashboard/player/abc",
    "/api/jobs/1",
    "/api/tts/clone-preview/payload~sig",
    "/api/storage/audiobooks/j/full.mp3",
    "/api/storage/pdfs/u/content.txt",
    "/sign-in",
    "/auth/app-start",
    "/auth/app-handoff",
    "/auth/app-return",
    "/auth/app-callback",
    "/api/auth/app/exchange",
  ])("runs on %s", (path) => {
    expect(matches(path)).toBe(true);
  });

  it.each([
    "/voice-previews/standard.mp3",
    "/logo.png",
    "/robots.txt",
    "/icons/app.svg",
    "/_next/static/chunks/x.js",
    "/_next/image",
    "/favicon.ico",
    "/.well-known/assetlinks.json",
  ])("skips %s", (path) => {
    expect(matches(path)).toBe(false);
  });
});

describe("app auth handoff paths", () => {
  it.each([
    "/auth/app-start",
    "/auth/app-handoff",
    "/auth/app-return",
    "/auth/app-callback",
    "/api/auth/app/exchange",
  ])("issues a session on %s without redirecting", async (path) => {
    const res = await proxy(new NextRequest(`https://echomancer.xyz${path}`));
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("x-middleware-override-headers") ?? "").toContain(
      "x-ec-session"
    );
  });
});

describe("legacy host helper", () => {
  it("normalizes case, port, and forwarded chains", () => {
    expect(normalizeHost("Echomancer.XYZ:443")).toBe("echomancer.xyz");
    expect(normalizeHost("www.echomancer.xyz, proxy.internal")).toBe(
      "www.echomancer.xyz"
    );
    expect(normalizeHost("localhost:3000")).toBe("localhost");
    expect(normalizeHost(null)).toBe("");
    expect(isLegacyHost("WWW.ECHOMANCER.XYZ:443")).toBe(true);
    expect(isLegacyHost("sonalit.io")).toBe(false);
    expect(isLegacyHost("worker.echomancer.xyz")).toBe(false);
  });

  it("serves the minimal page only for legacy page requests", () => {
    expect(shouldServeLegacyMinimalPage("echomancer.xyz", "/")).toBe(true);
    expect(shouldServeLegacyMinimalPage("www.echomancer.xyz", "/pricing")).toBe(true);
    expect(shouldServeLegacyMinimalPage("echomancer.xyz", "/api/billing/webhook")).toBe(false);
    expect(shouldServeLegacyMinimalPage("echomancer.xyz", "/api/auth/callback/google")).toBe(false);
    expect(shouldServeLegacyMinimalPage("echomancer.xyz", "/icon-512.png")).toBe(false);
    expect(shouldServeLegacyMinimalPage("echomancer.xyz", "/favicon.ico")).toBe(false);
    expect(shouldServeLegacyMinimalPage("echomancer.xyz", "/manifest.webmanifest")).toBe(false);
    expect(shouldServeLegacyMinimalPage("echomancer.xyz", "/.well-known/assetlinks.json")).toBe(false);
    expect(shouldServeLegacyMinimalPage("echomancer.xyz", "/auth/app-callback")).toBe(false);
    expect(shouldServeLegacyMinimalPage("echomancer.xyz", "/auth/app-start")).toBe(false);
    expect(shouldServeLegacyMinimalPage("echomancer.xyz", "/auth/app-handoff")).toBe(false);
    expect(shouldServeLegacyMinimalPage("echomancer.xyz", "/auth/app-return")).toBe(false);
    expect(shouldServeLegacyMinimalPage("echomancer.xyz", "/sign-in/confirm")).toBe(false);
    expect(shouldServeLegacyMinimalPage("sonalit.io", "/")).toBe(false);
    expect(shouldServeLegacyMinimalPage("localhost:3000", "/")).toBe(false);
  });

  it("exempts the installed Android app, by its X-Requested-With package", () => {
    expect(isAndroidAppRequest("xyz.echomancer.app")).toBe(true);
    expect(isAndroidAppRequest("  XYZ.ECHOMANCER.APP  ")).toBe(true);
    expect(isAndroidAppRequest("xyz.echomancer.twa")).toBe(true);
    expect(isAndroidAppRequest("XMLHttpRequest")).toBe(false);
    expect(isAndroidAppRequest("com.other.app")).toBe(false);
    expect(isAndroidAppRequest(null)).toBe(false);
    expect(isAndroidAppRequest("")).toBe(false);
    expect(
      shouldServeLegacyMinimalPage("echomancer.xyz", "/", "xyz.echomancer.app")
    ).toBe(false);
    expect(
      shouldServeLegacyMinimalPage(
        "www.echomancer.xyz",
        "/dashboard",
        "XYZ.ECHOMANCER.APP"
      )
    ).toBe(false);
    expect(
      shouldServeLegacyMinimalPage("echomancer.xyz", "/", "xyz.echomancer.twa")
    ).toBe(false);
    expect(shouldServeLegacyMinimalPage("echomancer.xyz", "/")).toBe(true);
    expect(
      shouldServeLegacyMinimalPage("echomancer.xyz", "/", "XMLHttpRequest")
    ).toBe(true);
    expect(
      shouldServeLegacyMinimalPage("echomancer.xyz", "/", "com.other.app")
    ).toBe(true);
  });
});

describe("legacy echomancer.xyz host", () => {
  it.each(["https://echomancer.xyz/", "https://www.echomancer.xyz/dashboard"])(
    "serves the minimal page for a page request to %s",
    async (url) => {
      const res = await proxy(new NextRequest(url));
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("vary") ?? "").toContain("X-Requested-With");
      const body = await res.text();
      expect(body).toContain("we make");
      expect(body).toContain('href="https://sonalit.io"');
      expect(body).toContain(">sonalit</a>");
      expect(body).toContain("font-variant:small-caps");
      expect(res.headers.get("set-cookie")).toBeNull();
    }
  );

  it.each([
    "https://echomancer.xyz/api/billing/webhook",
    "https://echomancer.xyz/api/auth/callback/google",
    "https://echomancer.xyz/api/jobs",
    "https://echomancer.xyz/icon-512.png",
    "https://echomancer.xyz/favicon.ico",
    "https://echomancer.xyz/manifest.webmanifest",
    "https://echomancer.xyz/.well-known/assetlinks.json",
    "https://echomancer.xyz/auth/app-callback",
    "https://echomancer.xyz/auth/app-start",
    "https://echomancer.xyz/auth/app-handoff",
    "https://echomancer.xyz/auth/app-return",
    "https://echomancer.xyz/sign-in/confirm",
  ])("does not serve the minimal page for %s", async (url) => {
    const res = await proxy(new NextRequest(url));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type") ?? "").not.toContain("text/html");
    expect(await res.text()).not.toContain("we make");
  });

  it.each([
    "https://sonalit.io/",
    "https://www.sonalit.io/pricing",
    "https://echomancer-v2-preview.vercel.app/",
    "http://localhost:3000/",
    "http://127.0.0.1:3000/dashboard",
  ])("serves the full app (no minimal page) on %s", async (url) => {
    const res = await proxy(new NextRequest(url));
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain("we make");
  });
});

describe("legacy host with the installed Android app header", () => {
  it.each(["https://echomancer.xyz/", "https://www.echomancer.xyz/"])(
    "serves the full app and still runs the session logic for %s with the app package header",
    async (url) => {
      const res = await proxy(
        new NextRequest(url, {
          headers: { "x-requested-with": "xyz.echomancer.app" },
        })
      );
      expect(res.status).toBe(200);
      expect(await res.text()).not.toContain("we make");
      expect(res.headers.get("x-middleware-override-headers") ?? "").toContain(
        "x-ec-session"
      );
    }
  );

  it("serves the full app for the older TWA package header, trimmed and case-insensitive", async () => {
    const res = await proxy(
      new NextRequest("https://echomancer.xyz/dashboard", {
        headers: { "x-requested-with": "  XYZ.ECHOMANCER.TWA  " },
      })
    );
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain("we make");
  });

  it.each([undefined, "XMLHttpRequest", "com.other.app"])(
    "serves the minimal page on echomancer.xyz with x-requested-with %s",
    async (value) => {
      const res = await proxy(
        new NextRequest("https://echomancer.xyz/", {
          headers: value ? { "x-requested-with": value } : undefined,
        })
      );
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toContain("we make");
      expect(res.headers.get("set-cookie")).toBeNull();
    }
  );

  it("serves the minimal page on www.echomancer.xyz without the app header", async () => {
    const res = await proxy(new NextRequest("https://www.echomancer.xyz/"));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("we make");
  });
});

describe("signed clone preview", () => {
  it("does not set a cookie, even when the request already has a session", async () => {
    const res = await proxy(
      new NextRequest("https://echomancer.xyz/api/tts/clone-preview/payload~sig", {
        headers: { cookie: "ec_session=already-set" },
      })
    );
    expect(res.headers.get("set-cookie")).toBeNull();
  });
});
