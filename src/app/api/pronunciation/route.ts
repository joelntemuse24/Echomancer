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
import { requeueUserPhrase } from "@/lib/tts/studio-requeue";
import { studioUnavailableResponse } from "@/lib/features/studio-gate";

export async function GET(request: NextRequest) {
  const hidden = studioUnavailableResponse();
  if (hidden) return hidden;
  try {
    const session = await requireSession(request);
    const jobId = request.nextUrl.searchParams.get("jobId");
    if (jobId) await requireOwnedJob(request, jobId);
    const entries = await listPronunciationEntries(session.userId, jobId);
    return NextResponse.json({ entries, entitled: await studioEntitled(session.userId) });
  } catch (error) {
    return handleApiError(error);
  }
}

export async function POST(request: NextRequest) {
  const hidden = studioUnavailableResponse();
  if (hidden) return hidden;
  try {
    const session = await requireSession(request);
    if (!(await studioEntitled(session.userId))) {
      return NextResponse.json(
        { error: "Studio is part of Premium.", code: "STUDIO_NOT_IN_PLAN" },
        { status: 402 }
      );
    }
    const body = (await request.json()) as {
      phrase?: unknown;
      spoken?: unknown;
      jobId?: unknown;
    };
    try {
      validatePronunciationInput(body.phrase, body.spoken);
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : "Invalid entry" },
        { status: 400 }
      );
    }
    const jobId = typeof body.jobId === "string" && body.jobId.trim() ? body.jobId.trim() : null;
    if (jobId) await requireOwnedJob(request, jobId);
    const entry = await upsertPronunciationEntry({
      userId: session.userId,
      jobId,
      phrase: String(body.phrase),
      spoken: String(body.spoken),
    });
    const rerenderCount = jobId ? 0 : await requeueUserPhrase(session.userId, entry.phrase);
    return NextResponse.json({ entry, rerenderCount });
  } catch (error) {
    return handleApiError(error);
  }
}

export async function DELETE(request: NextRequest) {
  const hidden = studioUnavailableResponse();
  if (hidden) return hidden;
  try {
    const session = await requireSession(request);
    if (!(await studioEntitled(session.userId))) {
      return NextResponse.json(
        { error: "Studio is part of Premium.", code: "STUDIO_NOT_IN_PLAN" },
        { status: 402 }
      );
    }
    const id = request.nextUrl.searchParams.get("id");
    if (!id) return NextResponse.json({ error: "id is required" }, { status: 400 });
    const existing = (await listPronunciationEntries(session.userId)).find((entry) => entry.id === id);
    const removed = await deletePronunciationEntry(session.userId, id);
    if (!removed) return NextResponse.json({ error: "Not found" }, { status: 404 });
    const rerenderCount =
      existing && !existing.jobId ? await requeueUserPhrase(session.userId, existing.phrase) : 0;
    return NextResponse.json({ ok: true, rerenderCount });
  } catch (error) {
    return handleApiError(error);
  }
}
