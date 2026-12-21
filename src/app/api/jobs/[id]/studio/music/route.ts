import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/errors";
import { requireOwnedJob, requireSession } from "@/lib/auth/guard";
import { studioEntitled } from "@/lib/tts/studio-store";
import { looksLikeAudio, MUSIC_BED_MAX_BYTES } from "@/lib/tts/studio-audio";
import { readStudioState, writeStudioState } from "@/lib/tts/studio-sections";
import { uploadFile } from "@/lib/storage";
import { execute } from "@/lib/turso";
import { studioUnavailableResponse } from "@/lib/features/studio-gate";

export async function POST(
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
    const contentType = request.headers.get("content-type") || "";
    if (contentType.includes("application/json")) {
      const body = (await request.json()) as {
        enabled?: boolean;
        volumeDb?: number;
        duckRatio?: number;
      };
      const state = await writeStudioState(id, {
        musicEnabled: body.enabled,
        musicVolumeDb:
          typeof body.volumeDb === "number" && Number.isFinite(body.volumeDb)
            ? Math.max(-36, Math.min(0, body.volumeDb))
            : undefined,
        musicDuckRatio:
          typeof body.duckRatio === "number" && Number.isFinite(body.duckRatio)
            ? Math.max(2, Math.min(20, body.duckRatio))
            : undefined,
      });
      await execute(
        `UPDATE jobs SET audio_storage_path = NULL, download_ready_at = NULL, updated_at = unixepoch()
         WHERE id = ? AND deleted_at IS NULL`,
        [id]
      );
      return NextResponse.json({ ok: true, music: state });
    }

    const bytes = Buffer.from(await request.arrayBuffer());
    if (bytes.length === 0 || bytes.length > MUSIC_BED_MAX_BYTES) {
      return NextResponse.json(
        { error: "Music bed must be an audio file under 16 MB." },
        { status: 400 }
      );
    }
    if (!looksLikeAudio(bytes)) {
      return NextResponse.json({ error: "That file is not audio." }, { status: 400 });
    }
    const keyDir = `audiobooks/${id}`;
    await uploadFile(keyDir, "studio-bed.audio", bytes, contentType || "application/octet-stream");
    const state = await writeStudioState(id, {
      musicStorageKey: `${keyDir}/studio-bed.audio`,
      musicEnabled: true,
    });
    await execute(
      `UPDATE jobs SET audio_storage_path = NULL, download_ready_at = NULL, updated_at = unixepoch()
       WHERE id = ? AND deleted_at IS NULL`,
      [id]
    );
    return NextResponse.json({ ok: true, music: state });
  } catch (error) {
    return handleApiError(error);
  }
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const hidden = studioUnavailableResponse();
  if (hidden) return hidden;
  try {
    const { id } = await context.params;
    await requireOwnedJob(request, id);
    return NextResponse.json({ music: await readStudioState(id) });
  } catch (error) {
    return handleApiError(error);
  }
}
