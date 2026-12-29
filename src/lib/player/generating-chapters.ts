/**
 * Titled chapters while a whole book is still generating.
 *
 * The early `playback-chapters.json` is a tree with `charStart` offsets but no
 * times. Times here use the book clock the generating player already plays on:
 * the contiguous ready section prefix, summed from each section's measured
 * duration. A chapter is seekable once its own section is in that prefix.
 * Chapters past the prefix stay listed with their titles, marked `generating`,
 * and carry no time: the loaded audio is only the prefix, so a fraction would
 * collapse them into the opening.
 */
import { downloadFile } from "@/lib/storage";
import { cachedChapterInput } from "@/lib/player/chapter-serve-cache";
import { sanitizePlaybackChapters, type PlayerChapter } from "@/lib/player/chapter-nav";
import {
  roundFraction,
  roundSeconds,
  secondsAtChar,
  type PlaybackChapter,
} from "@/lib/player/playback-chapters";
import { contiguousSpans } from "@/lib/player/playback-position";
import {
  frozenSectionsPath,
  frozenSpeakablePath,
  parseFrozenSectionsJson,
  playbackChaptersPath,
} from "@/lib/tts/frozen-script";
import { relocateSections } from "@/lib/tts/section-clock";
import { parseSegmentMap } from "@/lib/tts/section-index";
import type { FrozenSection } from "@/lib/tts/types";

type OutlineSection = Pick<
  FrozenSection,
  "index" | "charStart" | "charEnd" | "text"
>;

function earlyChaptersPath(jobId: string): string {
  return playbackChaptersPath(jobId);
}

function readTreeValue(chapters: unknown): PlaybackChapter[] {
  if (!Array.isArray(chapters)) return [];
  const out: PlaybackChapter[] = [];
  for (const row of chapters) {
    if (!row || typeof row !== "object") continue;
    const chapter = row as Record<string, unknown>;
    const title = typeof chapter.title === "string" ? chapter.title.trim() : "";
    if (!title) continue;
    const children = readTreeValue(chapter.children);
    out.push({
      index: typeof chapter.index === "number" ? chapter.index : out.length,
      title,
      startFraction:
        typeof chapter.startFraction === "number" && Number.isFinite(chapter.startFraction)
          ? chapter.startFraction
          : 0,
      ...(typeof chapter.startSeconds === "number" ? { startSeconds: chapter.startSeconds } : {}),
      ...(typeof chapter.endSeconds === "number" ? { endSeconds: chapter.endSeconds } : {}),
      ...(typeof chapter.charStart === "number" ? { charStart: chapter.charStart } : {}),
      ...(typeof chapter.level === "number" ? { level: chapter.level } : {}),
      ...(typeof chapter.subtitle === "string" && chapter.subtitle.trim()
        ? { subtitle: chapter.subtitle.trim() }
        : {}),
      ...(children.length > 0 ? { children } : {}),
    });
  }
  return out;
}

async function readEarlyTree(jobId: string): Promise<{ chapters: PlaybackChapter[] } | null> {
  try {
    const parsed = JSON.parse(
      (await downloadFile(earlyChaptersPath(jobId))).toString("utf8")
    ) as { chapters?: unknown };
    return { chapters: readTreeValue(parsed.chapters) };
  } catch {
    return null;
  }
}

async function readFrozenSections(jobId: string): Promise<FrozenSection[] | null> {
  try {
    const raw = (await downloadFile(frozenSectionsPath(jobId))).toString("utf8");
    return parseFrozenSectionsJson(raw);
  } catch {
    return null;
  }
}

async function readSpeakable(jobId: string): Promise<{ text: string } | null> {
  try {
    const text = (await downloadFile(frozenSpeakablePath(jobId))).toString("utf8");
    return text.trim() ? { text } : null;
  } catch {
    return null;
  }
}

interface TimedNode {
  chapter: PlaybackChapter;
  start: number | null;
  end: number | null;
  generating: boolean;
  children: TimedNode[];
}

