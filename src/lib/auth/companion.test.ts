import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { computePkceChallenge, consumeAppHandoff, issueAppHandoff } from "@/lib/auth/app-handoff";
import {
  authenticateCompanion,
  exchangeCode,
  issueCode,
  listCompanions,
  revokeCompanion,
  rotateRefresh,
  validateClient,
} from "@/lib/auth/companion";
import { ANDROID_COMPANION_CALLBACK, ANDROID_COMPANION_ID, COMPANION_CODE_TTL_MS } from "@/lib/auth/companion-client";
import { EMAIL_LOGIN_TTL_SECONDS } from "@/lib/auth/email-login";
import { execute, query } from "@/lib/turso";
import { resetDatabase, SIGNED_IN_A, SIGNED_IN_B, USER_A } from "@/test/harness";

const clientId = "a".repeat(32);
const second = "b".repeat(32);
const redirectUri = `https://${clientId}.chromiumapp.org/`;
const state = randomBytes(32).toString("base64url");
const verifier = randomBytes(32).toString("base64url");
const binding = { clientId, redirectUri, state };
const consent = { ...binding, challenge: computePkceChallenge(verifier), userId: SIGNED_IN_A };
const now = Date.UTC(2026, 11, 1);

beforeEach(async () => {
  await resetDatabase();
  vi.stubEnv("COMPANION_EXTENSION_IDS", `${second}, ${clientId}`);
  vi.spyOn(Date, "now").mockReturnValue(now);
  await execute(`INSERT INTO users (id, google_sub) VALUES (?, 'a'), (?, 'b')`, [SIGNED_IN_A, SIGNED_IN_B]);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function exchange(code: string) {
  return exchangeCode({ ...binding, code, verifier });
}

async function connect() {
  const pair = await exchange(await issueCode(consent));
  if (!pair) throw new Error("Expected a companion grant");
  return pair;
}

function auth(token: string) {
  return authenticateCompanion(new Request("https://example.org/", {
    headers: { authorization: `Bearer ${token}`, cookie: "ec_session=ignored" },
  }));
}

it("allows only configured extension IDs and the exact callback", async () => {
  expect(validateClient(clientId, redirectUri)).toBe(true);
  for (const uri of [redirectUri.slice(0, -1), redirectUri + "?a", redirectUri + "#", redirectUri.replace("https", "http")]) {
    expect(validateClient(clientId, uri)).toBe(false);
    await expect(issueCode({ ...consent, redirectUri: uri })).rejects.toThrow();
  }
  const code = await issueCode(consent);
  expect(await exchangeCode({ ...binding, code, verifier, redirectUri: redirectUri + "evil" })).toBeNull();
  vi.stubEnv("COMPANION_EXTENSION_IDS", "");
  expect(validateClient(clientId, redirectUri)).toBe(false);
  expect(await exchange(code)).toBeNull();
});

it("registers Android separately and binds its grant to one exact HTTPS App Link", async () => {
  const android = { ...binding, clientId: ANDROID_COMPANION_ID, redirectUri: ANDROID_COMPANION_CALLBACK };
  vi.stubEnv("COMPANION_ANDROID_ENABLED", "");
  vi.stubEnv("COMPANION_EXTENSION_IDS", `${clientId},${ANDROID_COMPANION_ID}`);
  await expect(issueCode({ ...consent, ...android })).rejects.toThrow();
  vi.stubEnv("COMPANION_ANDROID_ENABLED", "1");
  for (const bad of [
    redirectUri, ANDROID_COMPANION_CALLBACK + "?code=x", ANDROID_COMPANION_CALLBACK + "#",
    ANDROID_COMPANION_CALLBACK + "/", ANDROID_COMPANION_CALLBACK.replace("https", "http"),
    ANDROID_COMPANION_CALLBACK.replace("sonalit.io", "sonalit.io:443"),
    "https://sonalit.io/auth/app-callback", "echomancer://auth/callback",
  ]) expect(validateClient(ANDROID_COMPANION_ID, bad)).toBe(false);
  expect(validateClient(clientId, ANDROID_COMPANION_CALLBACK)).toBe(false);
  const code = await issueCode({ ...consent, ...android });
  expect(await consumeAppHandoff({ code, verifier })).toBeNull();
  const pair = await exchangeCode({ ...android, code, verifier });
  expect(await auth(pair!.accessToken)).toMatchObject({ userId: SIGNED_IN_A });
  expect(await listCompanions(SIGNED_IN_A)).toEqual([
    { familyId: expect.any(String), clientId: ANDROID_COMPANION_ID, createdAt: now },
  ]);
});

it("reissues an expired Android code for the same state and challenge", async () => {
  vi.stubEnv("COMPANION_ANDROID_ENABLED", "1");
  const input = { ...consent, clientId: ANDROID_COMPANION_ID, redirectUri: ANDROID_COMPANION_CALLBACK };
  const oldCode = await issueCode(input);
  vi.mocked(Date.now).mockReturnValue(now + COMPANION_CODE_TTL_MS);
  expect(await exchangeCode({ ...input, code: oldCode, verifier })).toBeNull();
  const newCode = await issueCode(input);
  expect(newCode).not.toBe(oldCode);
  expect(await exchangeCode({ ...input, code: newCode, verifier })).not.toBeNull();
  expect(await exchangeCode({ ...input, code: newCode, verifier })).toBeNull();
});

it("requires a durable account, a challenge and state", async () => {
  for (const invalid of [{ userId: USER_A }, { userId: "user_missing" }, { challenge: "bad" }, { state: "" }]) {
    await expect(issueCode({ ...consent, ...invalid })).rejects.toThrow();
  }
});

it("binds and burns codes on wrong state, verifier or client", async () => {
  for (const wrong of [{ state: state + "x" }, { verifier: verifier + "x" },
    { clientId: second, redirectUri: `https://${second}.chromiumapp.org/` }]) {
    const code = await issueCode(consent);
    expect(await exchangeCode({ ...binding, code, verifier, ...wrong })).toBeNull();
    expect(await exchange(code)).toBeNull();
  }
});

it("separates Android and companion grants and permits only one concurrent exchange", async () => {
  const code = await issueCode(consent);
  expect(await consumeAppHandoff({ code, verifier })).toBeNull();
  const android = await issueAppHandoff({ ...consent, nextPath: "/" });
  expect(await exchange(android.code)).toBeNull();
  const results = await Promise.all([exchange(code), exchange(code)]);
  expect(results.filter(Boolean)).toHaveLength(1);
  expect(await exchange(code)).toBeNull();
  expect(await listCompanions(SIGNED_IN_A)).toHaveLength(1);
});

it("stores only hashes and authenticates only a current bearer access token", async () => {
  const code = await issueCode(consent);
  const stored = JSON.stringify(await query(`SELECT * FROM companion_codes`));
  expect(stored).not.toContain(code);
  expect(stored).not.toContain(state);
  const pair = await exchange(code);
  if (!pair) throw new Error("Expected tokens");
  expect(pair.expiresIn).toBe(EMAIL_LOGIN_TTL_SECONDS);
  expect(await auth(pair.accessToken)).toEqual({ userId: SIGNED_IN_A, familyId: expect.any(String) });
  expect(await auth(pair.refreshToken)).toBeNull();
  expect(await auth(pair.accessToken + ", extra")).toBeNull();
  expect(await authenticateCompanion(new Request("https://example.org/", {
    headers: { cookie: `ec_session=${pair.accessToken}` },
  }))).toBeNull();
  expect(await rotateRefresh(pair.accessToken)).toBeNull();
  const rows = JSON.stringify(await query(`SELECT * FROM companion_families`));
  expect(rows).not.toContain(pair.accessToken);
  expect(rows).not.toContain(pair.refreshToken);
});

it("expires codes and access, and does not extend family expiry on refresh", async () => {
  const code = await issueCode(consent);
  const pair = await connect();
  vi.mocked(Date.now).mockReturnValue(now + COMPANION_CODE_TTL_MS);
  expect(await exchange(code)).toBeNull();
  vi.mocked(Date.now).mockReturnValue(now + pair.expiresIn * 1000);
  expect(await auth(pair.accessToken)).toBeNull();
  const end = now + 365 * 86400_000;
  vi.mocked(Date.now).mockReturnValue(end - 1);
  const rotated = await rotateRefresh(pair.refreshToken);
  if (!rotated) throw new Error("Expected rotation");
  expect(await auth(rotated.accessToken)).toBeTruthy();
  vi.mocked(Date.now).mockReturnValue(end);
  expect(await auth(rotated.accessToken)).toBeNull();
  expect(await rotateRefresh(rotated.refreshToken)).toBeNull();
  expect(await listCompanions(SIGNED_IN_A)).toEqual([]);
});

it("revokes all descendants on replay without affecting another family", async () => {
  const original = await connect();
  const other = await connect();
  const next = await rotateRefresh(original.refreshToken);
  if (!next) throw new Error("Expected rotation");
  expect(await auth(original.accessToken)).toBeNull();
  const latest = await rotateRefresh(next.refreshToken);
  if (!latest) throw new Error("Expected second rotation");
  expect(await rotateRefresh(original.refreshToken)).toBeNull();
  expect(await auth(latest.accessToken)).toBeNull();
  expect(await rotateRefresh(latest.refreshToken)).toBeNull();
  expect(await auth(other.accessToken)).toBeTruthy();
});

it("serializes racing refreshes and revokes even the winner", async () => {
  const { refreshToken } = await connect();
  const results = await Promise.all([rotateRefresh(refreshToken), rotateRefresh(refreshToken)]);
  expect(results.filter(Boolean)).toHaveLength(1);
  const winner = results.find(Boolean)!;
  expect(await auth(winner.accessToken)).toBeNull();
  expect(await rotateRefresh(winner.refreshToken)).toBeNull();
  expect(await listCompanions(SIGNED_IN_A)).toEqual([]);
});

it("scopes listing and disconnect to the owner, even during rotation", async () => {
  const pair = await connect();
  const [device] = await listCompanions(SIGNED_IN_A);
  expect(device).toEqual({ familyId: expect.any(String), clientId, createdAt: now });
  expect(await listCompanions(SIGNED_IN_B)).toEqual([]);
  await revokeCompanion(SIGNED_IN_B, device.familyId);
  expect(await auth(pair.accessToken)).toEqual({ userId: SIGNED_IN_A, familyId: device.familyId });
  const [rotated] = await Promise.all([
    rotateRefresh(pair.refreshToken), revokeCompanion(SIGNED_IN_A, device.familyId),
  ]);
  expect(await auth(rotated?.accessToken ?? pair.accessToken)).toBeNull();
  expect(await rotateRefresh(rotated?.refreshToken ?? pair.refreshToken)).toBeNull();
});

it.each([true, false])("rejects deleted accounts with foreign keys enabled: %s", async (enabled) => {
  await execute(`PRAGMA foreign_keys = ${enabled ? "ON" : "OFF"}`);
  const code = await issueCode(consent);
  const pair = await connect();
  const rotated = await rotateRefresh(pair.refreshToken);
  if (!rotated) throw new Error("Expected rotation");
  await execute(`DELETE FROM users WHERE id = ?`, [SIGNED_IN_A]);
  if (enabled) {
    expect(await query(`SELECT * FROM companion_codes`)).toEqual([]);
    expect(await query(`SELECT * FROM companion_families`)).toEqual([]);
    expect(await query(`SELECT * FROM companion_used_refresh`)).toEqual([]);
  }
  expect(await exchange(code)).toBeNull();
  expect(await auth(rotated.accessToken)).toBeNull();
  expect(await rotateRefresh(rotated.refreshToken)).toBeNull();
  expect(await listCompanions(SIGNED_IN_A)).toEqual([]);
});
