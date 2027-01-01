import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  computePkceChallenge,
  isValidChallenge,
  isValidCode,
  isValidVerifier,
} from "@/lib/auth/app-handoff";
import { ANDROID_COMPANION_CALLBACK, ANDROID_COMPANION_ID, COMPANION_CODE_TTL_MS } from "@/lib/auth/companion-client";
import { EMAIL_LOGIN_TTL_SECONDS } from "@/lib/auth/email-login";
import { isDurableUserId, sessionCookieOptions } from "@/lib/auth/session";
import { cancelLocalFamily } from "@/lib/reader/active";
import { execute, executeBatch, getTursoClient, query, queryOne } from "@/lib/turso";

// Companion-only grants: never accepted as a web session or Android handoff.
// Codes last 2 minutes, access 15 minutes, and rotation never extends the
// family's original session lifetime (365 days). All timestamps are in ms.
const schema = `CREATE TABLE IF NOT EXISTS companion_codes (
  code_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  challenge TEXT NOT NULL,
  state_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS companion_codes_expiry ON companion_codes(expires_at);
CREATE TABLE IF NOT EXISTS companion_families (
  family_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  access_hash TEXT NOT NULL UNIQUE,
  access_expires_at INTEGER NOT NULL,
  refresh_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS companion_families_owner ON companion_families(user_id);
CREATE INDEX IF NOT EXISTS companion_families_expiry ON companion_families(expires_at);
CREATE TABLE IF NOT EXISTS companion_used_refresh (
  refresh_hash TEXT PRIMARY KEY,
  family_id TEXT NOT NULL REFERENCES companion_families(family_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS companion_used_family ON companion_used_refresh(family_id);`;

let readyClient: ReturnType<typeof getTursoClient> | undefined;
async function ensureTables() {
  const client = getTursoClient();
  if (readyClient === client) return;
  await executeBatch(schema.split(";").filter(Boolean).map((sql) => ({ sql })));
  readyClient = client;
}

function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function opaqueToken() {
  return randomBytes(32).toString("base64url");
}

function credentials() {
  return {
    accessToken: opaqueToken(),
    refreshToken: opaqueToken(),
    expiresIn: EMAIL_LOGIN_TTL_SECONDS,
  };
}

export function validateClient(clientId: string, redirectUri: string): boolean {
  if (clientId === ANDROID_COMPANION_ID) {
    return process.env.COMPANION_ANDROID_ENABLED === "1" && redirectUri === ANDROID_COMPANION_CALLBACK;
  }
  return typeof clientId === "string" && /^[a-p]{32}$/.test(clientId) &&
    redirectUri === `https://${clientId}.chromiumapp.org/` &&
    (process.env.COMPANION_EXTENSION_IDS ?? "").split(",").some((id) => id.trim() === clientId);
}

type ClientBinding = { clientId: string; redirectUri: string; state: string };

function validBinding({ clientId, redirectUri, state }: ClientBinding) {
  return validateClient(clientId, redirectUri) && typeof state === "string" &&
    /^[A-Za-z0-9_-]{1,512}$/.test(state);
}

export async function issueCode(input: ClientBinding & { userId: string; challenge: string }) {
  const { userId, clientId, redirectUri, challenge, state } = input;
  if (!isDurableUserId(userId) || !validBinding(input) || !isValidChallenge(challenge) || challenge.length !== 43) {
    throw new Error("Invalid companion authorization.");
  }
  await ensureTables();
  const now = Date.now();
  const code = opaqueToken();
  const [, , inserted] = await executeBatch([
    { sql: `DELETE FROM companion_codes WHERE expires_at <= ?`, args: [now] },
    { sql: `DELETE FROM companion_families WHERE expires_at <= ?`, args: [now] },
    {
      sql: `INSERT INTO companion_codes
              (code_hash, user_id, client_id, redirect_uri, challenge, state_hash, expires_at)
            SELECT ?, id, ?, ?, ?, ?, ? FROM users WHERE id = ?`,
      args: [hash(code), clientId, redirectUri, challenge, hash(state), now + COMPANION_CODE_TTL_MS, userId],
    },
  ]);
  if (!inserted?.rowsAffected) throw new Error("Companion authorization requires an account.");
  return code;
}

