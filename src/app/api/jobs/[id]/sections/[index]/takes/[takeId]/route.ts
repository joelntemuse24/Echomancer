import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/errors";
import { requireOwnedJob, requireSession } from "@/lib/auth/guard";
import { studioEntitled } from "@/lib/tts/studio-store";
import { selectSectionTake } from "@/lib/tts/studio-sections";
import { downloadFile, uploadFile } from "@/lib/storage";
import { execute, queryOne } from "@/lib/turso";
import { parseSegmentMap } from "@/lib/tts/section-index";
import { studioUnavailableResponse } from "@/lib/features/studio-gate";

export async function POST(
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
    const take = await selectSectionTake(id, takeId);
    if (!take) return NextResponse.json({ error: "Take not found" }, { status: 404 });
    const bytes = await downloadFile(take.storageKey);
    const sectionPath = `audiobooks/${id}/sections/${String(take.sectionIndex).padStart(4, "0")}.mp3`;
    await uploadFile(
      `audiobooks/${id}/sections`,
      `${String(take.sectionIndex).padStart(4, "0")}.mp3`,
      bytes,
      "audio/mpeg"
    );
    const job = await queryOne<{ segments_json: string | null }>(
      `SELECT segments_json FROM jobs WHERE id = ?`,
      [id]
    );
    const segments = parseSegmentMap(job?.segments_json).map((segment) =>
      segment.index === take.sectionIndex
        ? { ...segment, path: sectionPath, status: "ready" as const }
        : segment
    );
    await execute(
      `UPDATE jobs SET segments_json = ?, audio_storage_path = NULL, updated_at = unixepoch()
       WHERE id = ? AND deleted_at IS NULL`,
      [JSON.stringify(segments), id]
    );
    return NextResponse.json({ ok: true, takeId: take.id, sectionIndex: take.sectionIndex });
  } catch (error) {
    return handleApiError(error);
  }
}
