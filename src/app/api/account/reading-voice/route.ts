import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { requireSignedIn } from "@/lib/auth/guard";
import { AppError, handleApiError } from "@/lib/errors";
import { getReadingVoice, saveReadingVoice } from "@/lib/reader/voice";

const input = z.object({
  userId: z.string().min(1),
  catalogVoiceId: z.string().trim().min(1).max(128),
  onlyIfUnset: z.boolean().optional(),
}).strict();

function response(userId: string, catalogVoiceId: string | null) {
  return NextResponse.json({ catalogVoiceId, userId }, {
    headers: { "Cache-Control": "private, no-store" },
  });
}

export async function GET(request: NextRequest) {
  try {
    const { userId } = await requireSignedIn(request);
    return response(userId, await getReadingVoice(userId));
  } catch (error) {
    return handleApiError(error);
  }
}

export async function PUT(request: NextRequest) {
  try {
    const { userId } = await requireSignedIn(request);
    const site = request.headers.get("sec-fetch-site");
    const origin = request.headers.get("origin");
    if ((site !== null && site !== "same-origin") ||
        (origin === null ? site !== "same-origin" : origin !== request.nextUrl.origin)) {
      throw new AppError("FORBIDDEN", "Same-origin request required.", 403);
    }
    if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      throw new AppError("INVALID_CONTENT_TYPE", "JSON required.", 415);
    }
    const body = input.parse(await request.json().catch(() => null));
    if (body.userId !== userId) {
      throw new AppError("ACCOUNT_CHANGED", "Account changed. Reload and try again.", 409);
    }
    return response(userId, await saveReadingVoice(userId, body.catalogVoiceId, body.onlyIfUnset));
  } catch (error) {
    return handleApiError(error);
  }
}
