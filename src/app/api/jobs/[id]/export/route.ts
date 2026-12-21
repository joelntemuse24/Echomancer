import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/errors";
import { requireOwnedJob, requireSession } from "@/lib/auth/guard";
import { studioEntitled } from "@/lib/tts/studio-store";
import { downloadFile } from "@/lib/storage";
import { loadFrozenScript, sectionStartsPath } from "@/lib/tts/frozen-script";
import { parseSegmentMap } from "@/lib/tts/section-index";
import { concatReadySegments } from "@/lib/tts/concat-audio";
import {
  buildSrt,
  maybeWav,
  safeExportStem,
  srtCuesFromSections,
  zipNamedFiles,
} from "@/lib/tts/studio-export";
import { mixMusicBed } from "@/lib/tts/studio-audio";
import { readStudioState } from "@/lib/tts/studio-sections";
import { titleForDownload } from "@/lib/book-title";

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

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const session = await requireSession(request);
    const { id } = await context.params;
    const { job } = await requireOwnedJob(request, id);
    if (!(await studioEntitled(session.userId))) {
      return NextResponse.json(
        { error: "Studio is part of Premium.", code: "STUDIO_NOT_IN_PLAN" },
        { status: 402 }
      );
    }
    const format = request.nextUrl.searchParams.get("format") === "wav" ? "wav" : "mp3";
    const pack = request.nextUrl.searchParams.get("pack") === "zip" ? "zip" : "file";
    const wantSrt = request.nextUrl.searchParams.get("srt") === "1";
    const chapterFilter = parseChapters(request.nextUrl.searchParams.get("chapters"));
    const title = safeExportStem(titleForDownload(String(job.book_title || "")));
    const frozen = await loadFrozenScript(id);
    const segments = parseSegmentMap(
      typeof job.segments_json === "string" ? job.segments_json : null
    );

    if (wantSrt && pack === "file" && format === "mp3" && !chapterFilter) {
      const starts = await readStarts(id);
      const durations = new Map<number, number>();
      for (const segment of segments) {
        if (segment.durationSeconds) durations.set(segment.index, segment.durationSeconds);
      }
      const srt = buildSrt(
        srtCuesFromSections({
          sections: frozen?.sections ?? [],
          starts,
          durations,
          totalSeconds: typeof job.duration_seconds === "number" ? job.duration_seconds : null,
        })
      );
      return new NextResponse(srt, {
        headers: attachment(`${title}.srt`, Buffer.byteLength(srt), "application/x-subrip"),
      });
    }

    const files: Array<{ name: string; bytes: Buffer }> = [];
    if (pack === "zip") {
      const chapters = new Map<number, typeof segments>();
      for (const section of frozen?.sections ?? []) {
        if (chapterFilter && !chapterFilter.includes(section.chapterIndex)) continue;
        const segment = segments.find((row) => row.index === section.index && row.status === "ready");
        if (!segment) continue;
        const list = chapters.get(section.chapterIndex) ?? [];
        list.push(segment);
        chapters.set(section.chapterIndex, list);
      }
      for (const [chapterIndex, chapterSegments] of [...chapters.entries()].sort((a, b) => a[0] - b[0])) {
        const built = await concatReadySegments(chapterSegments, `[Export ${id}]`, {
          allowHoles: true,
        });
        if (!built) continue;
        const encoded = await maybeWav(built.buffer, format);
        const chapterTitle =
          frozen?.sections.find((section) => section.chapterIndex === chapterIndex)?.chapterTitle ||
          `Chapter ${chapterIndex + 1}`;
        files.push({
          name: `${String(chapterIndex + 1).padStart(2, "0")}_${safeExportStem(chapterTitle)}.${encoded.extension}`,
          bytes: encoded.bytes,
        });
      }
    } else {
      let bytes: Buffer | null = null;
      if (typeof job.audio_storage_path === "string" && job.audio_storage_path) {
        bytes = await downloadFile(job.audio_storage_path).catch(() => null);
      }
      if (!bytes) {
        const built = await concatReadySegments(segments, `[Export ${id}]`, {
          total: typeof job.total_sections === "number" ? job.total_sections : segments.length,
          requireAllIndexes: job.status === "ready",
        });
        bytes = built?.buffer ?? null;
      }
      if (!bytes) {
        return NextResponse.json({ error: "No audio available" }, { status: 404 });
      }
      bytes = await maybeMixBed(id, bytes);
      const encoded = await maybeWav(bytes, format);
      if (!wantSrt) {
        return new NextResponse(new Uint8Array(encoded.bytes), {
          headers: attachment(
            `${title}.${encoded.extension}`,
            encoded.bytes.length,
            encoded.contentType
          ),
        });
      }
      files.push({ name: `${title}.${encoded.extension}`, bytes: encoded.bytes });
    }

    if (wantSrt) {
      const starts = await readStarts(id);
      const durations = new Map<number, number>();
      for (const segment of segments) {
        if (segment.durationSeconds) durations.set(segment.index, segment.durationSeconds);
      }
      const sections = (frozen?.sections ?? []).filter(
        (section) => !chapterFilter || chapterFilter.includes(section.chapterIndex)
      );
      files.push({
        name: `${title}.srt`,
        bytes: Buffer.from(
          buildSrt(
            srtCuesFromSections({
              sections,
              starts,
              durations,
              totalSeconds: typeof job.duration_seconds === "number" ? job.duration_seconds : null,
            })
          ),
          "utf8"
        ),
      });
    }

    if (files.length === 0) {
      return NextResponse.json({ error: "No audio available" }, { status: 404 });
    }
    if (files.length === 1 && pack !== "zip") {
      const file = files[0]!;
      return new NextResponse(new Uint8Array(file.bytes), {
        headers: attachment(file.name, file.bytes.length, "application/octet-stream"),
      });
    }
    const zip = await zipNamedFiles(files);
    return new NextResponse(new Uint8Array(zip), {
      headers: attachment(`${title}.zip`, zip.length, "application/zip"),
    });
  } catch (error) {
    return handleApiError(error);
  }
}

async function readStarts(jobId: string): Promise<number[]> {
  try {
    const raw = await downloadFile(sectionStartsPath(jobId));
    const parsed = JSON.parse(raw.toString("utf8")) as { sectionStarts?: unknown };
    return Array.isArray(parsed.sectionStarts)
      ? parsed.sectionStarts.filter((n): n is number => typeof n === "number")
      : [];
  } catch {
    return [];
  }
}

async function maybeMixBed(jobId: string, narration: Buffer): Promise<Buffer> {
  const state = await readStudioState(jobId);
  if (!state.musicEnabled || !state.musicStorageKey) return narration;
  const bed = await downloadFile(state.musicStorageKey).catch(() => null);
  if (!bed) return narration;
  return mixMusicBed({
    narration,
    bed,
    volumeDb: state.musicVolumeDb,
    duckRatio: state.musicDuckRatio,
  });
}

function attachment(filename: string, length: number, type: string): Record<string, string> {
  return {
    "Content-Type": type,
    "Content-Length": String(length),
    "Content-Disposition": `attachment; filename="${filename}"`,
    "Cache-Control": "private, no-store",
  };
}
