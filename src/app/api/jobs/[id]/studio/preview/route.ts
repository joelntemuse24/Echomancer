/**
 * Short Studio audition. Premium only. Does not save or re-render the book.
 */

import { NextRequest, NextResponse } from "next/server";
import { AppError, handleApiError } from "@/lib/errors";
import { requireOwnedJob, requireSession } from "@/lib/auth/guard";
import { studioEntitled } from "@/lib/tts/studio-store";
import {
  clientIp,
  createRateLimiter,
  rateLimitIdentity,
} from "@/lib/rate-limit";
import { speakableTextForJob } from "@/lib/tts/studio-source";
import { jobSectionMap } from "@/lib/tts/studio-sections";
import { activePronunciationEntries } from "@/lib/tts/pronunciation-dict";
import {
  clipPreviewText,
  previewTextFromSection,
  STUDIO_PREVIEW_MAX_CHARS,
  synthesizeStudioPreview,
} from "@/lib/tts/studio-preview";
import { applyPronunciationDictionary } from "@/lib/tts/pronunciation-dict";
import { studioUnavailableResponse } from "@/lib/features/studio-gate";

export const runtime = "nodejs";
export const maxDuration = 30;

const previewRateLimit = createRateLimiter("studio-preview", 20, 60_000, {
  onError: "closed",
});

function premiumRefusal() {
  return NextResponse.json(
    { error: "Studio is part of Premium.", code: "STUDIO_NOT_IN_PLAN" },
    { status: 402 }
  );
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
    const { job } = await requireOwnedJob(request, id);
    if (!(await studioEntitled(session.userId))) return premiumRefusal();
    if (
      !(await previewRateLimit(
        await rateLimitIdentity({ userId: session.userId, ip: clientIp(request) })
      ))
    ) {
      return NextResponse.json({ error: "Wait a minute." }, { status: 429 });
    }

    const body = (await request.json().catch(() => ({}))) as {
      sectionIndex?: unknown;
      voiceId?: unknown;
      text?: unknown;
      spoken?: unknown;
      speed?: unknown;
      volumeDb?: unknown;
      pronunciation?: unknown;
    };

    const outline = await speakableTextForJob(id);
    const overrides = await jobSectionMap(id);
    let source = "";
    if (typeof body.text === "string" && body.text.trim()) {
      source = body.text.trim();
    } else if (typeof body.sectionIndex === "number" && Number.isInteger(body.sectionIndex)) {
      const section = outline?.sections.find((row) => row.index === body.sectionIndex);
      if (!section) {
        return NextResponse.json({ error: "Invalid section" }, { status: 400 });
      }
      source = overrides.get(section.index)?.textOverride ?? section.text;
    } else if (typeof body.spoken === "string" && body.spoken.trim()) {
      source = body.spoken.trim();
    } else {
      return NextResponse.json(
        { error: "Choose a section or a short phrase." },
        { status: 400 }
      );
    }

    if (source.length > 8_000) {
      return NextResponse.json({ error: "Preview text is too long." }, { status: 400 });
    }

    const snippet =
      typeof body.spoken === "string" && body.spoken.trim()
        ? clipPreviewText(body.spoken)
        : previewTextFromSection(source);
    if (!snippet || snippet.length > STUDIO_PREVIEW_MAX_CHARS) {
      return NextResponse.json({ error: "Preview is limited to a short phrase." }, { status: 400 });
    }

    const voiceId =
      (typeof body.voiceId === "string" && body.voiceId.trim()) ||
      (typeof job.catalog_voice_id === "string" ? job.catalog_voice_id : "") ||
      "";
    if (!voiceId) {
      return NextResponse.json({ error: "Choose a voice." }, { status: 400 });
    }

    const entries = await activePronunciationEntries(session.userId, id);
    const draft =
      body.pronunciation &&
      typeof body.pronunciation === "object" &&
      typeof (body.pronunciation as { phrase?: unknown }).phrase === "string" &&
      typeof (body.pronunciation as { spoken?: unknown }).spoken === "string"
        ? [
            {
              phrase: String((body.pronunciation as { phrase: string }).phrase),
              spoken: String((body.pronunciation as { spoken: string }).spoken),
            },
          ]
        : [];
    const speed =
      typeof body.speed === "number" && Number.isFinite(body.speed) ? body.speed : null;

    const spoken = applyPronunciationDictionary(snippet, [...draft, ...entries]);
    const result = await synthesizeStudioPreview({
      userId: session.userId,
      voiceId,
      text: spoken,
      pronunciationEntries: [],
      speed,
    });

    return new NextResponse(new Uint8Array(result.audio), {
      headers: {
        "Content-Type": result.contentType,
        "Cache-Control": "private, no-store",
        "X-Studio-Preview-Chars": String(snippet.length),
      },
    });
  } catch (error) {
    if (!(error instanceof AppError)) {
      console.error(
        "[studio/preview]",
        error instanceof Error ? error.message : error
      );
      return handleApiError(
        new AppError("STUDIO_PREVIEW_FAILED", "Could not preview that clip.", 502)
      );
    }
    return handleApiError(error);
  }
}
