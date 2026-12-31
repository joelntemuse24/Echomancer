import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { hlsEventPlaylist, readHlsPlaylist } from "@/lib/player/live-playlist";
import { playbackChaptersWithTimes } from "@/lib/player/playback-chapters";
import {
  appendMasteredSection,
  appendMasteredSections,
  indexMp3Packets,
  joinMasteredMp3s,
  mp3IndexedDuration,
  publishedPrefix,
  type LiveJoinCursor,
} from "@/lib/tts/section-master";
import {
  awaitLiveJoin,
  cursorAfterFold,
  extendLiveJoin,
  finalizeLiveJoin,
  foldSectionStarts,
  isLiveJoinTimedOut,
  LIVE_JOIN_TIMED_OUT,
  liveJoinIncludesSection,
  repairPublishedPlaylist,
  resumeLiveJoin,
  supersedeLiveJoin,
  LIVE_SECTION_IO_CONCURRENCY,
  resetLiveJoinCachesForTests,
  syncLiveSectionPlaylist,
  withDeadline,
} from "@/lib/tts/live-join";
import * as id3 from "@/lib/tts/id3-chapters";
import { jobScratchDir, removeJobScratch } from "@/lib/tts/job-scratch";
import { OMNIVOICE_OPENING_SOLO_SECTIONS } from "@/lib/tts/providers/omnivoice-config";
import { downloadFile, fileExists, uploadFile } from "@/lib/storage";
import * as storage from "@/lib/storage";
import { spawnFfmpeg } from "@/lib/tts/stream-finalize";
import type { JobSegment } from "@/lib/tts/types";

