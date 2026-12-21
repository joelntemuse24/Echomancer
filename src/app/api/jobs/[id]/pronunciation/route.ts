import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/errors";
import { requireOwnedJob, requireSession } from "@/lib/auth/guard";
import { studioEntitled } from "@/lib/tts/studio-store";
import {
  deletePronunciationEntry,
  listPronunciationEntries,
  upsertPronunciationEntry,
  validatePronunciationInput,
} from "@/lib/tts/pronunciation-dict";
import { requeueStudioSections } from "@/lib/tts/studio-requeue";
import { loadFrozenScript } from "@/lib/tts/frozen-script";
import { speakableTextForJob } from "@/lib/tts/studio-source";
import { suggestPronunciationTerms } from "@/lib/tts/studio-suggest";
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
    const entries = await listPronunciationEntries(session.userId, id);
    const outline = await speakableTextForJob(id).catch(() => null);
    return NextResponse.json({
      entries,
      entitled: await studioEntitled(session.userId),
      suggestions: outline
        ? suggestPronunciationTerms(
            outline.text,
            entries.map((entry) => entry.phrase)
          )
        : [],
    });
  } catch (error) {
    return handleApiError(error);
  }
}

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
    const body = (await request.json()) as { phrase?: unknown; spoken?: unknown };
    try {
      validatePronunciationInput(body.phrase, body.spoken);
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : "Invalid entry" },
        { status: 400 }
      );
    }
    const entry = await upsertPronunciationEntry({
      userId: session.userId,
      jobId: id,
      phrase: String(body.phrase),
      spoken: String(body.spoken),
    });
    const frozen = await loadFrozenScript(id).catch(() => null);
    const phrase = entry.phrase.toLowerCase();
    const indexes =
      frozen?.sections
        .filter((section) => section.text.toLowerCase().includes(phrase))
        .map((section) => section.index) ?? [];
    if (indexes.length > 0) {
      await requeueStudioSections({ jobId: id, indexes });
    }
    return NextResponse.json({ entry, rerenderCount: indexes.length });
  } catch (error) {
    return handleApiError(error);
  }
}

export async function DELETE(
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
    const entryId = request.nextUrl.searchParams.get("id");
    if (!entryId) return NextResponse.json({ error: "id is required" }, { status: 400 });
    const existing = (await listPronunciationEntries(session.userId, id)).find(
      (entry) => entry.id === entryId
    );
    const removed = await deletePronunciationEntry(session.userId, entryId);
    if (!removed) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (existing) {
      const frozen = await loadFrozenScript(id).catch(() => null);
      const phrase = existing.phrase.toLowerCase();
      const indexes =
        frozen?.sections
          .filter((section) => section.text.toLowerCase().includes(phrase))
          .map((section) => section.index) ?? [];
      if (indexes.length > 0) await requeueStudioSections({ jobId: id, indexes });
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    return handleApiError(error);
  }
}
