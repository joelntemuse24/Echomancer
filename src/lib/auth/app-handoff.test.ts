import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { resetDatabase } from "@/test/harness";
import {
  computePkceChallenge,
  consumeAppHandoff,
  encodeAppChallengeCookie,
  isValidChallenge,
  isValidCode,
  isValidVerifier,
  issueAppHandoff,
  readAppChallengeCookie,
} from "@/lib/auth/app-handoff";

function base64Url(bytes: Buffer): string {
  return bytes
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function pkcePair() {
  const verifier = base64Url(randomBytes(32));
  return { verifier, challenge: computePkceChallenge(verifier) };
}

beforeEach(async () => {
  await resetDatabase();
});

describe("app handoff format", () => {
  it("accepts 43–128 base64url characters and rejects everything else", () => {
    const { verifier, challenge } = pkcePair();
    expect(isValidChallenge(challenge)).toBe(true);
    expect(isValidVerifier(verifier)).toBe(true);
    expect(isValidCode(verifier)).toBe(true);
    for (const bad of ["", "short", "a".repeat(42), "a".repeat(129), "abc+", "has space", null]) {
      expect(isValidChallenge(bad)).toBe(false);
      expect(isValidCode(bad)).toBe(false);
      expect(isValidVerifier(bad)).toBe(false);
    }
  });

  it("round-trips a challenge cookie and rejects a tampered next path", () => {
    const { challenge } = pkcePair();
    const encoded = encodeAppChallengeCookie(challenge, "/dashboard/voice");
    expect(encoded).toBeTruthy();
    expect(readAppChallengeCookie(encoded)).toEqual({
      challenge,
      nextPath: "/dashboard/voice",
    });
    expect(readAppChallengeCookie("nope")).toBeNull();
    const evil = encodeAppChallengeCookie(challenge, "/dashboard/queue");
    expect(evil).toBeTruthy();
    const tampered = `${challenge}.${Buffer.from("//evil.com", "utf8")
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/g, "")}`;
    expect(readAppChallengeCookie(tampered)).toBeNull();
  });
});

describe("issueAppHandoff / consumeAppHandoff", () => {
  it("issues a one-time code that the matching verifier can consume", async () => {
    const { verifier, challenge } = pkcePair();
    const issued = await issueAppHandoff({
      userId: "user_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      challenge,
      nextPath: "/dashboard/voice",
    });
    expect(isValidCode(issued.code)).toBe(true);
    const consumed = await consumeAppHandoff({ code: issued.code, verifier });
    expect(consumed).toEqual({
      userId: "user_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      nextPath: "/dashboard/voice",
    });
  });

  it("rejects a replay of the same code", async () => {
    const { verifier, challenge } = pkcePair();
    const issued = await issueAppHandoff({
      userId: "user_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      challenge,
      nextPath: "/dashboard/queue",
    });
    expect(await consumeAppHandoff({ code: issued.code, verifier })).toBeTruthy();
    expect(await consumeAppHandoff({ code: issued.code, verifier })).toBeNull();
  });

  it("rejects an expired code", async () => {
    const { verifier, challenge } = pkcePair();
    const issued = await issueAppHandoff({
      userId: "user_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      challenge,
      nextPath: "/dashboard/queue",
      ttlMs: 1,
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await consumeAppHandoff({ code: issued.code, verifier })).toBeNull();
  });

  it("rejects a PKCE verifier mismatch and burns the code", async () => {
    const { challenge } = pkcePair();
    const other = pkcePair();
    const issued = await issueAppHandoff({
      userId: "user_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      challenge,
      nextPath: "/dashboard/queue",
    });
    expect(
      await consumeAppHandoff({ code: issued.code, verifier: other.verifier })
    ).toBeNull();
    expect(
      await consumeAppHandoff({ code: issued.code, verifier: other.verifier })
    ).toBeNull();
  });

  it("rejects invalid code or verifier formats without consuming a row", async () => {
    const { verifier, challenge } = pkcePair();
    const issued = await issueAppHandoff({
      userId: "user_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      challenge,
      nextPath: "/dashboard/queue",
    });
    expect(await consumeAppHandoff({ code: "nope", verifier })).toBeNull();
    expect(await consumeAppHandoff({ code: issued.code, verifier: "short" })).toBeNull();
    expect(await consumeAppHandoff({ code: issued.code, verifier })).toEqual({
      userId: "user_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      nextPath: "/dashboard/queue",
    });
  });
});
