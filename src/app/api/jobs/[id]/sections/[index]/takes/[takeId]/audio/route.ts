import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/errors";
import { requireOwnedJob, requireSession } from "@/lib/auth/guard";
import { studioEntitled } from "@/lib/tts/studio-store";
import { getSectionTake } from "@/lib/tts/studio-sections";
import { downloadFile } from "@/lib/storage";
import { studioUnavailableResponse } from "@/lib/features/studio-gate";

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string; index: string; takeId: string }> }
) {
  const hidden = studioUnavailableResponse();
  if (hidden) return hidden;
  try {
    const session = await requireSession(request);
    const { id, takeId } = await context.params;
    await requireOwnedJob(request, id);
    if (!(await studioEntitled(session.userId))) {
      return NextResponse.json(
        { error: "Studio is part of Premium.", code: "STUDIO_NOT_IN_PLAN" },
        { status: 402 }
      );
    }
    const take = await getSectionTake(id, takeId);
    if (!take) return NextResponse.json({ error: "Take not found" }, { status: 404 });
    const bytes = await downloadFile(take.storageKey);
    const download = request.nextUrl.searchParams.get("download") === "1";
    return new NextResponse(new Uint8Array(bytes), {
      headers: {
        "Content-Type": "audio/mpeg",
        "Content-Length": String(bytes.length),
        "Cache-Control": "private, max-age=3600",
        ...(download
          ? { "Content-Disposition": `attachment; filename="take-${take.id}.mp3"` }
          : {}),
      },
    });
  } catch (error) {
    return handleApiError(error);
  }
}
