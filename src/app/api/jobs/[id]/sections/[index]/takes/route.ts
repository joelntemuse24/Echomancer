import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/errors";
import { requireOwnedJob } from "@/lib/auth/guard";
import { listSectionTakes } from "@/lib/tts/studio-sections";
import { studioUnavailableResponse } from "@/lib/features/studio-gate";

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string; index: string }> }
) {
  const hidden = studioUnavailableResponse();
  if (hidden) return hidden;
  try {
    const { id, index: rawIndex } = await context.params;
    await requireOwnedJob(request, id);
    const index = Number(rawIndex);
    if (!Number.isInteger(index) || index < 0) {
      return NextResponse.json({ error: "Invalid section" }, { status: 400 });
    }
    const takes = await listSectionTakes(id, index);
    return NextResponse.json({
      takes: takes.map((take) => ({
        id: take.id,
        voice: take.voiceId,
        speed: take.speed,
        volumeDb: take.volumeDb,
        textHash: take.textHash,
        createdAt: take.createdAt,
        selected: take.selected,
        audioUrl: `/api/jobs/${id}/sections/${index}/takes/${take.id}/audio`,
        downloadUrl: `/api/jobs/${id}/sections/${index}/takes/${take.id}/audio?download=1`,
      })),
    });
  } catch (error) {
    return handleApiError(error);
  }
}
