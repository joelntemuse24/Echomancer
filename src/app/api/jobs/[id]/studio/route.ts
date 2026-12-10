/**
 * Set which voices narrate which chapters or speakers.
 *
 * Premium only. A Standard or Go account is refused here, so the picker can
 * offer the feature and the server still decides.
 */

import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/errors";
import { requireOwnedJob, requireSession } from "@/lib/auth/guard";
import {
  readStudioAssignment,
  studioEntitled,
  writeStudioAssignment,
} from "@/lib/tts/studio-store";
import { speakableTextForJob } from "@/lib/tts/studio-source";
import { studioChapters, speakersInText } from "@/lib/tts/studio";

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const session = await requireSession(request);
    const { id } = await context.params;
    await requireOwnedJob(request, id);
    const entitled = await studioEntitled(session.userId);
    const assignment = await readStudioAssignment(id);
    // The outline is what the assignment UI is built from.
    const outline = await speakableTextForJob(id);
    return NextResponse.json({
      entitled,
      assignment,
      chapters: outline ? studioChapters({ sections: outline.sections }) : [],
      speakers: outline ? speakersInText(outline.text) : [],
    });
  } catch (error) {
    return handleApiError(error);
  }
}

export async function PUT(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const session = await requireSession(request);
    const { id } = await context.params;
    await requireOwnedJob(request, id);
    if (!(await studioEntitled(session.userId))) {
      return NextResponse.json(
        {
          error: "Studio is part of Premium.",
          code: "STUDIO_NOT_IN_PLAN",
        },
        { status: 402 }
      );
    }
    const body = (await request.json()) as {
      byChapter?: Record<string, unknown>;
      bySpeaker?: Record<string, unknown>;
    };
    await writeStudioAssignment(id, {
      byChapter: toChapterMap(body.byChapter),
      bySpeaker: toSpeakerMap(body.bySpeaker),
    });
    return NextResponse.json({ ok: true, assignment: await readStudioAssignment(id) });
  } catch (error) {
    return handleApiError(error);
  }
}

function toChapterMap(input: Record<string, unknown> | undefined): Record<number, string> {
  const out: Record<number, string> = {};
  for (const [key, value] of Object.entries(input ?? {})) {
    const index = Number(key);
    if (!Number.isInteger(index) || index < 0) continue;
    if (typeof value !== "string" || !value.trim()) continue;
    out[index] = value.trim();
  }
  return out;
}

function toSpeakerMap(input: Record<string, unknown> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(input ?? {})) {
    if (!key.trim()) continue;
    if (typeof value !== "string" || !value.trim()) continue;
    out[key.trim()] = value.trim();
  }
  return out;
}
