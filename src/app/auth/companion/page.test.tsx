/** @vitest-environment jsdom */
import { createHash, webcrypto } from "node:crypto";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ANDROID_COMPANION_CALLBACK, ANDROID_COMPANION_ID, COMPANION_CODE_TTL_MS } from "@/lib/auth/companion-client";
import CompanionPage from "./page";

const userId = "user_ada";
const key = createHash("sha256").update(userId).digest("hex").slice(0, 16);
const query = {
  client_id: "a".repeat(32), redirect_uri: `https://${"a".repeat(32)}.chromiumapp.org/`,
  code_challenge: "b".repeat(43), code_challenge_method: "S256", state: "request_1",
};
const androidQuery = { ...query, client_id: ANDROID_COMPANION_ID, redirect_uri: ANDROID_COMPANION_CALLBACK };
let viewer = { signedIn: true, key, email: "ada@example.org" };
let voice: string | null;
const writes = vi.fn();
const approvalResponse = vi.fn<() => Response>();
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("next/navigation", () => ({ redirect: (url: string) => { throw new Error(url); } }));
vi.mock("@/components/sonalit-logo", () => ({ SonalitHomeCorner: () => null }));
vi.mock("@/lib/auth/companion", () => ({
  validateClient: (id: string, uri: string) => [query, androidQuery].some((input) =>
    id === input.client_id && uri === input.redirect_uri),
}));
vi.mock("@/lib/auth/session", () => ({
  SESSION_COOKIE: "ec_session", verifySessionToken: async () => ({ userId: viewer.signedIn ? userId : "anon_one" }),
  isDurableUserId: (id: string) => id === userId,
}));
vi.mock("@/lib/reader/voice", () => ({ getReadingVoice: async () => voice }));
vi.mock("@/components/viewer-identity", () => ({ useViewerSnapshot: () => viewer, peekViewerIdentity: () => viewer }));

beforeEach(() => {
  viewer = { signedIn: true, key, email: "ada@example.org" };
  voice = null;
  approvalResponse.mockReset().mockImplementation(() => Response.json({ error: "Account changed" }, { status: 409 }));
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url === "/api/tts/voices") return Response.json({ voices: [
      { id: "drew", provider: "drew", displayName: "Drew" }, { id: "clone:one", displayName: "One" },
    ] });
    if (init.body) writes(url, init.method, JSON.parse(String(init.body)));
    if (url === "/api/account/reading-voice") {
      if (init.body) voice = JSON.parse(String(init.body)).catalogVoiceId;
      return Response.json({ userId, catalogVoiceId: voice });
    }
    return approvalResponse();
  });
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  writes.mockClear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("returns through the shared sign-in page with every connection parameter intact", async () => {
  viewer.signedIn = false;
  const next = `/auth/companion?${new URLSearchParams(query)}`;
  await expect(CompanionPage({ searchParams: Promise.resolve(query) })).rejects.toThrow(`/sign-in?next=${encodeURIComponent(next)}`);
});

it.each([{ state: "" }, { state: ["one", "two"] }, { code_challenge_method: "plain" },
  { code_challenge: "bad" }, { redirect_uri: "https://example.org/" }])("rejects malformed connections %j", async (invalid) => {
  render(await CompanionPage({ searchParams: Promise.resolve({ ...query, ...invalid }) }));
  expect(screen.getByRole("alert").textContent).toContain("Invalid connection");
  expect(screen.queryByText("Cancel")).toBeNull();
  expect(writes).not.toHaveBeenCalled();
});

it("saves a confirmed voice, then waits for a separate approval click", async () => {
  render(await CompanionPage({ searchParams: Promise.resolve(query) }));
  const selector = await screen.findByLabelText("Default reading voice");
  fireEvent.change(selector, { target: { value: "clone:one" } });
  expect(writes).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Confirm voice"));
  const approve = await screen.findByRole("button", { name: "Connect" });
  expect(writes.mock.calls).toEqual([["/api/account/reading-voice", "PUT", { userId, catalogVoiceId: "clone:one", onlyIfUnset: false }]]);
  fireEvent.click(approve);
  expect((await screen.findByRole("alert")).textContent).toBe("Account changed");
  expect(writes).toHaveBeenLastCalledWith("/api/auth/companion/approve", "POST", {
    userId, clientId: query.client_id, redirectUri: query.redirect_uri, state: query.state, challenge: query.code_challenge,
  });
});

it("shows the saved voice without approving", async () => {
  voice = "clone:one";
  render(await CompanionPage({ searchParams: Promise.resolve(query) }));
  expect(await screen.findByText("Reading voice: One")).toBeTruthy();
  expect(writes).not.toHaveBeenCalled();
});

it.each(["timer", "click"])("reissues the Android link after expiry detected by %s", async (trigger) => {
  voice = "drew";
  const callback = (code: string) => `${ANDROID_COMPANION_CALLBACK}?code=${code}&state=${androidQuery.state}`;
  approvalResponse
    .mockImplementationOnce(() => Response.json({ redirectUrl: callback("first") }))
    .mockImplementationOnce(() => Response.json({ error: "Could not connect." }, { status: 503 }))
    .mockImplementationOnce(() => Response.json({ redirectUrl: callback("replacement") }));
  render(await CompanionPage({ searchParams: Promise.resolve(androidQuery) }));
  const connect = await screen.findByRole("button", { name: "Connect" });
  vi.useFakeTimers();
  const start = Date.now();
  const returnLink = () => screen.getByRole("link", { name: "Return to the Sonalit Android app" });
  await act(async () => { fireEvent.click(connect); });
  expect(returnLink().getAttribute("href")).toBe(callback("first"));
  if (trigger === "timer") {
    act(() => { vi.advanceTimersByTime(COMPANION_CODE_TTL_MS - 1); });
    expect(returnLink().getAttribute("href")).toBe(callback("first"));
    act(() => { vi.advanceTimersByTime(1); });
  } else {
    // Simulate returning to a backgrounded tab before its timer runs.
    vi.setSystemTime(start + COMPANION_CODE_TTL_MS);
    expect(fireEvent.click(returnLink())).toBe(false);
  }
  expect(screen.queryByRole("link", { name: "Return to the Sonalit Android app" })).toBeNull();
  const reissue = () => screen.getByRole("button", { name: "Get a new return link" });
  await act(async () => { fireEvent.click(reissue()); });
  expect(screen.getByRole("alert").textContent).toBe("Could not connect.");
  await act(async () => { fireEvent.click(reissue()); });
  expect(returnLink().getAttribute("href")).toBe(callback("replacement"));
  const approval = ["/api/auth/companion/approve", "POST", {
    userId, clientId: androidQuery.client_id, redirectUri: androidQuery.redirect_uri,
    state: androidQuery.state, challenge: androidQuery.code_challenge,
  }];
  expect(writes.mock.calls).toEqual([approval, approval, approval]);
});

it("blocks unavailable saved clones without substituting Drew", async () => {
  voice = "clone:missing";
  render(await CompanionPage({ searchParams: Promise.resolve(query) }));
  expect((await screen.findByRole("alert")).textContent).toMatch(/unavailable/);
  expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();
  expect(writes).not.toHaveBeenCalled();
});

it("cancels to the validated extension callback with just the denial and original state", async () => {
  render(await CompanionPage({ searchParams: Promise.resolve(query) }));
  await screen.findByLabelText("Default reading voice");
  const cancel = screen.getByRole("link", { name: "Cancel" });
  expect(cancel.getAttribute("href")).toBe(`${query.redirect_uri}?error=access_denied&state=${query.state}`);
  expect(writes).not.toHaveBeenCalled();
});
