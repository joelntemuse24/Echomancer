/**
 * One-time PKCE handoff so the Capacitor WebView can receive `ec_session`
 * after Google sign-in finishes in a Chrome Custom Tab.
 *
 * The Custom Tab holds Auth.js PKCE/state cookies. The WebView holds the
 * verifier. A short-lived code, stored only as a SHA-256 hash, is bound to
 * the WebView's challenge and consumed once.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { NextResponse } from "next/server";
import {
  isValidChallenge,
  isValidCode,
  isValidVerifier,
} from "@/lib/auth/app-handoff-format";
import { safeNextPath } from "@/lib/auth/email-login";
import { isProductionRuntime } from "@/lib/auth/session";
import { execute, query, queryOne } from "@/lib/turso";

export {
  APP_VERIFIER_MAX_AGE_MS,
  isValidChallenge,
  isValidCode,
  isValidVerifier,
} from "@/lib/auth/app-handoff-format";

export const APP_CHALLENGE_COOKIE = "ec_app_challenge";
export const APP_HANDOFF_TTL_MS = 120_000;
export const APP_CHALLENGE_MAX_AGE_SECONDS = 900;

const CREATE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS app_auth_handoffs (
  code_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  challenge TEXT NOT NULL,
  next_path TEXT NOT NULL,
  expires_at INTEGER NOT NULL
)`;

let tableReady = false;

export function resetAppHandoffTableCache(): void {
  tableReady = false;
}

function base64UrlEncode(bytes: Buffer): string {
  return bytes
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

export function computePkceChallenge(verifier: string): string {
  return base64UrlEncode(createHash("sha256").update(verifier, "utf8").digest());
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function challengesMatch(expected: string, actual: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(actual);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export async function ensureAppAuthHandoffsTable(): Promise<void> {
  if (tableReady) return;
  await execute(CREATE_TABLE_SQL);
  tableReady = true;
}

export async function issueAppHandoff(input: {
  userId: string;
  challenge: string;
  nextPath: string;
  ttlMs?: number;
}): Promise<{ code: string; expiresAt: number }> {
  if (!isValidChallenge(input.challenge)) {
    throw new Error("Invalid app handoff challenge.");
  }
  await ensureAppAuthHandoffsTable();
  const now = Date.now();
  await execute(`DELETE FROM app_auth_handoffs WHERE expires_at <= ?`, [now]);

  const code = base64UrlEncode(randomBytes(32));
  const ttlMs = input.ttlMs ?? APP_HANDOFF_TTL_MS;
  const expiresAt = now + ttlMs;
  await execute(
    `INSERT INTO app_auth_handoffs (code_hash, user_id, challenge, next_path, expires_at)
     VALUES (?, ?, ?, ?, ?)`,
    [
      sha256Hex(code),
      input.userId,
      input.challenge,
      safeNextPath(input.nextPath),
      expiresAt,
    ]
  );
  return { code, expiresAt };
}

type HandoffRow = {
  user_id: string;
  challenge: string;
  next_path: string;
};

async function consumeHandoffRow(
  codeHash: string,
  now: number
): Promise<HandoffRow | null> {
  try {
    const rows = await query<HandoffRow>(
      `DELETE FROM app_auth_handoffs
       WHERE code_hash = ? AND expires_at > ?
       RETURNING user_id, challenge, next_path`,
      [codeHash, now]
    );
    return rows[0] ?? null;
  } catch {
    const row = await queryOne<HandoffRow>(
      `SELECT user_id, challenge, next_path FROM app_auth_handoffs
       WHERE code_hash = ? AND expires_at > ?
       LIMIT 1`,
      [codeHash, now]
    );
    if (!row) return null;
    const deleted = await execute(
      `DELETE FROM app_auth_handoffs WHERE code_hash = ? AND expires_at > ?`,
      [codeHash, now]
    );
    return deleted.rowsAffected === 1 ? row : null;
  }
}

export async function consumeAppHandoff(input: {
  code: unknown;
  verifier: unknown;
}): Promise<{ userId: string; nextPath: string } | null> {
  if (!isValidCode(input.code) || !isValidVerifier(input.verifier)) {
    return null;
  }
  await ensureAppAuthHandoffsTable();
  const row = await consumeHandoffRow(sha256Hex(input.code), Date.now());
  if (!row) return null;
  const computed = computePkceChallenge(input.verifier);
  if (!challengesMatch(row.challenge, computed)) return null;
  return { userId: row.user_id, nextPath: safeNextPath(row.next_path) };
}

export function encodeAppChallengeCookie(
  challenge: string,
  nextPath: string
): string | null {
  if (!isValidChallenge(challenge)) return null;
  const next = safeNextPath(nextPath);
  const encodedNext = base64UrlEncode(Buffer.from(next, "utf8"));
  return `${challenge}.${encodedNext}`;
}

export function readAppChallengeCookie(
  raw: string | undefined | null
): { challenge: string; nextPath: string } | null {
  if (!raw) return null;
  const dot = raw.indexOf(".");
  if (dot <= 0 || dot === raw.length - 1) return null;
  const challenge = raw.slice(0, dot);
  const encodedNext = raw.slice(dot + 1);
  if (!isValidChallenge(challenge)) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(encodedNext)) return null;
  let nextPath: string;
  try {
    nextPath = Buffer.from(encodedNext, "base64url").toString("utf8");
  } catch {
    return null;
  }
  if (safeNextPath(nextPath) !== nextPath) return null;
  return { challenge, nextPath };
}

export function appChallengeCookieOptions() {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: isProductionRuntime(),
    path: "/",
    maxAge: APP_CHALLENGE_MAX_AGE_SECONDS,
  };
}

function serializeAppChallengeCookie(value: string, maxAge: number): string {
  const options = appChallengeCookieOptions();
  const parts = [
    `${APP_CHALLENGE_COOKIE}=${value}`,
    `Path=${options.path}`,
    `Max-Age=${maxAge}`,
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (options.secure) parts.push("Secure");
  return parts.join("; ");
}

export function attachAppChallengeCookie<T extends NextResponse>(
  response: T,
  challenge: string,
  nextPath: string
): T {
  const value = encodeAppChallengeCookie(challenge, nextPath);
  if (!value) return response;
  // Append so a prior Auth.js Set-Cookie list is not replaced.
  response.headers.append(
    "Set-Cookie",
    serializeAppChallengeCookie(value, APP_CHALLENGE_MAX_AGE_SECONDS)
  );
  return response;
}

export function clearAppChallengeCookie<T extends NextResponse>(response: T): T {
  response.headers.append("Set-Cookie", serializeAppChallengeCookie("", 0));
  return response;
}
