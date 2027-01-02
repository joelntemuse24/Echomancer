import { brotliCompressSync, deflateRawSync, deflateSync, gzipSync } from "node:zlib";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { computePkceChallenge } from "@/lib/auth/app-handoff";
import { exchangeCode, issueCode, listCompanions, revokeCompanion } from "@/lib/auth/companion";
import { ANDROID_COMPANION_CALLBACK, ANDROID_COMPANION_ID } from "@/lib/auth/companion-client";
import { setPageDepsForTests, type PageDeps, type PageResponse } from "@/lib/fetch-public-page";
import { URL_MAX_BYTES } from "@/lib/paste-limits";
import { execute, query } from "@/lib/turso";
import { buildRequest, resetDatabase, SIGNED_IN_A } from "@/test/harness";
import { POST } from "./route";

const path = "/api/reader/article";
const url = "https://public.example/article";
const fetchPage = vi.fn<PageDeps["request"]>(async (): Promise<PageResponse> => ({ status: 200,
  headers: { "content-type": "text/plain" }, body: Buffer.from("  Hello  \n") }));
const lookup = vi.fn<PageDeps["lookup"]>(async () => [{ address: "93.184.216.34", family: 4 as const }]);
let access: string;

beforeEach(async () => {
  await resetDatabase();
  vi.stubEnv("COMPANION_ANDROID_ENABLED", "1");
  await execute("INSERT INTO users (id, google_sub) VALUES (?, 'reader')", [SIGNED_IN_A]);
  const verifier = "v".repeat(43);
  const binding = { clientId: ANDROID_COMPANION_ID, redirectUri: ANDROID_COMPANION_CALLBACK, state: "android_state" };
  const code = await issueCode({ ...binding, userId: SIGNED_IN_A, challenge: computePkceChallenge(verifier) });
  access = (await exchangeCode({ ...binding, code, verifier }))!.accessToken;
  setPageDepsForTests({ lookup, request: fetchPage });
});
afterEach(() => { vi.unstubAllEnvs(); vi.resetAllMocks(); setPageDepsForTests(null); });

async function share(link: string, signed = true) {
  return POST(await buildRequest(path, { method: "POST", userId: SIGNED_IN_A,
    body: { url: link }, headers: signed ? { authorization: `Bearer ${access}` } : {} }));
}

it("requires a companion bearer, not the WebView cookie", async () => {
  expect((await share(url, false)).status).toBe(401);
  expect(fetchPage).not.toHaveBeenCalled();
});

it("returns readable text without charging or adding an upload", async () => {
  const response = await share(url);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  expect(await response.text()).toBe("  Hello  \n");
  expect(await query("SELECT * FROM uploads")).toEqual([]);
  expect(await query("SELECT * FROM usage_logs")).toEqual([]);
});

it("never follows a redirect that resolves to a link-local address", async () => {
  fetchPage.mockResolvedValueOnce({ status: 302,
    headers: { "content-type": "text/plain", location: "https://private.example/article" }, body: Buffer.alloc(0) });
  lookup.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }]);
  lookup.mockResolvedValueOnce([{ address: "169.254.169.254", family: 4 }]);
  expect(await (await share(url)).json()).toMatchObject({ code: "URL_BLOCKED" });
  expect(fetchPage).toHaveBeenCalledTimes(1);
});

it("does not import public PDFs or new file types into the reader", async () => {
  fetchPage.mockResolvedValueOnce({ status: 200, headers: { "content-type": "application/pdf" }, body: Buffer.from("%PDF-1.4") });
  expect(await (await share(url)).json()).toMatchObject({ code: "URL_UNSUPPORTED" });
  expect(await query("SELECT * FROM uploads")).toEqual([]);
});