async function sine(file: string, frequency: number): Promise<void> {
  await spawnFfmpeg(
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=${frequency}:duration=5`,
      "-ac",
      "1",
      "-ar",
      "44100",
      "-c:a",
      "libmp3lame",
      "-b:a",
      "128k",
      "-write_xing",
      "0",
      "-id3v2_version",
      "0",
      "-write_id3v1",
      "0",
      file,
    ],
    20_000
  );
}

/** Chapter rows the finalize step writes from the join's own timestamps. */
export function finalizeTiming(input: {
  sectionStarts: number[];
  totalSeconds: number;
  titles: string[];
}): {
  sectionStarts: number[];
  totalSeconds: number;
  durationSeconds: number;
  chapters: Array<{ title: string; startSeconds: number }>;
} {
  const chapters = playbackChaptersWithTimes(
    input.titles.map((title, sectionIndex) => ({ title, sectionIndex })),
    input.sectionStarts,
    input.totalSeconds
  );
  return {
    sectionStarts: input.sectionStarts,
    totalSeconds: input.totalSeconds,
    durationSeconds: Math.round(input.totalSeconds),
    chapters: chapters.map((chapter) => ({
      title: chapter.title,
      startSeconds: chapter.startSeconds ?? 0,
    })),
  };
}

describe("incremental mastered join", () => {
  it("finishes the copy-join when one mixcut decode is invalid", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "live-join-mixcut-"));
    try {
      const files = [220, 330].map((frequency, index) => path.join(root, `s${index}.mp3`));
      await sine(files[0]!, 220);
      await sine(files[1]!, 330);
      await mkdir(path.join(root, "work"), { recursive: true });
      let rejected = false;
      const run: typeof spawnFfmpeg = async (args, timeoutMs) => {
        if (!rejected && args.some((arg) => arg.includes("mixcut_"))) {
          rejected = true;
          throw new Error(
            "ffmpeg exit 183: mixcut_0_180.mp3: Invalid data found when processing input"
          );
        }
        await spawnFfmpeg(args, timeoutMs);
      };
      const joined = await joinMasteredMp3s({
        files,
        joins: ["paragraph", "paragraph"],
        crossfadeMs: 120,
        outPath: path.join(root, "out.mp3"),
        workDir: path.join(root, "work"),
        run,
        timeoutMs: 60_000,
      });
      expect(rejected).toBe(true);
      expect(joined.totalSeconds).toBeGreaterThan(8);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("matches a final join's bytes, duration, and chapter times", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "live-join-"));
    try {
      const files = [0, 1, 2].map((index) => path.join(root, `s${index}.mp3`));
      await sine(files[0]!, 220);
      await sine(files[1]!, 330);
      await sine(files[2]!, 440);
      const joins = ["paragraph", "chapter", "paragraph"] as const;
      let audio: Buffer | null = null;
      let cursor: LiveJoinCursor | null = null;
      let published: Buffer | null = null;
      for (let index = 0; index < files.length; index++) {
        const work = path.join(root, `step${index}`);
        await mkdir(work, { recursive: true });
        const step = await appendMasteredSection({
          joined: audio,
          cursor,
          previousFile: index === 0 ? null : files[index - 1]!,
          nextFile: files[index]!,
          previousJoin: joins[Math.max(0, index - 1)]!,
          nextJoin: joins[index]!,
          crossfadeMs: 120,
          workDir: work,
          run: spawnFfmpeg,
          timeoutMs: 60_000,
        });
        expect("rebuild" in step).toBe(false);
        if ("rebuild" in step) return;
        if (published && published.length > 0) {
          expect(step.audio.subarray(0, published.length).equals(published)).toBe(true);
        }
        audio = step.audio;
        cursor = step.cursor;
        published = await publishedPrefix(step.audio);
      }
      const finalDir = path.join(root, "final");
      await mkdir(finalDir, { recursive: true });
      const outPath = path.join(finalDir, "full.mp3");
      const joined = await joinMasteredMp3s({
        files,
        joins: [...joins],
        crossfadeMs: 120,
        outPath,
        workDir: finalDir,
        run: spawnFfmpeg,
        timeoutMs: 90_000,
      });
      const finalBytes = await readFile(outPath);
      expect(audio!.equals(finalBytes)).toBe(true);
      if (published && published.length > 0) {
        expect(finalBytes.subarray(0, published.length).equals(published)).toBe(true);
      }
      expect(cursor!.totalSeconds).toBeCloseTo(joined.totalSeconds, 2);
      expect(cursor!.sectionStarts).toEqual(joined.sectionStarts);
      const timing = finalizeTiming({
        sectionStarts: cursor!.sectionStarts,
        totalSeconds: cursor!.totalSeconds,
        titles: ["One", "Two"],
      });
      expect(timing.durationSeconds).toBe(Math.round(joined.totalSeconds));
      expect(timing.chapters[0]).toMatchObject({ title: "One", startSeconds: 0 });
      expect(timing.chapters[1]!.startSeconds).toBeCloseTo(joined.sectionStarts[1]!, 2);
      expect(timing.sectionStarts).toEqual(joined.sectionStarts);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 180_000);

  it("keeps the published prefix when a short section is folded forward", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "live-join-short-"));
    try {
      const longA = path.join(root, "a.mp3");
      const short = path.join(root, "b.mp3");
      const longB = path.join(root, "c.mp3");
      await sine(longA, 220);
      await spawnFfmpeg(
        [
          "-y",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=330:duration=1",
          "-ac",
          "1",
          "-ar",
          "44100",
          "-c:a",
          "libmp3lame",
          "-b:a",
          "128k",
          "-write_xing",
          "0",
          short,
        ],
        20_000
      );
      await sine(longB, 440);
      const firstDir = path.join(root, "first");
      await mkdir(firstDir, { recursive: true });
      const first = await appendMasteredSection({
        joined: null,
        cursor: null,
        previousFile: null,
        nextFile: longA,
        previousJoin: "paragraph",
        nextJoin: "paragraph",
        crossfadeMs: 120,
        workDir: firstDir,
        run: spawnFfmpeg,
        timeoutMs: 60_000,
      });
      if ("rebuild" in first) throw new Error("opening section rebuilt");
      const published = await publishedPrefix(first.audio);
      expect(published.length).toBeGreaterThan(0);
      const folded = path.join(root, "folded.mp3");
      const list = path.join(root, "list.txt");
      const { writeFile } = await import("node:fs/promises");
      await writeFile(list, `file '${short}'\nfile '${longB}'\n`);
      await spawnFfmpeg(
        ["-y", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", "-write_xing", "0", folded],
        20_000
      );
      const secondDir = path.join(root, "second");
      await mkdir(secondDir, { recursive: true });
      const second = await appendMasteredSection({
        joined: first.audio,
        cursor: first.cursor,
        previousFile: longA,
        nextFile: folded,
        previousJoin: "paragraph",
        nextJoin: "paragraph",
        crossfadeMs: 120,
        workDir: secondDir,
        run: spawnFfmpeg,
        timeoutMs: 60_000,
      });
      expect("rebuild" in second).toBe(false);
      if ("rebuild" in second) return;
      expect(second.audio.subarray(0, published.length).equals(published)).toBe(true);
      const shortDur = mp3IndexedDuration(await indexMp3Packets(await readFile(short)));
      const longDur = mp3IndexedDuration(await indexMp3Packets(await readFile(longB)));
      const expanded = cursorAfterFold(second.cursor.sectionStarts, [shortDur, longDur]);
      expect(expanded).toHaveLength(3);
      expect(expanded[0]).toBe(0);
      expect(expanded[2]! - expanded[1]!).toBeCloseTo(shortDur, 1);
      expect(new Set(expanded.map((start) => start.toFixed(3))).size).toBe(3);
      expect(foldSectionStarts(expanded[1]!, [shortDur, longDur])[1]).toBeCloseTo(expanded[2]!, 2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 180_000);

  it("copy-joins a batch in order and matches the final join", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "live-join-batch-"));
    try {
      const files = [220, 330, 440, 550].map((frequency, index) => path.join(root, `s${index}.mp3`));
      await sine(files[0]!, 220);
      await sine(files[1]!, 330);
      await sine(files[2]!, 440);
      await sine(files[3]!, 550);
      const joins = ["chapter", "paragraph", "paragraph", "paragraph"] as const;
      const batchDir = path.join(root, "batch");
      await mkdir(batchDir, { recursive: true });
      const batched = await appendMasteredSections({
        joined: null,
        cursor: null,
        previousFile: null,
        nextFiles: files.slice(0, 2),
        previousJoin: joins[0],
        nextJoins: joins.slice(0, 2),
        crossfadeMs: 120,
        workDir: batchDir,
        run: spawnFfmpeg,
        timeoutMs: 90_000,
      });
      expect("rebuild" in batched).toBe(false);
      if ("rebuild" in batched) return;
      expect(batched.cursor.sectionStarts).toHaveLength(2);
      expect(batched.cursor.sectionStarts[0]).toBe(0);
      expect(batched.cursor.sectionStarts[1]).toBeGreaterThan(0);
      const published = await publishedPrefix(batched.audio);
      const restDir = path.join(root, "rest");
      await mkdir(restDir, { recursive: true });
      const rest = await appendMasteredSections({
        joined: batched.audio,
        cursor: batched.cursor,
        previousFile: files[1]!,
        nextFiles: files.slice(2),
        previousJoin: joins[1],
        nextJoins: joins.slice(2),
        crossfadeMs: 120,
        workDir: restDir,
        run: spawnFfmpeg,
        timeoutMs: 90_000,
      });
      expect("rebuild" in rest).toBe(false);
      if ("rebuild" in rest) return;
      expect(rest.audio.subarray(0, published.length).equals(published)).toBe(true);
      expect(rest.cursor.sectionStarts).toHaveLength(4);
      for (let index = 1; index < rest.cursor.sectionStarts.length; index++) {
        expect(rest.cursor.sectionStarts[index]).toBeGreaterThan(rest.cursor.sectionStarts[index - 1]!);
      }
      const finalDir = path.join(root, "final");
      await mkdir(finalDir, { recursive: true });
      const outPath = path.join(finalDir, "full.mp3");
      const joined = await joinMasteredMp3s({
        files,
        joins: [...joins],
        crossfadeMs: 120,
        outPath,
        workDir: finalDir,
        run: spawnFfmpeg,
        timeoutMs: 90_000,
      });
      const finalBytes = await readFile(outPath);
      expect(rest.audio.equals(finalBytes)).toBe(true);
      expect(rest.cursor.sectionStarts).toEqual(joined.sectionStarts);
      expect(rest.cursor.totalSeconds).toBeCloseTo(joined.totalSeconds, 2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 180_000);

  it("covers every section when one extend sees the whole prefix", async () => {
    const jobId = "live-batch-cover";
    const root = await mkdtemp(path.join(tmpdir(), "live-batch-cover-"));
    try {
      const segments: JobSegment[] = [];
      for (let index = 0; index < 4; index++) {
        const file = path.join(root, `s${index}.mp3`);
        await sine(file, 220 + index * 110);
        const name = `${String(index).padStart(4, "0")}.mp3`;
        await uploadFile(
          `audiobooks/${jobId}/sections`,
          name,
          await readFile(file),
          "audio/mpeg"
        );
        segments.push({
          index,
          path: `audiobooks/${jobId}/sections/${name}`,
          status: "ready",
          mastered: true,
        });
      }
      const joins = ["chapter", "paragraph", "paragraph", "paragraph"] as const;
      const first = extendLiveJoin({
        jobId,
        segments: segments.slice(0, 2),
        joinKinds: joins.slice(0, 2),
        crossfadeMs: 120,
      });
      const second = extendLiveJoin({
        jobId,
        segments,
        joinKinds: [...joins],
        crossfadeMs: 120,
        flush: true,
      });
      await Promise.all([first, second]);
      const covered = await finalizeLiveJoin({ jobId, total: segments.length });
      expect(covered).not.toBeNull();
      expect(covered!.joined).toBe(4);
      expect(covered!.sectionStarts).toHaveLength(4);
      for (let index = 1; index < covered!.sectionStarts.length; index++) {
        expect(covered!.sectionStarts[index]).toBeGreaterThan(covered!.sectionStarts[index - 1]!);
      }
      const full = await downloadFile(`audiobooks/${jobId}/full.mp3`);
      const duration = mp3IndexedDuration(await indexMp3Packets(full));
      expect(duration).toBeGreaterThan(15);
    } finally {
      await removeJobScratch(jobId).catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  }, 180_000);

  it("rolls several sections, including one folded forward, into a file that covers the book", async () => {
    const jobId = "live-fold-cover";
    const root = await mkdtemp(path.join(tmpdir(), "live-fold-"));
    try {
      const lengths = [6, 6, 1.2, 6];
      const segments: JobSegment[] = [];
      for (let index = 0; index < lengths.length; index++) {
        const file = path.join(root, `s${index}.mp3`);
        await spawnFfmpeg(
          [
            "-y",
            "-f",
            "lavfi",
            "-i",
            `sine=frequency=${220 + index * 110}:duration=${lengths[index]}`,
            "-ac",
            "1",
            "-ar",
            "44100",
            "-c:a",
            "libmp3lame",
            "-b:a",
            "128k",
            "-write_xing",
            "0",
            "-id3v2_version",
            "0",
            "-write_id3v1",
            "0",
            file,
          ],
          20_000
        );
        const name = `${String(index).padStart(4, "0")}.mp3`;
        const storagePath = `audiobooks/${jobId}/sections/${name}`;
        await uploadFile(`audiobooks/${jobId}/sections`, name, await readFile(file), "audio/mpeg");
        segments.push({ index, path: storagePath, status: "ready", mastered: true });
      }
      const joins = ["chapter", "paragraph", "paragraph", "paragraph"] as const;
      for (let count = 1; count <= segments.length; count++) {
        await extendLiveJoin({
          jobId,
          segments: segments.slice(0, count),
          joinKinds: joins.slice(0, count),
          crossfadeMs: 120,
          flush: count === segments.length,
        });
      }
      await stat(path.join(jobScratchDir(jobId), "fold-1", "body_0.mp3"));
      const outputPrefix = `audiobooks/${jobId}/final/attempt`;
      const covered = await finalizeLiveJoin({ jobId, total: segments.length, outputPrefix });
      expect(covered).not.toBeNull();
      expect(covered!.joined).toBe(segments.length);
      expect(covered!.path).toBe(`${outputPrefix}/full.mp3`);
      const full = await downloadFile(covered!.path);
      expect(full).toEqual(await downloadFile(`audiobooks/${jobId}/full.mp3`));
      const duration = mp3IndexedDuration(await indexMp3Packets(full));
      const first = mp3IndexedDuration(await indexMp3Packets(await readFile(path.join(root, "s0.mp3"))));
      expect(duration).toBeGreaterThan(first + 10);
      expect(duration).toBeGreaterThan(lengths.reduce((sum, value) => sum + value, 0) - 2);
    } finally {
      await removeJobScratch(jobId).catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  }, 180_000);

  it("repairs a playlist that lags full.mp3 before writing ENDLIST", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "live-repair-"));
    try {
      const firstFile = path.join(root, "a.mp3");
      const secondFile = path.join(root, "b.mp3");
      await sine(firstFile, 220);
      await sine(secondFile, 440);
      const first = await readFile(firstFile);
      const second = await readFile(secondFile);
      const full = Buffer.concat([first, second]);
      const { uploadFile, downloadFile } = await import("@/lib/storage");
      const { hlsEventPlaylist, readHlsPlaylist } = await import("@/lib/player/live-playlist");
      const jobId = "live-repair-lag";
      await uploadFile(`audiobooks/${jobId}/live`, "0000.mp3", first, "audio/mpeg");
      await uploadFile(
        `audiobooks/${jobId}`,
        "live.m3u8",
        Buffer.from(
          hlsEventPlaylist([{ uri: "live/0000.mp3", seconds: 5 }], first.length, false)
        ),
        "application/vnd.apple.mpegurl"
      );
      await repairPublishedPlaylist(jobId, full, new AbortController().signal, true);
      const playlist = readHlsPlaylist(
        (await downloadFile(`audiobooks/${jobId}/live.m3u8`)).toString("utf8")
      );
      expect(playlist.complete).toBe(true);
      expect(playlist.bytes).toBe(full.length);
      expect(playlist.segments.map((segment) => segment.uri)).toEqual([
        "live/0000.mp3",
        "live/0001.mp3",
      ]);
      expect((await downloadFile(`audiobooks/${jobId}/live/0000.mp3`)).equals(first)).toBe(true);
      expect((await downloadFile(`audiobooks/${jobId}/live/0001.mp3`)).equals(second)).toBe(true);

      const missingId = "live-repair-missing";
      await uploadFile(`audiobooks/${missingId}`, "full.mp3", first, "audio/mpeg");
      await repairPublishedPlaylist(missingId, first, new AbortController().signal, true);
      const created = readHlsPlaylist(
        (await downloadFile(`audiobooks/${missingId}/live.m3u8`)).toString("utf8")
      );
      expect(created.complete).toBe(true);
      expect(created.bytes).toBe(first.length);
      expect(created.segments.map((segment) => segment.uri)).toEqual(["live/0000.mp3"]);
      expect((await downloadFile(`audiobooks/${missingId}/live/0000.mp3`)).equals(first)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);
});

describe("per-section live parts", () => {
  it("appends one playlist entry per mastered section and skips a hole", async () => {
    const jobId = "live-section-parts";
    const audio = Buffer.from("section-bytes");
    await uploadFile(`audiobooks/${jobId}`, "sections/0001.mp3", audio, "audio/mpeg");
    const laterOnly: JobSegment[] = [
      { index: 0, path: "", status: "pending" },
      {
        index: 1,
        path: `audiobooks/${jobId}/sections/0001.mp3`,
        status: "ready",
        mastered: true,
        durationSeconds: 2,
      },
    ];
    await syncLiveSectionPlaylist(jobId, laterOnly);
    await expect(downloadFile(`audiobooks/${jobId}/live.m3u8`)).rejects.toThrow();

    await uploadFile(`audiobooks/${jobId}`, "sections/0000.mp3", audio, "audio/mpeg");
    const both: JobSegment[] = [
      {
        index: 0,
        path: `audiobooks/${jobId}/sections/0000.mp3`,
        status: "ready",
        mastered: true,
        durationSeconds: 2,
      },
      laterOnly[1]!,
    ];
    await syncLiveSectionPlaylist(jobId, both.slice(0, 1));
    await Promise.all([
      syncLiveSectionPlaylist(jobId, both),
      syncLiveSectionPlaylist(jobId, both.slice(0, 1)),
    ]);
    const playlist = readHlsPlaylist(
      (await downloadFile(`audiobooks/${jobId}/live.m3u8`)).toString("utf8")
    );
    expect(playlist.segments.map((segment) => segment.uri)).toEqual([
      "live/0000.mp3",
      "live/0001.mp3",
    ]);
    expect(playlist.complete).toBe(false);
    expect((await downloadFile(`audiobooks/${jobId}/live.m3u8`)).toString("utf8")).toContain(
      "#ECH-PARTS:section"
    );
    await repairPublishedPlaylist(jobId, Buffer.concat([audio, audio]), new AbortController().signal);
    expect((await downloadFile(`audiobooks/${jobId}/live.m3u8`)).toString("utf8")).toContain(
      "live/0001.mp3"
    );
  });

  it("lists an unmastered opening section that is already playable", async () => {
    const jobId = "live-opening-unmastered";
    const audio = Buffer.from("section-bytes");
    await uploadFile(`audiobooks/${jobId}`, "sections/0000.mp3", audio, "audio/mpeg");
    await uploadFile(`audiobooks/${jobId}`, "sections/0001.mp3", audio, "audio/mpeg");
    const opening: JobSegment[] = [
      {
        index: 0,
        path: `audiobooks/${jobId}/sections/0000.mp3`,
        status: "ready",
        mastered: false,
        durationSeconds: 2,
      },
      {
        index: 1,
        path: `audiobooks/${jobId}/sections/0001.mp3`,
        status: "ready",
        mastered: true,
        durationSeconds: 2,
      },
    ];
    await syncLiveSectionPlaylist(jobId, opening);
    await expect(downloadFile(`audiobooks/${jobId}/live.m3u8`)).rejects.toThrow();
    await syncLiveSectionPlaylist(jobId, opening, { openingUnmastered: true });
    const playlist = readHlsPlaylist(
      (await downloadFile(`audiobooks/${jobId}/live.m3u8`)).toString("utf8")
    );
    expect(playlist.segments.map((segment) => segment.uri)).toEqual([
      "live/0000.mp3",
      "live/0001.mp3",
    ]);
  });

  it("lists every unmastered solo opening section and keeps that live copy", async () => {
    const jobId = "live-opening-solo";
    const raw = Buffer.from("raw-opening-section");
    const mastered = Buffer.from("mastered-opening-section-longer");
    const solo = OMNIVOICE_OPENING_SOLO_SECTIONS;
    const segments: JobSegment[] = [];
    for (let index = 0; index < solo + 1; index++) {
      await uploadFile(
        `audiobooks/${jobId}`,
        `sections/${String(index).padStart(4, "0")}.mp3`,
        raw,
        "audio/mpeg"
      );
      segments.push({
        index,
        path: `audiobooks/${jobId}/sections/${String(index).padStart(4, "0")}.mp3`,
        status: "ready",
        mastered: false,
        durationSeconds: 2,
      });
    }
    await syncLiveSectionPlaylist(jobId, segments, { openingUnmastered: true });
    const playlist = readHlsPlaylist(
      (await downloadFile(`audiobooks/${jobId}/live.m3u8`)).toString("utf8")
    );
    expect(playlist.segments.map((segment) => segment.uri)).toEqual(
      Array.from({ length: solo }, (_, index) => `live/${String(index).padStart(4, "0")}.mp3`)
    );
    const liveKey = `audiobooks/${jobId}/live/${String(solo - 1).padStart(4, "0")}.mp3`;
    const sectionKey = `audiobooks/${jobId}/sections/${String(solo - 1).padStart(4, "0")}.mp3`;
    expect((await downloadFile(liveKey)).equals(raw)).toBe(true);

    // The CPU master replaces the section object the final file reads.
    // The live object the player already has stays the first copy.
    await uploadFile(
      `audiobooks/${jobId}`,
      `sections/${String(solo - 1).padStart(4, "0")}.mp3`,
      mastered,
      "audio/mpeg"
    );
    segments[solo - 1] = { ...segments[solo - 1]!, mastered: true };
    await syncLiveSectionPlaylist(jobId, segments, { openingUnmastered: true });
    expect((await downloadFile(liveKey)).equals(raw)).toBe(true);
    expect((await downloadFile(sectionKey)).equals(mastered)).toBe(true);
  });

  it("keeps the later prefix when two playlist writes overlap", async () => {
    const jobId = "live-section-race";
    const audio = Buffer.from("section-bytes");
    await uploadFile(`audiobooks/${jobId}`, "sections/0000.mp3", audio, "audio/mpeg");
    await uploadFile(`audiobooks/${jobId}`, "sections/0001.mp3", audio, "audio/mpeg");
    const one: JobSegment[] = [
      {
        index: 0,
        path: `audiobooks/${jobId}/sections/0000.mp3`,
        status: "ready",
        mastered: true,
        durationSeconds: 2,
      },
    ];
    const both: JobSegment[] = [
      one[0]!,
      {
        index: 1,
        path: `audiobooks/${jobId}/sections/0001.mp3`,
        status: "ready",
        mastered: true,
        durationSeconds: 2,
      },
    ];
    await Promise.all([
      syncLiveSectionPlaylist(jobId, one),
      syncLiveSectionPlaylist(jobId, both),
    ]);
    const playlist = readHlsPlaylist(
      (await downloadFile(`audiobooks/${jobId}/live.m3u8`)).toString("utf8")
    );
    expect(playlist.segments.map((segment) => segment.uri)).toEqual([
      "live/0000.mp3",
      "live/0001.mp3",
    ]);
  });

  it("never lets a delayed publisher shorten a playlist advanced by another writer", async () => {
    const jobId = "live-section-two-publishers";
    const audio = Buffer.from("section-bytes");
    const segments: JobSegment[] = [];
    for (let index = 0; index < 4; index++) {
      const name = `${String(index).padStart(4, "0")}.mp3`;
      await uploadFile(`audiobooks/${jobId}/sections`, name, audio, "audio/mpeg");
      segments.push({
        index,
        path: `audiobooks/${jobId}/sections/${name}`,
        status: "ready",
        mastered: true,
        durationSeconds: 2,
      });
    }

    const versions: number[][] = [];
    const originalUpload = storage.uploadFile;
    vi.spyOn(storage, "uploadFile").mockImplementation(async (dir, name, body, type, opts) => {
      if (name === "live.m3u8") {
        versions.push(
          readHlsPlaylist(Buffer.from(body as Buffer).toString("utf8")).segments.map(
            (segment) => Number(segment.uri.match(/live\/(\d+)\.mp3$/)?.[1])
          )
        );
      }
      return originalUpload(dir, name, body, type, opts);
    });

    await syncLiveSectionPlaylist(jobId, segments.slice(0, 2));
    const baseline = await storage.readObjectStat(`audiobooks/${jobId}/live.m3u8`);
    expect(baseline?.etag).toBeTruthy();

    // Another worker publishes section 3 while this one is delayed copying
    // section 2. It updates only if the baseline is still current.
    const originalCopy = storage.copyFile;
    let advanced = false;
    vi.spyOn(storage, "copyFile").mockImplementation(async (from, to, type) => {
      await originalCopy(from, to, type);
      if (!advanced && to.endsWith("/live/0002.mp3")) {
        advanced = true;
        await originalCopy(
          `audiobooks/${jobId}/sections/0003.mp3`,
          `audiobooks/${jobId}/live/0003.mp3`,
          "audio/mpeg"
        );
        const body = hlsEventPlaylist(
          segments.map((segment) => ({
            uri: `live/${String(segment.index).padStart(4, "0")}.mp3`,
            seconds: 2,
          })),
          audio.length * segments.length,
          false
        ).replace("#EXTM3U\n", "#EXTM3U\n#ECH-PARTS:section\n");
        await originalUpload(
          `audiobooks/${jobId}`,
          "live.m3u8",
          Buffer.from(body),
          "application/vnd.apple.mpegurl",
          { cacheControl: "no-store", ifMatch: baseline!.etag }
        );
      }
    });

    await syncLiveSectionPlaylist(jobId, segments.slice(0, 3));
    expect(advanced).toBe(true);
    expect(versions.length).toBeGreaterThan(1);
    for (let i = 1; i < versions.length; i++) {
      expect(versions[i]!.length).toBeGreaterThanOrEqual(versions[i - 1]!.length);
      for (let j = 0; j < i; j++) {
        expect(versions[i]!.slice(0, versions[j]!.length)).toEqual(versions[j]);
      }
    }
    const final = readHlsPlaylist(
      (await downloadFile(`audiobooks/${jobId}/live.m3u8`)).toString("utf8")
    );
    expect(final.segments.map((segment) => segment.uri)).toEqual([
      "live/0000.mp3",
      "live/0001.mp3",
      "live/0002.mp3",
      "live/0003.mp3",
    ]);
    vi.restoreAllMocks();
  });

  it("uses a stored durationSeconds and does not re-download live/0000.mp3", async () => {
    const jobId = "live-section-stored-duration";
    const audio = Buffer.from("section-bytes");
    await uploadFile(`audiobooks/${jobId}`, "sections/0000.mp3", audio, "audio/mpeg");
    const downloads: string[] = [];
    const originalDownload = storage.downloadFile;
    vi.spyOn(storage, "downloadFile").mockImplementation(async (key) => {
      downloads.push(key);
      return originalDownload(key);
    });
    const segments: JobSegment[] = [
      {
        index: 0,
        path: `audiobooks/${jobId}/sections/0000.mp3`,
        status: "ready",
        mastered: true,
        durationSeconds: 2,
      },
    ];
    await syncLiveSectionPlaylist(jobId, segments);
    const text = (await downloadFile(`audiobooks/${jobId}/live.m3u8`)).toString("utf8");
    expect(text).toContain("#EXTINF:2.000,");
    expect(text).toContain("live/0000.mp3");
    expect(downloads.filter((key) => key.endsWith("/live/0000.mp3"))).toHaveLength(0);
    vi.restoreAllMocks();
  });

  it("publishes section 0 without a dest HEAD", async () => {
    const jobId = "live-section-first-publish-heads";
    const audio = Buffer.from("section-bytes");
    await uploadFile(`audiobooks/${jobId}`, "sections/0000.mp3", audio, "audio/mpeg");
    const heads: string[] = [];
    const originalStat = storage.readObjectStat;
    vi.spyOn(storage, "readObjectStat").mockImplementation(async (key) => {
      heads.push(key);
      return originalStat(key);
    });
    await syncLiveSectionPlaylist(jobId, [
      {
        index: 0,
        path: `audiobooks/${jobId}/sections/0000.mp3`,
        status: "ready",
        mastered: true,
        durationSeconds: 2,
      },
    ]);
    expect(heads.filter((key) => key.endsWith("/live/0000.mp3"))).toHaveLength(0);
    expect((await downloadFile(`audiobooks/${jobId}/live.m3u8`)).toString("utf8")).toContain(
      "live/0000.mp3"
    );
    vi.restoreAllMocks();
  });

  it("does not re-read live.m3u8 after this process has written it", async () => {
    const jobId = "live-section-playlist-memory";
    const audio = Buffer.from("section-bytes");
    await uploadFile(`audiobooks/${jobId}`, "sections/0000.mp3", audio, "audio/mpeg");
    const segments: JobSegment[] = [
      {
        index: 0,
        path: `audiobooks/${jobId}/sections/0000.mp3`,
        status: "ready",
        mastered: true,
        durationSeconds: 2,
      },
    ];
    await syncLiveSectionPlaylist(jobId, segments);
    const downloads: string[] = [];
    const originalDownload = storage.downloadFile;
    vi.spyOn(storage, "downloadFile").mockImplementation(async (key) => {
      downloads.push(key);
      return originalDownload(key);
    });
    await syncLiveSectionPlaylist(jobId, segments);
    expect(downloads.filter((key) => key.endsWith("/live.m3u8"))).toHaveLength(0);
    vi.restoreAllMocks();
  });

  it("reads live/0000.mp3 only when a legacy row has no durationSeconds", async () => {
    const jobId = "live-section-legacy-duration";
    const root = await mkdtemp(path.join(tmpdir(), "live-join-legacy-"));
    try {
      const file = path.join(root, "s0.mp3");
      await sine(file, 220);
      const audio = await readFile(file);
      await uploadFile(`audiobooks/${jobId}`, "sections/0000.mp3", audio, "audio/mpeg");
      const downloads: string[] = [];
      const originalDownload = storage.downloadFile;
      vi.spyOn(storage, "downloadFile").mockImplementation(async (key) => {
        downloads.push(key);
        return originalDownload(key);
      });
      const segments: JobSegment[] = [
        {
          index: 0,
          path: `audiobooks/${jobId}/sections/0000.mp3`,
          status: "ready",
          mastered: true,
        },
      ];
      await syncLiveSectionPlaylist(jobId, segments);
      expect(downloads.some((key) => key.endsWith("/live/0000.mp3"))).toBe(true);
      const text = (await originalDownload(`audiobooks/${jobId}/live.m3u8`)).toString("utf8");
      expect(text).toContain("live/0000.mp3");
    } finally {
      vi.restoreAllMocks();
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);

  it("does not let the folded join replace section parts", async () => {
    const jobId = "live-section-fold";
    const audio = Buffer.from("section-bytes");
    await uploadFile(`audiobooks/${jobId}`, "sections/0000.mp3", audio, "audio/mpeg");
    const segments: JobSegment[] = [
      {
        index: 0,
        path: `audiobooks/${jobId}/sections/0000.mp3`,
        status: "ready",
        mastered: true,
        durationSeconds: 2,
      },
    ];
    await syncLiveSectionPlaylist(jobId, segments);
    await extendLiveJoin({
      jobId,
      segments,
      joinKinds: ["chapter"],
    });
    const text = (await downloadFile(`audiobooks/${jobId}/live.m3u8`)).toString("utf8");
    expect(text).toContain("#ECH-PARTS:section");
    expect(text).toContain("live/0000.mp3");
    expect((await downloadFile(`audiobooks/${jobId}/live/0000.mp3`)).equals(audio)).toBe(true);
  });

  it("keeps a section-parts playlist written while a folded write is in flight", async () => {
    const jobId = "live-fold-race-parts";
    const root = await mkdtemp(path.join(tmpdir(), "live-fold-parts-"));
    try {
      const file = path.join(root, "book.mp3");
      await sine(file, 220);
      const mp3 = await readFile(file);
      await uploadFile(`audiobooks/${jobId}`, "sections/0000.mp3", mp3, "audio/mpeg");
      let inserted = false;
      const originalUpload = storage.uploadFile;
      vi.spyOn(storage, "uploadFile").mockImplementation(async (dir, name, body, type, opts) => {
        const buf = Buffer.isBuffer(body)
          ? body
          : body instanceof ArrayBuffer
            ? Buffer.from(body)
            : Buffer.from(body.buffer, body.byteOffset, body.byteLength);
        if (!inserted && name === "live.m3u8" && !buf.toString("utf8").includes("#ECH-PARTS:section")) {
          inserted = true;
          const parts = hlsEventPlaylist(
            [{ uri: "live/0000.mp3", seconds: 2 }],
            mp3.length,
            false
          ).replace("#EXTM3U\n", "#EXTM3U\n#ECH-PARTS:section\n");
          await originalUpload(dir, name, Buffer.from(parts), type, {
            ...opts,
            createOnly: true,
          });
        }
        return originalUpload(dir, name, body, type, opts);
      });
      await repairPublishedPlaylist(jobId, mp3, new AbortController().signal);
      expect(inserted).toBe(true);
      const text = (await downloadFile(`audiobooks/${jobId}/live.m3u8`)).toString("utf8");
      expect(text).toContain("#ECH-PARTS:section");
      expect(text).toContain("live/0000.mp3");
    } finally {
      vi.restoreAllMocks();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not let a late folded write shorten a longer folded playlist", async () => {
    const jobId = "live-fold-race-longer";
    const root = await mkdtemp(path.join(tmpdir(), "live-fold-longer-"));
    try {
      const file = path.join(root, "book.mp3");
      await sine(file, 330);
      const mp3 = await readFile(file);
      let inserted = false;
      const originalUpload = storage.uploadFile;
      vi.spyOn(storage, "uploadFile").mockImplementation(async (dir, name, body, type, opts) => {
        const buf = Buffer.isBuffer(body)
          ? body
          : body instanceof ArrayBuffer
            ? Buffer.from(body)
            : Buffer.from(body.buffer, body.byteOffset, body.byteLength);
        if (!inserted && name === "live.m3u8" && !buf.toString("utf8").includes("#ECH-PARTS:section")) {
          inserted = true;
          const longer = hlsEventPlaylist(
            [
              { uri: "live/0000.mp3", seconds: 2 },
              { uri: "live/0001.mp3", seconds: 2 },
            ],
            mp3.length * 2,
            false
          );
          await originalUpload(dir, name, Buffer.from(longer), type, {
            ...opts,
            createOnly: true,
          });
        }
        return originalUpload(dir, name, body, type, opts);
      });
      await repairPublishedPlaylist(jobId, mp3, new AbortController().signal);
      expect(inserted).toBe(true);
      const playlist = readHlsPlaylist(
        (await downloadFile(`audiobooks/${jobId}/live.m3u8`)).toString("utf8")
      );
      expect(playlist.segments.map((segment) => segment.uri)).toEqual([
        "live/0000.mp3",
        "live/0001.mp3",
      ]);
    } finally {
      vi.restoreAllMocks();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("publishes section 0 alone, then grows the playlist a chunk at a time", async () => {
    const jobId = "live-section-incremental";
    const audio = Buffer.from("section-bytes");
    const segments: JobSegment[] = [];
    const publishedAt: number[] = [];
    const originalUpload = storage.uploadFile;
    vi.spyOn(storage, "uploadFile").mockImplementation(async (dir, name, body, type, opts) => {
      if (name === "live.m3u8") {
        const text = Buffer.from(body as Buffer).toString("utf8");
        publishedAt.push(readHlsPlaylist(text).segments.length);
      }
      return originalUpload(dir, name, body, type, opts);
    });
    for (let index = 0; index < 9; index++) {
      await uploadFile(
        `audiobooks/${jobId}/sections`,
        `${String(index).padStart(4, "0")}.mp3`,
        audio,
        "audio/mpeg"
      );
      segments.push({
        index,
        path: `audiobooks/${jobId}/sections/${String(index).padStart(4, "0")}.mp3`,
        status: "ready",
        mastered: true,
        durationSeconds: 2,
      });
    }

    const cacheControls: Array<string | undefined> = [];
    storage.uploadFile.mockImplementation(async (dir, name, body, type, opts) => {
      if (name === "live.m3u8") {
        const text = Buffer.from(body as Buffer).toString("utf8");
        publishedAt.push(readHlsPlaylist(text).segments.length);
        cacheControls.push(opts?.cacheControl);
      }
      return originalUpload(dir, name, body, type, opts);
    });
    await syncLiveSectionPlaylist(jobId, segments);
    // Section 0 is listed on its own first, then the rest of the prefix is
    // copied together and listed. The old writer published in chunks of 4.
    expect(publishedAt[0]).toBe(1);
    expect(publishedAt.length).toBeGreaterThan(1);
    expect(Math.max(...publishedAt)).toBe(9);
    expect(cacheControls.every((value) => value === "no-store")).toBe(true);

    const playlist = readHlsPlaylist(
      (await downloadFile(`audiobooks/${jobId}/live.m3u8`)).toString("utf8")
    );
    expect(playlist.segments.map((segment) => segment.uri)).toEqual(
      Array.from({ length: 9 }, (_, index) => `live/${String(index).padStart(4, "0")}.mp3`)
    );
    expect(playlist.complete).toBe(false);
    vi.restoreAllMocks();
  });

  it("bounds live prefix copies and cold size HEADs", async () => {
    const jobId = "live-section-io-bound";
    const audio = Buffer.from("section-bytes");
    const segments: JobSegment[] = [];
    const count = LIVE_SECTION_IO_CONCURRENCY + 8;
    for (let index = 0; index < count; index++) {
      const name = `${String(index).padStart(4, "0")}.mp3`;
      await uploadFile(`audiobooks/${jobId}/sections`, name, audio, "audio/mpeg");
      segments.push({
        index,
        path: `audiobooks/${jobId}/sections/${name}`,
        status: "ready",
        mastered: true,
        durationSeconds: 2,
      });
    }

    let copyInFlight = 0;
    let copyPeak = 0;
    const originalCopy = storage.copyFile;
    vi.spyOn(storage, "copyFile").mockImplementation(async (source, dest, type) => {
      copyInFlight += 1;
      copyPeak = Math.max(copyPeak, copyInFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      try {
        await originalCopy(source, dest, type);
      } finally {
        copyInFlight -= 1;
      }
    });
    await syncLiveSectionPlaylist(jobId, segments);
    expect(copyPeak).toBeGreaterThan(1);
    expect(copyPeak).toBeLessThanOrEqual(LIVE_SECTION_IO_CONCURRENCY);

    resetLiveJoinCachesForTests();
    let headInFlight = 0;
    let headPeak = 0;
    const originalStat = storage.readObjectStat;
    vi.spyOn(storage, "readObjectStat").mockImplementation(async (key) => {
      if (!key.includes("/live/")) return originalStat(key);
      headInFlight += 1;
      headPeak = Math.max(headPeak, headInFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      try {
        return await originalStat(key);
      } finally {
        headInFlight -= 1;
      }
    });
    await syncLiveSectionPlaylist(jobId, segments);
    expect(headPeak).toBeGreaterThan(1);
    expect(headPeak).toBeLessThanOrEqual(LIVE_SECTION_IO_CONCURRENCY);
    vi.restoreAllMocks();
  });

  it("keeps a section an aborted pass copied, and never re-downloads it", async () => {
    const jobId = "live-section-keep";
    const audio = Buffer.from("section-bytes");
    const segments: JobSegment[] = [];
    for (let index = 0; index < 6; index++) {
      await uploadFile(
        `audiobooks/${jobId}/sections`,
        `${String(index).padStart(4, "0")}.mp3`,
        audio,
        "audio/mpeg"
      );
      segments.push({
        index,
        path: `audiobooks/${jobId}/sections/${String(index).padStart(4, "0")}.mp3`,
        status: "ready",
        mastered: true,
        durationSeconds: 2,
      });
    }
    // A whole pass ended after copying 0–2 and the playlist only reached 0:
    // `live/0001.mp3` and `live/0002.mp3` exist but were never listed.
    await uploadFile(`audiobooks/${jobId}/live`, "0001.mp3", audio, "audio/mpeg");
    await uploadFile(`audiobooks/${jobId}/live`, "0002.mp3", audio, "audio/mpeg");
    await uploadFile(
      `audiobooks/${jobId}`,
      "live.m3u8",
      Buffer.from(
        "#EXTM3U\n#ECH-PARTS:section\n#EXT-X-PLAYLIST-TYPE:EVENT\n#EXTINF:2.000,\nlive/0000.mp3\n"
      ),
      "application/vnd.apple.mpegurl"
    );
    await uploadFile(`audiobooks/${jobId}/live`, "0000.mp3", audio, "audio/mpeg");

    const downloads: string[] = [];
    const originalDownload = storage.downloadFile;
    vi.spyOn(storage, "downloadFile").mockImplementation(async (key: string) => {
      if (key.includes("/sections/")) downloads.push(key);
      return originalDownload(key);
    });
    const originalCopy = storage.copyFile;
    const copies: string[] = [];
    vi.spyOn(storage, "copyFile").mockImplementation(async (from: string, to: string) => {
      copies.push(to);
      return originalCopy(from, to);
    });

    await syncLiveSectionPlaylist(jobId, segments);
    const playlist = readHlsPlaylist(
      (await downloadFile(`audiobooks/${jobId}/live.m3u8`)).toString("utf8")
    );
    expect(playlist.segments.map((segment) => segment.uri)).toEqual(
      Array.from({ length: 6 }, (_, index) => `live/${String(index).padStart(4, "0")}.mp3`)
    );
    // Bytes are copied server-side, not downloaded and re-uploaded.
    expect(downloads).toEqual([]);
    // The two objects the aborted pass already wrote are not copied again.
    // Copies run concurrently, so the set is what matters, not its order.
    expect(copies.sort()).toEqual([
      "audiobooks/live-section-keep/live/0003.mp3",
      "audiobooks/live-section-keep/live/0004.mp3",
      "audiobooks/live-section-keep/live/0005.mp3",
    ]);
    vi.restoreAllMocks();
  });

  it("adds only the new sections on a later pass", async () => {
    const jobId = "live-section-pass-two";
    const audio = Buffer.from("section-bytes");
    const segments: JobSegment[] = [];
    for (let index = 0; index < 4; index++) {
      await uploadFile(
        `audiobooks/${jobId}/sections`,
        `${String(index).padStart(4, "0")}.mp3`,
        audio,
        "audio/mpeg"
      );
      segments.push({
        index,
        path: `audiobooks/${jobId}/sections/${String(index).padStart(4, "0")}.mp3`,
        status: "ready",
        mastered: true,
        durationSeconds: 2,
      });
    }
    await syncLiveSectionPlaylist(jobId, segments.slice(0, 2));
    const first = readHlsPlaylist(
      (await downloadFile(`audiobooks/${jobId}/live.m3u8`)).toString("utf8")
    );
    expect(first.segments).toHaveLength(2);

    const originalCopy = storage.copyFile;
    const rewritten: string[] = [];
    vi.spyOn(storage, "copyFile").mockImplementation(async (from: string, to: string) => {
      rewritten.push(to);
      return originalCopy(from, to);
    });
    await syncLiveSectionPlaylist(jobId, segments, { complete: true });
    // The two sections already listed are not copied again. The copies run
    // concurrently, so compare as a set: order is not part of the contract.
    expect(rewritten.sort()).toEqual([
      "audiobooks/live-section-pass-two/live/0002.mp3",
      "audiobooks/live-section-pass-two/live/0003.mp3",
    ]);
    const second = readHlsPlaylist(
      (await downloadFile(`audiobooks/${jobId}/live.m3u8`)).toString("utf8")
    );
    expect(second.segments.map((segment) => segment.uri)).toEqual([
      "live/0000.mp3",
      "live/0001.mp3",
      "live/0002.mp3",
      "live/0003.mp3",
    ]);
    expect(second.complete).toBe(true);
    vi.restoreAllMocks();
  });

  it("does not make section 0 wait behind a rolling join on the same book", async () => {
    const jobId = "live-section-not-behind-join";
    const root = await mkdtemp(path.join(tmpdir(), "live-parts-queue-"));
    try {
      const file = path.join(root, "s0.mp3");
      await sine(file, 220);
      const audio = await readFile(file);
      await uploadFile(`audiobooks/${jobId}/sections`, "0000.mp3", audio, "audio/mpeg");
      const segments: JobSegment[] = [
        {
          index: 0,
          path: `audiobooks/${jobId}/sections/0000.mp3`,
          status: "ready",
          mastered: true,
        },
      ];
      // A rolling join is occupying the live-join queue, as it does through a
      // whole Kokoro ffmpeg pass: it has started and its lease read never
      // answers. The playlist write must not be behind it.
      const join = extendLiveJoin({
        jobId,
        segments,
        joinKinds: ["chapter"],
        crossfadeMs: 120,
        holdsLease: () => new Promise<boolean>(() => undefined),
      });
      await vi.waitFor(async () => {
        expect(await awaitLiveJoin(jobId, 200)).toBe(false);
      });
      const started = Date.now();
      await syncLiveSectionPlaylist(jobId, segments);
      // The playlist is written on its own queue, so it does not wait for the
      // join. Section 0's audio is listed while the join is still running.
      expect(Date.now() - started).toBeLessThan(5_000);
      const text = (await downloadFile(`audiobooks/${jobId}/live.m3u8`)).toString("utf8");
      expect(text).toContain("live/0000.mp3");
      expect(await awaitLiveJoin(jobId, 200)).toBe(false);
      supersedeLiveJoin(jobId);
      void join.catch(() => undefined);
    } finally {
      supersedeLiveJoin(jobId);
      await removeJobScratch(jobId).catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);

  it("reports a deadline as a timeout and a null result as null", async () => {
    const timedOut = await withDeadline(new Promise<null>(() => undefined), 20);
    expect(timedOut).toBe(LIVE_JOIN_TIMED_OUT);
    expect(isLiveJoinTimedOut(timedOut)).toBe(true);
    const finished = await withDeadline(Promise.resolve(null), 1_000);
    expect(finished).toBeNull();
    expect(isLiveJoinTimedOut(finished)).toBe(false);
  });

  it("does not upload full.mp3 when the join is superseded during the chapter mux", async () => {
    const jobId = "live-finalize-supersede";
    const scratch = jobScratchDir(jobId);
    await mkdir(scratch, { recursive: true });
    await writeFile(path.join(scratch, "live.mp3"), Buffer.from("audio"));
    await writeFile(
      path.join(scratch, "live-join.json"),
      JSON.stringify({
        joined: 1,
        publishedBytes: 5,
        stable: true,
        sectionStarts: [0],
        totalSeconds: 3,
        lastBodyByte: 0,
        lastHeadSeconds: 0,
      })
    );
    await uploadFile(
      `audiobooks/${jobId}`,
      "sections.json",
      Buffer.from(
        JSON.stringify([
          {
            index: 0,
            text: "The harbor was quiet.",
            chapterIndex: 0,
            chapterTitle: "One",
            charStart: 0,
            charEnd: 22,
          },
        ])
      ),
      "application/json"
    );
    let releaseMux: () => void = () => undefined;
    const muxStarted = new Promise<void>((resolve) => {
      vi.spyOn(id3, "muxChaptersIntoMp3").mockImplementation(async (opts) => {
        resolve();
        await new Promise<void>((release) => {
          releaseMux = release;
        });
        await writeFile(opts.destPath, Buffer.from("tagged"));
      });
    });
    const uploaded: string[] = [];
    vi.spyOn(storage, "uploadFile").mockImplementation(async (dir, name, body) => {
      uploaded.push(name);
      return { path: `${dir}/${name}`, size: body.byteLength };
    });
    const pending = finalizeLiveJoin({ jobId, total: 1 });
    await muxStarted;
    supersedeLiveJoin(jobId);
    releaseMux();
    await expect(pending).resolves.toBeNull();
    expect(id3.muxChaptersIntoMp3).toHaveBeenCalled();
    expect(uploaded.filter((name) => name === "full.mp3")).toEqual([]);
    expect(await fileExists(`audiobooks/${jobId}/full.mp3`)).toBe(false);
    resumeLiveJoin(jobId);
    vi.restoreAllMocks();
    await removeJobScratch(jobId);
  });

  it("treats a section under the joined count as already in the rolling file", async () => {
    const jobId = "live-includes-section";
    const dir = jobScratchDir(jobId);
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, "live-join.json"),
      JSON.stringify({
        joined: 2,
        publishedBytes: 10,
        stable: false,
        sectionStarts: [0, 4],
        totalSeconds: 8,
        lastBodyByte: 10,
        lastHeadSeconds: 0,
      })
    );
    expect(await liveJoinIncludesSection(jobId, 1)).toBe(true);
    expect(await liveJoinIncludesSection(jobId, 2)).toBe(false);
    await removeJobScratch(jobId);
  });
});
