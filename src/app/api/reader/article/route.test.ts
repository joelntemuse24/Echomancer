import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { computePkceChallenge } from "@/lib/auth/app-handoff";
import { exchangeCode, issueCode } from "@/lib/auth/companion";
import { ANDROID_COMPANION_CALLBACK, ANDROID_COMPANION_ID } from "@/lib/auth/companion-client";
import { setPageDepsForTests, type PageDeps, type PageResponse } from "@/lib/fetch-public-page";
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
  expect(await response.json()).toEqual({ text: "  Hello  \n" });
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
