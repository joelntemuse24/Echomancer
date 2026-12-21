import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/errors";
import { requireOwnedJob, requireSession } from "@/lib/auth/guard";
import { studioEntitled } from "@/lib/tts/studio-store";
import { buildStudioExportOnHost } from "@/lib/tts/studio-audio-dispatch";
import { studioUnavailableResponse } from "@/lib/features/studio-gate";

export const runtime = "nodejs";
export const maxDuration = 300;

function parseChapters(raw: string | null): number[] | null {
  if (!raw) return null;
  const indexes = raw
    .split(",")
    .map((part) => Number(part.trim()))
    .filter((n) => Number.isInteger(n) && n >= 0);
  return indexes.length ? indexes : null;
}

function parseFormat(raw: string | null): "mp3" | "wav" | "srt" {
  if (raw === "wav") return "wav";
  if (raw === "srt") return "srt";
  return "mp3";
}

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
    const format = parseFormat(request.nextUrl.searchParams.get("format"));
    const pack = request.nextUrl.searchParams.get("pack") === "zip" ? "zip" : "file";
    const wantSrt = request.nextUrl.searchParams.get("srt") === "1";
    const chapterFilter = parseChapters(request.nextUrl.searchParams.get("chapters"));
    try {
      const file = await buildStudioExportOnHost({
        jobId: id,
        format,
        pack,
        srt: wantSrt,
        chapters: chapterFilter,
      });
      return new NextResponse(new Uint8Array(file.bytes), {
        headers: {
          "Content-Type": file.contentType,
          "Content-Length": String(file.bytes.length),
          "Content-Disposition": `attachment; filename="${file.filename}"`,
          "Cache-Control": "private, no-store",
        },
      });
    } catch (error) {
      if (error instanceof Error && error.message === "No audio available") {
        return NextResponse.json({ error: "No audio available" }, { status: 404 });
      }
      throw error;
    }
  } catch (error) {
    return handleApiError(error);
  }
}
