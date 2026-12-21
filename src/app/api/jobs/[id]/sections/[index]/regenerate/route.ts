import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/errors";
import { requireOwnedJob, requireSession } from "@/lib/auth/guard";
import { studioEntitled } from "@/lib/tts/studio-store";
import {
  clampStudioSpeed,
  clampVolumeDb,
  upsertJobSection,
} from "@/lib/tts/studio-sections";
import { requeueStudioSections, studioJobBusyError } from "@/lib/tts/studio-requeue";
import { remasterStudioSectionsOnHost } from "@/lib/tts/studio-audio-dispatch";
import { studioUnavailableResponse } from "@/lib/features/studio-gate";

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string; index: string }> }
) {
  const hidden = studioUnavailableResponse();
  if (hidden) return hidden;
  try {
    const session = await requireSession(request);
    const { id, index: rawIndex } = await context.params;
    const { job } = await requireOwnedJob(request, id);
    if (!(await studioEntitled(session.userId))) {
      return NextResponse.json(
        { error: "Studio is part of Premium.", code: "STUDIO_NOT_IN_PLAN" },
        { status: 402 }
      );
    }
    const index = Number(rawIndex);
    if (!Number.isInteger(index) || index < 0) {
      return NextResponse.json({ error: "Invalid section" }, { status: 400 });
    }
    const body = (await request.json().catch(() => ({}))) as {
      text?: string;
      voiceId?: string;
      speed?: number;
      volumeDb?: number;
    };
    if (job.status === "processing") throw studioJobBusyError();
    const patch: Parameters<typeof upsertJobSection>[2] = {};
    if (typeof body.text === "string" && body.text.trim()) patch.textOverride = body.text.trim();
    if (typeof body.voiceId === "string" && body.voiceId.trim()) patch.voiceId = body.voiceId.trim();
    if (body.speed !== undefined) patch.speed = clampStudioSpeed(body.speed);
    if (body.volumeDb !== undefined) patch.volumeDb = clampVolumeDb(body.volumeDb);
    if (Object.keys(patch).length > 0) await upsertJobSection(id, index, patch);

    const needsSynth =
      patch.textOverride != null || patch.voiceId != null || patch.speed !== undefined;
    if (!needsSynth && patch.volumeDb !== undefined) {
      await remasterStudioSectionsOnHost(id, [index]);
      return NextResponse.json({ ok: true, remastered: true, index });
    }
    const result = await requeueStudioSections({ jobId: id, indexes: [index] });
    return NextResponse.json({ ok: true, requeued: result.requeued, index });
  } catch (error) {
    return handleApiError(error);
  }
}
