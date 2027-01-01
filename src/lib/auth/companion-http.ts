import { NextResponse, type NextRequest } from "next/server";
import { AppError } from "@/lib/errors";
import { requireSignedIn } from "@/lib/auth/guard";

const headers = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" };

export function reply(body: unknown, status = 200) {
  return status === 204 ? new NextResponse(null, { status, headers }) : NextResponse.json(body, { status, headers });
}

export function companionError(error: unknown) {
  if (error instanceof AppError) return reply({ error: error.message, code: error.code }, error.statusCode);
  return reply({ error: "Couldn't complete the connection. Try again." }, 503);
}

export async function accountOwner(request: NextRequest) {
  if (request.headers.has("authorization")) throw new AppError("SIGN_IN_REQUIRED", "Sign in to Sonalit.", 401);
  if (request.method !== "GET") {
    const site = request.headers.get("sec-fetch-site");
    if (request.headers.get("origin") !== request.nextUrl.origin || (site && site !== "same-origin")) {
      throw new AppError("FORBIDDEN", "Same-origin request required.", 403);
    }
  }
  return (await requireSignedIn(request)).userId;
}

export async function jsonBody(request: NextRequest): Promise<unknown> {
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return null;
  return request.json().catch(() => null);
}
