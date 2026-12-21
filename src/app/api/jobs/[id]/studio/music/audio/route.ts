import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/errors";
import { requireOwnedJob, requireSession } from "@/lib/auth/guard";
import { studioEntitled } from "@/lib/tts/studio-store";
import { readStudioState } from "@/lib/tts/studio-sections";
import { downloadFile } from "@/lib/storage";
import { sniffAudioContentType } from "@/lib/tts/pcm-wav";
import { studioUnavailableResponse } from "@/lib/features/studio-gate";

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const hidden = studioUnavailableResponse();
  if (hidden) return hidden;
  try {
    const session = await requireSession(request);
    const { id } = await context.params;
    await requireOwnedJob(request, id);
    if (!(await studioEntitled(session.userId))) {
      return NextResponse.json(
        { error: "Studio is part of Premium.", code: "STUDIO_NOT_IN_PLAN" },
        { status: 402 }
      );
    }
    const state = await readStudioState(id);
    if (!state.musicStorageKey) {
      return NextResponse.json({ error: "No music bed" }, { status: 404 });
    }
    const bytes = await downloadFile(state.musicStorageKey);
    const contentType = sniffAudioContentType(bytes) ?? "audio/mpeg";
    return new NextResponse(new Uint8Array(bytes), {
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(bytes.length),
        "Cache-Control": "private, max-age=3600",
      },
    });
  } catch (error) {
    return handleApiError(error);
  }
}
