/** @vitest-environment jsdom */
import { createHash, webcrypto } from "node:crypto";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import CompanionPage from "./page";

const userId = "user_ada";
const key = createHash("sha256").update(userId).digest("hex").slice(0, 16);
const query = {
  client_id: "a".repeat(32), redirect_uri: `https://${"a".repeat(32)}.chromiumapp.org/`,
  code_challenge: "b".repeat(43), code_challenge_method: "S256", state: "request_1",
};
let viewer = { signedIn: true, key, email: "ada@example.org" };
let voice: string | null;
const writes = vi.fn();
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("next/navigation", () => ({ redirect: (url: string) => { throw new Error(url); } }));
vi.mock("@/components/sonalit-logo", () => ({ SonalitHomeCorner: () => null }));
vi.mock("@/lib/auth/companion", () => ({
  validateClient: (id: string, uri: string) => id === query.client_id && uri === query.redirect_uri,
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
    return Response.json({ error: "Account changed" }, { status: 409 });
  });
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  writes.mockClear();
  vi.unstubAllGlobals();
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
