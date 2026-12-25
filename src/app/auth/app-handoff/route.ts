import { NextRequest, NextResponse } from "next/server";
import {
  APP_CHALLENGE_COOKIE,
  clearAppChallengeCookie,
  issueAppHandoff,
  readAppChallengeCookie,
} from "@/lib/auth/app-handoff";
import {
  isDurableUserId,
  readSession,
} from "@/lib/auth/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function noStore(response: NextResponse): NextResponse {
  response.headers.set("Cache-Control", "no-store");
  response.headers.set("Referrer-Policy", "no-referrer");
  return response;
}

function fail(request: NextRequest): NextResponse {
  const response = NextResponse.redirect(
    new URL("/sign-in?error=app_handoff", request.url),
    302
  );
  clearAppChallengeCookie(response);
  return noStore(response);
}

export async function GET(request: NextRequest) {
  const session = await readSession(request);
  const challenge = readAppChallengeCookie(
    request.cookies.get(APP_CHALLENGE_COOKIE)?.value
  );
  if (!session || !isDurableUserId(session.userId) || !challenge) {
    return fail(request);
  }

  const issued = await issueAppHandoff({
    userId: session.userId,
    challenge: challenge.challenge,
    nextPath: challenge.nextPath,
  });
  const response = NextResponse.redirect(
    new URL(
      `/auth/app-return?code=${encodeURIComponent(issued.code)}`,
      request.url
    ),
    302
  );
  clearAppChallengeCookie(response);
  return noStore(response);
}
