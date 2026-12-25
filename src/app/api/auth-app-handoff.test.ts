import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import {
  UPLOAD_ID_A,
  USER_A,
  buildRequest,
  jobRow,
  resetDatabase,
  routeParams,
  seedJob,
  seedUpload,
  sessionCookieFor,
} from "@/test/harness";
import { AUTH_HINT_COOKIE, NAME_HINT_COOKIE } from "@/lib/auth/auth-hint";
import {
  APP_CHALLENGE_COOKIE,
  computePkceChallenge,
  encodeAppChallengeCookie,
  issueAppHandoff,
} from "@/lib/auth/app-handoff";
import { completeGoogleSignIn } from "@/lib/auth/google";
import { SESSION_COOKIE, verifySessionToken } from "@/lib/auth/session";
import { execute } from "@/lib/turso";

const JOB_A = "aaaaaaaa-0000-4000-8000-0000000000a1";
const GOOGLE_SUB = "118000000000000000099";
const ORIGIN = "http://localhost:3000";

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

function setCookies(response: Response): string[] {
  return typeof response.headers.getSetCookie === "function"
    ? response.headers.getSetCookie()
    : [];
}

function cookieMap(response: Response): Map<string, string> {
  const map = new Map<string, string>();
  for (const raw of setCookies(response)) {
    const [pair] = raw.split(";");
    const eq = pair?.indexOf("=") ?? -1;
    if (eq < 0 || !pair) continue;
    map.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
  return map;
}

beforeEach(async () => {
  await resetDatabase();
});

describe("GET /auth/app-start", () => {
  it("rejects an invalid challenge", async () => {
    const { GET } = await import("@/app/auth/app-start/route");
    const response = await GET(
      new NextRequest("http://localhost/auth/app-start?challenge=nope")
    );
    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("sanitizes next, redirects to Google, and keeps Auth.js plus challenge cookies", async () => {
    const { challenge } = pkcePair();
    const { GET } = await import("@/app/auth/app-start/route");
    const response = await GET(
      new NextRequest(
        `http://localhost/auth/app-start?challenge=${encodeURIComponent(challenge)}&next=${encodeURIComponent("//evil.com")}`
      )
    );
    expect(response.status).toBeGreaterThanOrEqual(300);
    expect(response.status).toBeLessThan(400);
    const location = response.headers.get("location") ?? "";
    expect(location).toContain("accounts.google.com");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");

    const cookies = setCookies(response);
    const names = cookies.map((raw) => raw.split("=")[0]?.trim());
    expect(names.some((name) => name?.includes("pkce"))).toBe(true);
    expect(names.some((name) => name?.includes("state"))).toBe(true);
    expect(names.some((name) => name?.includes("csrf"))).toBe(true);
    expect(names).toContain(APP_CHALLENGE_COOKIE);

    const callbackCookies = cookies.filter((raw) => {
      const name = raw.split("=")[0]?.trim();
      return name === "authjs.callback-url" || name === "__Secure-authjs.callback-url";
    });
    expect(callbackCookies.length).toBeGreaterThan(0);
    for (const raw of callbackCookies) {
      expect(raw).not.toMatch(/Max-Age=0/i);
      const value = decodeURIComponent(raw.split(";")[0]?.split("=").slice(1).join("=") ?? "");
      expect(value).toContain("/auth/app-handoff");
      expect(value.length).toBeGreaterThan(0);
    }

    const challengeCookie = cookieMap(response).get(APP_CHALLENGE_COOKIE);
    expect(challengeCookie?.startsWith(`${challenge}.`)).toBe(true);
    const encodedNext = challengeCookie?.slice(challenge.length + 1) ?? "";
    expect(Buffer.from(encodedNext, "base64url").toString("utf8")).toBe(
      "/dashboard/queue"
    );
  });
});

describe("GET /auth/app-handoff", () => {
  it("redirects when the durable session or challenge cookie is missing", async () => {
    const { GET } = await import("@/app/auth/app-handoff/route");
    const missing = await GET(new NextRequest("http://localhost/auth/app-handoff"));
    expect(missing.status).toBe(302);
    expect(missing.headers.get("location")).toContain("/sign-in?error=app_handoff");
    expect(setCookies(missing).join("\n")).toContain(`${APP_CHALLENGE_COOKIE}=`);

    const anon = await GET(
      await buildRequest("/auth/app-handoff", { userId: USER_A })
    );
    expect(anon.headers.get("location")).toContain("/sign-in?error=app_handoff");
  });

  it("issues a code for a signed-in user and clears the challenge cookie", async () => {
    const { session } = await completeGoogleSignIn({
      googleSub: GOOGLE_SUB,
      email: "app@example.com",
      name: "App User",
    });
    const { challenge } = pkcePair();
    const cookie = `${await sessionCookieFor(session.userId)}; ${APP_CHALLENGE_COOKIE}=${encodeAppChallengeCookie(challenge, "/dashboard/voice")}`;
    const { GET } = await import("@/app/auth/app-handoff/route");
    const response = await GET(
      await buildRequest("/auth/app-handoff", { cookie })
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    const location = response.headers.get("location") ?? "";
    expect(location).toContain("/auth/app-return?code=");
    const cleared = setCookies(response).find((raw) =>
      raw.startsWith(`${APP_CHALLENGE_COOKIE}=`)
    );
    expect(cleared).toMatch(/Max-Age=0/i);
  });
});

describe("POST /api/auth/app/exchange", () => {
  async function signedInUser() {
    return completeGoogleSignIn({
      googleSub: GOOGLE_SUB,
      email: "app@example.com",
      name: "App User",
      emailVerified: true,
    });
  }

  it("rejects a cross-origin submit", async () => {
    const { POST } = await import("@/app/api/auth/app/exchange/route");
    const { verifier, challenge } = pkcePair();
    const { user } = await signedInUser();
    const issued = await issueAppHandoff({
      userId: user.id,
      challenge,
      nextPath: "/dashboard/queue",
    });
    const response = await POST(
      await buildRequest("/api/auth/app/exchange", {
        method: "POST",
        body: { code: issued.code, verifier },
        headers: { origin: "https://evil.example", "content-type": "application/json" },
      })
    );
    expect(response.status).toBe(401);
  });

  it("merges the anonymous library and attaches session cookies", async () => {
    const pdfPath = await seedUpload({
      id: UPLOAD_ID_A,
      userId: USER_A,
      text: "Chapter one. ".repeat(40),
    });
    await seedJob({
      id: JOB_A,
      userId: USER_A,
      pdfStoragePath: pdfPath,
    });

    const { user } = await signedInUser();
    const { verifier, challenge } = pkcePair();
    const issued = await issueAppHandoff({
      userId: user.id,
      challenge,
      nextPath: "/dashboard/voice",
    });

    const { POST } = await import("@/app/api/auth/app/exchange/route");
    const response = await POST(
      await buildRequest("/api/auth/app/exchange", {
        method: "POST",
        userId: USER_A,
        body: { code: issued.code, verifier },
        headers: {
          origin: ORIGIN,
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
        },
      })
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as { ok?: boolean; next?: string };
    expect(body).toEqual({ ok: true, next: "/dashboard/voice" });

    const cookies = cookieMap(response);
    const session = await verifySessionToken(cookies.get(SESSION_COOKIE));
    expect(session?.userId).toBe(user.id);
    expect(cookies.get(AUTH_HINT_COOKIE)).toBe("1");
    expect(cookies.get(NAME_HINT_COOKIE)).toBe("App%20User");
    expect((await jobRow(JOB_A))?.user_id).toBe(user.id);

    const { GET } = await import("@/app/api/jobs/[id]/route");
    const mine = await GET(
      await buildRequest(`/api/jobs/${JOB_A}`, { userId: user.id }),
      routeParams({ id: JOB_A })
    );
    expect(mine.status).toBe(200);
  });

  it("returns 401 when the users row is gone", async () => {
    const { user } = await signedInUser();
    const { verifier, challenge } = pkcePair();
    const issued = await issueAppHandoff({
      userId: user.id,
      challenge,
      nextPath: "/dashboard/queue",
    });
    await execute(`DELETE FROM users WHERE id = ?`, [user.id]);

    const { POST } = await import("@/app/api/auth/app/exchange/route");
    const response = await POST(
      await buildRequest("/api/auth/app/exchange", {
        method: "POST",
        body: { code: issued.code, verifier },
        headers: {
          origin: ORIGIN,
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
        },
      })
    );
    expect(response.status).toBe(401);
    expect(cookieMap(response).has(SESSION_COOKIE)).toBe(false);
  });
});
