import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computePkceChallenge } from "@/lib/auth/app-handoff";
import { CHARS_PER_AUDIO_HOUR } from "@/lib/billing/plans";
import { completeReaderChunk, releaseReaderChunk, reserveReaderChunk } from "@/lib/billing/reader-usage";
import { execute } from "@/lib/turso";
import { proxy } from "@/proxy";
import { buildRequest, resetDatabase, SIGNED_IN_A, SIGNED_IN_B, USER_A } from "@/test/harness";
import { POST as approve } from "./auth/companion/approve/route";
import { POST as exchange } from "./auth/companion/token/route";
import { DELETE as disconnect, GET as list } from "./account/companions/route";
import { DELETE as signOut } from "./reader/connection/route";
import { GET as me } from "./reader/me/route";

const clientId = "a".repeat(32);
const redirectUri = `https://${clientId}.chromiumapp.org/`;
const verifier = "x".repeat(43);
const state = "s".repeat(43);
const userId = SIGNED_IN_A;
const origin = "http://localhost";
const body = { clientId, redirectUri, state, userId, challenge: computePkceChallenge(verifier) };
const approvePath = "/api/auth/companion/approve";
const tokenPath = "/api/auth/companion/token";
const accountPath = "/api/account/companions";
const token = async (data: object) => exchange(await buildRequest(tokenPath, { body: data }));
const read = async (access: string) => me(await buildRequest("/api/reader/me", {
  userId: SIGNED_IN_B, headers: { authorization: `Bearer ${access}` },
}));

async function connect() {
  const consent = await approve(await buildRequest(approvePath, { userId, body, headers: { origin } }));
  expect(consent.status).toBe(200);
  const url = new URL((await consent.json()).redirectUrl);
  expect(url.origin + url.pathname).toBe(redirectUri);
  expect(url.searchParams.get("state")).toBe(state);
  const grant = { grantType: "authorization_code", clientId, redirectUri, verifier, state, code: url.searchParams.get("code") };
  const result = await token(grant);
  expect(result.headers.get("set-cookie")).toBeNull();
  expect(result.headers.get("cache-control")).toContain("no-store");
  expect(result.status).toBe(200);
  expect((await token(grant)).status).toBe(401);
  return result.json();
}

describe("companion consent and scope", () => {
  beforeEach(async () => {
    vi.stubEnv("COMPANION_EXTENSION_IDS", clientId);
    vi.stubEnv("DREW_ENABLED", "1");
    vi.stubEnv("DREW_URL", "https://drew.example.com");
    vi.stubEnv("DREW_TOKEN", "test");
    await resetDatabase();
    await execute("INSERT INTO users (id, google_sub, reading_voice_id) VALUES (?, 'a', 'drew'), (?, 'b', NULL)", [userId, SIGNED_IN_B]);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("requires same-origin approval from the matching account with a confirmed voice", async () => {
    const submit = async (id: string, site: string, data = body) => approve(await buildRequest(approvePath, {
      userId: id, headers: { origin: site }, body: data,
    }));
    expect((await submit(USER_A, origin)).status).toBe(401);
    expect((await submit(userId, "https://other.example")).status).toBe(403);
    expect((await submit(SIGNED_IN_B, origin)).status).toBe(409);
    expect((await submit(SIGNED_IN_B, origin, { ...body, userId: SIGNED_IN_B })).status).toBe(409);
    expect((await submit(userId, origin, { ...body, redirectUri: redirectUri + "other" })).status).toBe(400);
  });

  it("never mints a session or falls back to cookie identity", async () => {
    for (const path of [tokenPath, "/api/reader/me", "/api/reader/connection"]) {
      expect((await proxy(await buildRequest(path))).headers.get("set-cookie")).toBeNull();
    }
    expect((await me(await buildRequest("/api/reader/me", { userId }))).status).toBe(401);
    expect((await read("invalid")).status).toBe(401);
  });

  it("subtracts active holds and generated hours once, restoring released capacity and keeping Premium unlimited", async () => {
    const { accessToken } = await connect();
    const remaining = async () => (await (await read(accessToken)).json()).remainingHours;
    const reserve = async (chunkId: string) => {
      const hold = await reserveReaderChunk({ userId, sessionId: "read", chunkId, chars: CHARS_PER_AUDIO_HOUR });
      if (hold.status !== "reserved") throw new Error(hold.status);
      return hold.reservation;
    };
    const first = await reserve("0");
    expect(await remaining()).toBe(24);
    await releaseReaderChunk(first);
    expect(await remaining()).toBe(25);
    expect(await completeReaderChunk(await reserve("0"), 3600)).toBe(true);
    expect(await remaining()).toBe(24);
    await reserve("1");
    expect(await remaining()).toBe(23);
    await execute("UPDATE users SET plan_id = 'premium', plan_renews_at = unixepoch() + 3600 WHERE id = ?", [userId]);
    expect(await remaining()).toBeNull();
  });

  it("limits the response to voice and allowance and revokes only the chosen connection", async () => {
    const { accessToken } = await connect();
    const other = await connect();
    expect(await (await read(accessToken)).json()).toEqual({ voice: "Drew", remainingHours: 25 });
    const headers = { authorization: `Bearer ${accessToken}` };
    expect((await list(await buildRequest(accountPath, { headers }))).status).toBe(401);
    const devices = await list(await buildRequest(accountPath, { userId }));
    const { clients } = await devices.json();
    expect(clients).toHaveLength(2);
    expect(JSON.stringify(clients)).not.toContain(accessToken);
    expect((await signOut(await buildRequest("/api/reader/connection", { headers, method: "DELETE" }))).status).toBe(204);
    expect((await read(accessToken)).status).toBe(401);
    expect((await read(other.accessToken)).status).toBe(200);
    const remaining = await (await list(await buildRequest(accountPath, { userId }))).json();
    const request = { method: "DELETE", userId, body: { familyId: remaining.clients[0].familyId } };
    expect((await disconnect(await buildRequest(accountPath, request))).status).toBe(403);
    expect((await disconnect(await buildRequest(accountPath, { ...request, headers: { origin } }))).status).toBe(204);
    expect((await read(other.accessToken)).status).toBe(401);
  });

  it("invalidates the family on refresh replay", async () => {
    const first = await connect();
    const grant = { grantType: "refresh_token", refreshToken: first.refreshToken };
    const second = await (await token(grant)).json();
    expect((await read(second.accessToken)).status).toBe(200);
    expect((await token(grant)).status).toBe(401);
    expect((await read(second.accessToken)).status).toBe(401);
  });
});