export async function exchangeCode(input: ClientBinding & { code: string; verifier: string }) {
  const { code, clientId, redirectUri, verifier, state } = input;
  if (!validBinding(input) || !isValidCode(code) || !isValidVerifier(verifier)) return null;
  await ensureTables();
  const now = Date.now();
  const tokens = credentials();
  const codeHash = hash(code);
  // The write batch consumes the code even on a mismatched proof.
  const [issued] = await executeBatch([
    {
      sql: `INSERT INTO companion_families
              (family_id, user_id, client_id, created_at, access_hash, access_expires_at, refresh_hash, expires_at)
            SELECT ?, u.id, c.client_id, ?, ?, ?, ?, ?
            FROM companion_codes c JOIN users u ON u.id = c.user_id
            WHERE c.code_hash = ? AND c.client_id = ? AND c.redirect_uri = ?
              AND c.challenge = ? AND c.state_hash = ? AND c.expires_at > ?`,
      args: [randomUUID(), now, hash(tokens.accessToken), now + tokens.expiresIn * 1000,
        hash(tokens.refreshToken), now + sessionCookieOptions().maxAge * 1000,
        codeHash, clientId, redirectUri, computePkceChallenge(verifier), hash(state), now],
    },
    { sql: `DELETE FROM companion_codes WHERE code_hash = ?`, args: [codeHash] },
  ]);
  return issued?.rowsAffected === 1 ? tokens : null;
}

export async function rotateRefresh(refreshToken: string) {
  if (!isValidCode(refreshToken)) return null;
  await ensureTables();
  const now = Date.now();
  const previous = hash(refreshToken);
  const tokens = credentials();
  // One write transaction serializes all contenders. A second use sees the
  // first rotation's history and deletes the family, including its new pair.
  const [revoked, , rotated] = await executeBatch([
    {
      sql: `DELETE FROM companion_families WHERE family_id =
              (SELECT family_id FROM companion_used_refresh WHERE refresh_hash = ?) RETURNING family_id`,
      args: [previous],
    },
    {
      sql: `INSERT INTO companion_used_refresh (refresh_hash, family_id)
            SELECT f.refresh_hash, f.family_id FROM companion_families f JOIN users u ON u.id = f.user_id
            WHERE f.refresh_hash = ? AND f.expires_at > ?`,
      args: [previous, now],
    },
    {
      sql: `UPDATE companion_families SET access_hash = ?, access_expires_at = ?, refresh_hash = ?
            WHERE refresh_hash = ? AND expires_at > ? AND EXISTS
              (SELECT 1 FROM users WHERE id = companion_families.user_id)`,
      args: [hash(tokens.accessToken), now + tokens.expiresIn * 1000, hash(tokens.refreshToken), previous, now],
    },
  ]);
  for (const row of revoked!.rows) cancelLocalFamily(String(row.family_id));
  return rotated?.rowsAffected === 1 ? tokens : null;
}

export async function authenticateCompanion(request: Request) {
  const match = /^Bearer +([a-z0-9_-]{43})$/i.exec(request.headers.get("authorization") ?? "");
  if (!match?.[1]) return null;
  await ensureTables();
  const now = Date.now();
  return queryOne<{ userId: string; familyId: string }>(
    `SELECT f.user_id AS userId, f.family_id AS familyId
     FROM companion_families f JOIN users u ON u.id = f.user_id
     WHERE f.access_hash = ? AND f.access_expires_at > ? AND f.expires_at > ?`,
    [hash(match[1]), now, now]
  );
}

export async function listCompanions(userId: string) {
  await ensureTables();
  return query<{ familyId: string; clientId: string; createdAt: number }>(
    `SELECT f.family_id AS familyId, f.client_id AS clientId, f.created_at AS createdAt
     FROM companion_families f JOIN users u ON u.id = f.user_id
     WHERE f.user_id = ? AND f.expires_at > ? ORDER BY f.created_at DESC, f.family_id`,
    [userId, Date.now()]
  );
}

export async function revokeCompanion(userId: string, familyId: string): Promise<void> {
  await ensureTables();
  const result = await execute(`DELETE FROM companion_families WHERE user_id = ? AND family_id = ?`, [userId, familyId]);
  if (result.rowsAffected) cancelLocalFamily(familyId);
}