function timeTree(
  chapters: PlaybackChapter[],
  sections: OutlineSection[],
  sectionStarts: number[],
  prefixSeconds: number
): TimedNode[] {
  return chapters.map((chapter) => {
    const start =
      typeof chapter.charStart === "number" && prefixSeconds > 0
        ? secondsAtChar(chapter.charStart, sections, sectionStarts, prefixSeconds)
        : null;
    const rounded = start == null ? null : roundSeconds(start);
    const children = chapter.children?.length
      ? timeTree(chapter.children, sections, sectionStarts, prefixSeconds)
      : [];
    return {
      chapter,
      start: rounded,
      end: null,
      generating: rounded == null,
      children,
    };
  });
}

/** Rendered siblings end at the next rendered sibling, or at their parent end. */
function fillEnds(nodes: TimedNode[], parentEnd: number): void {
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]!;
    if (node.start == null) continue;
    let next: number | null = null;
    for (let j = i + 1; j < nodes.length; j += 1) {
      const candidate = nodes[j]!.start;
      if (candidate != null) {
        next = candidate;
        break;
      }
    }
    const end = next ?? parentEnd;
    node.end = Math.max(node.start, end);
    fillEnds(node.children, node.end);
  }
}

function toPlayerChapters(nodes: TimedNode[], totalSeconds: number): PlayerChapter[] {
  return nodes.map((node) => {
    const chapter = node.chapter;
    const children = node.children.length > 0 ? toPlayerChapters(node.children, totalSeconds) : undefined;
    const base = {
      ...(typeof chapter.index === "number" ? { index: chapter.index } : {}),
      title: chapter.title,
      ...(chapter.subtitle ? { subtitle: chapter.subtitle } : {}),
      ...(typeof chapter.level === "number" ? { level: chapter.level } : {}),
      ...(children ? { children } : {}),
    };
    if (node.generating || node.start == null) {
      return { ...base, startFraction: 0, generating: true };
    }
    const startSeconds = node.start;
    return {
      ...base,
      startFraction: totalSeconds > 0 ? roundFraction(startSeconds / totalSeconds) : 0,
      startSeconds,
      ...(node.end != null ? { endSeconds: roundSeconds(node.end) } : {}),
    };
  });
}

/**
 * Titled chapters for a whole book that is still generating. Empty until the
 * early chapter tree and its sections exist. Stream books keep their own path.
 */
export async function chaptersForGeneratingJob(
  job: Record<string, unknown>
): Promise<PlayerChapter[]> {
  if (job.job_kind === "stream") return [];
  // The early tree is written only after the first claim (and normally after
  // the first section is published). A queued job polls every 350 ms and
  // reads nothing from storage before that.
  const started =
    (typeof job.first_claim_at === "number" && job.first_claim_at > 0) ||
    parseSegmentMap(typeof job.segments_json === "string" ? job.segments_json : null)
      .some((segment) => segment.status === "ready" && Boolean(segment.path));
  if (!started) return [];
  const id = String(job.id);

  const tree = await cachedChapterInput(id, "early-chapters", () => readEarlyTree(id));
  if (!tree || tree.chapters.length === 0) return [];

  const sections = await cachedChapterInput(id, "sections", () => readFrozenSections(id));
  if (!sections?.length) return [];

  const speakable = await cachedChapterInput(id, "speakable", () => readSpeakable(id));
  const outline: OutlineSection[] = sections.map((section) => ({
    index: section.index,
    charStart: section.charStart,
    charEnd: section.charEnd,
    text: section.text,
  }));
  const placed = speakable ? relocateSections(outline, speakable.text) : outline;

  const segments = parseSegmentMap(
    typeof job.segments_json === "string" ? job.segments_json : null
  );
  const spans = contiguousSpans(segments);
  const sectionStarts: number[] = [];
  let prefixSeconds = 0;
  for (const span of spans) {
    sectionStarts[span.index] = span.startSeconds;
    prefixSeconds = Math.max(prefixSeconds, span.startSeconds + span.durationSeconds);
  }

  const timed = timeTree(tree.chapters, placed, sectionStarts, prefixSeconds);
  fillEnds(timed, prefixSeconds);
  return sanitizePlaybackChapters(toPlayerChapters(timed, prefixSeconds));
}
