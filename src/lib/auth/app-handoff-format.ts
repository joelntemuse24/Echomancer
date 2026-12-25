/** Client-safe PKCE format checks. No Node crypto. */

export const APP_VERIFIER_MAX_AGE_MS = 15 * 60_000;

const BASE64URL = /^[A-Za-z0-9_-]{43,128}$/;

export function isValidChallenge(value: unknown): value is string {
  return typeof value === "string" && BASE64URL.test(value);
}

export function isValidCode(value: unknown): value is string {
  return typeof value === "string" && BASE64URL.test(value);
}

export function isValidVerifier(value: unknown): value is string {
  return typeof value === "string" && BASE64URL.test(value);
}