it("returns the whole UTF-8 article across chunks beyond the buffered response limit", async () => {
  // Put the emoji astride the first chunk's UTF-16 boundary.
  const text = "a".repeat(64 * 1024 - 1) + "\u{1F30A}\n" + '"Quoted" shoreline.\n'.repeat(270_000);
  const source = Buffer.from(text);
  expect(source.length).toBeGreaterThan(5 * 1024 * 1024);
  fetchPage.mockResolvedValueOnce({ status: 200, headers: { "content-type": "text/plain" }, body: source });

  const response = await share(url);
  expect(response.status).toBe(200);
  expect(response.headers.has("content-length")).toBe(false);
  const [inspection, full] = response.body!.tee();
  const received = new Response(full).text();
  const reader = inspection.getReader();
  try {
    const opening = await reader.read();
    expect(opening.done).toBe(false);
    expect(opening.value!.byteLength).toBeLessThan(source.length);
  } finally {
    await reader.cancel();
  }
  expect(await received).toBe(text);
});

it.each([
  "<h1>Just a moment...</h1><p>Enable JavaScript and cookies to continue</p>",
  "<h1>Just a moment...</h1><p>Enable JavaScript and cookies to continue</p><p>Performance &amp; security by Cloudflare</p>",
  '<h1>Just a moment...</h1><p>Enable JavaScript and cookies to continue</p>' +
    '<div>Ray ID: <code>9c62ad04e1a44ed2</code></div><p>Performance &amp; security by Cloudflare</p>',
  "<div>Log in</div><div>Sign up</div><div>My Books</div><div>Subjects</div>" +
    "<div>Trending</div><p>Verification failed. Please try again.</p>",
])("rejects HTML challenge or navigation chrome delivered with status 200", async (html) => {
  fetchPage.mockResolvedValueOnce({ status: 200, headers: { "content-type": "text/html" },
    body: Buffer.from(`<html><body>${html}</body></html>`) });
  const response = await share(url);
  expect(response.status).toBe(422);
  expect(await response.json()).toMatchObject({ code: "URL_EMPTY" });
});

it.each([
  "<article><p>Ray ID: 9c62ad04e1a44ed2</p></article>",
  "<article><p>Enable JavaScript and cookies to continue</p><p>Ray ID: 9c62ad04e1a44ed2</p>" +
    "<p>Include this identifier when contacting our support team.</p></article>",
])("accepts Ray ID outside a standalone challenge", async (html) => {
  fetchPage.mockResolvedValueOnce({ status: 200, headers: { "content-type": "text/html" },
    body: Buffer.from(html) });
  const response = await share(url);
  expect(response.status).toBe(200);
  expect(await response.text()).toContain("Ray ID: 9c62ad04e1a44ed2");
});

it("accepts a real HTML article shorter than the book extraction minimum", async () => {
  fetchPage.mockResolvedValueOnce({ status: 200, headers: { "content-type": "text/html" },
    body: Buffer.from("<html><body><nav>Log in</nav><article><p>The tide turned at dawn.</p></article></body></html>") });
  const response = await share(url);
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("The tide turned at dawn.");
});

it("returns an auth error for a revoked connection without requesting the page", async () => {
  const [connection] = await listCompanions(SIGNED_IN_A);
  await revokeCompanion(SIGNED_IN_A, connection!.familyId);
  const response = await share(url);
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: "Connect to Sonalit." });
  expect(fetchPage).not.toHaveBeenCalled();
});


it("accepts short account-help prose with multiple sign-in labels", async () => {
  const html = "<article><h1>Sign in or sign up</h1><p>Log in with your email.</p><p>To sign up, choose Create account.</p></article>";
  fetchPage.mockResolvedValueOnce({ status: 200, headers: { "content-type": "text/html" }, body: Buffer.from(html) });
  const response = await share(url);
  expect(response.status).toBe(200);
  expect(await response.text()).toContain("To sign up, choose Create account.");
});

it.each([
  ["gzip", gzipSync], ["deflate", deflateSync], ["deflate", deflateRawSync], ["br", brotliCompressSync],
] as const)("enforces the decoded limit while expanding %s", async (encoding, compress) => {
  const body = compress(Buffer.alloc(URL_MAX_BYTES + 1, 65));
  expect(body.length).toBeLessThan(URL_MAX_BYTES);
  fetchPage.mockResolvedValueOnce({ status: 200, headers: { "content-type": "text/plain", "content-encoding": encoding }, body });
  const response = await share(url);
  expect(response.status).toBe(422);
  expect(await response.json()).toMatchObject({ code: "URL_TOO_LARGE" });
});
