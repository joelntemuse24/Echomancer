import { beforeEach, describe, expect, it } from "vitest";
import { resetDatabase, USER_A, seedJob, seedUpload, buildRequest, routeParams } from "@/test/harness";
import { uploadFile } from "@/lib/storage";
import { execute } from "@/lib/turso";
import { chaptersForGeneratingJob } from "@/lib/player/generating-chapters";
import { chaptersForReadyJob, persistFinalizedChapters } from "@/lib/player/ready-chapters";
import {
  PLAYBACK_CHAPTERS_NAME,
  SECTION_STARTS_NAME,
  persistFrozenScript,
} from "@/lib/tts/frozen-script";
import { cachedChapterInput, forgetChapterServeCache, resetChapterServeCachesForTests } from "@/lib/player/chapter-serve-cache";
import { headingOffsetSeconds } from "@/lib/player/heading-placement";
import type { FrozenSection, JobSegment } from "@/lib/tts/types";

const JOB_ID = "eeeeeeee-0000-4000-8000-0000000000a1";

function sectionsOf(texts: string[], titles: string[]): FrozenSection[] {
  let cursor = 0;
  return texts.map((text, index) => {
    const charStart = cursor;
    cursor += text.length;
    return {
      index,
      text,
      chapterIndex: index,
      chapterTitle: titles[index] ?? null,
      charStart,
      charEnd: cursor,
      joinKind: index === 0 ? "chapter" : "paragraph",
    };
  });
}

function segment(index: number, durationSeconds: number, ready = true): JobSegment {
  return {
    index,
    path: `audiobooks/${JOB_ID}/sections/${String(index).padStart(4, "0")}.mp3`,
    status: ready ? "ready" : "retry",
    ...(ready ? { durationSeconds } : {}),
  };
}

async function seedBook(opts: {
  sections: FrozenSection[];
  chapters: unknown[];
  segments: JobSegment[];
  status?: string;
}) {
  const speakable = opts.sections.map((s) => s.text).join("\n\n");
  const pdfPath = await seedUpload({
    id: "eeeeeeee-1111-4111-8111-111111111111",
    userId: USER_A,
    text: speakable,
  });
  await seedJob({
    id: JOB_ID,
    userId: USER_A,
    pdfStoragePath: pdfPath,
    status: opts.status ?? "processing",
    segments: opts.segments,
    totalSections: opts.sections.length,
    ttsProvider: "drew",
    catalogVoiceId: "drew",
    model: "kokoro/drew",
  });
  await persistFrozenScript(JOB_ID, { speakable, sections: opts.sections });
  await uploadFile(
    `audiobooks/${JOB_ID}`,
    PLAYBACK_CHAPTERS_NAME,
    Buffer.from(JSON.stringify({ chapters: opts.chapters })),
    "application/json"
  );
  return speakable;
}

async function jobRow() {
  const { queryOne } = await import("@/lib/turso");
  return queryOne<Record<string, unknown>>(`SELECT * FROM jobs WHERE id = ?`, [JOB_ID]);
}

beforeEach(async () => {
  await resetDatabase();
});

describe("chapter input cache", () => {
  it("shares pending reads and prevents a pre-retry read from replacing fresh data", async () => {
    let resolve!: (value: string) => void;
    const load = vi.fn(() => new Promise<string>((done) => { resolve = done; }));
    const first = cachedChapterInput(JOB_ID, "tree", load);
    const concurrent = cachedChapterInput(JOB_ID, "tree", load);
    await Promise.resolve();
    expect(load).toHaveBeenCalledTimes(1);

    forgetChapterServeCache(JOB_ID);
    expect(await cachedChapterInput(JOB_ID, "tree", async () => "new")).toBe("new");
    resolve("old");
    expect(await Promise.all([first, concurrent])).toEqual(["old", "old"]);
    expect(await cachedChapterInput(JOB_ID, "tree", load)).toBe("new");
    expect(load).toHaveBeenCalledTimes(1);
  });
});

describe("chaptersForGeneratingJob", () => {
  it("returns titled chapters on the summed rendered-duration clock and marks unrendered ones generating", async () => {
    const titles = ["Chapter One", "Chapter Two", "Chapter Three", "Chapter Four"];
    const sections = sectionsOf(
      [
        "Chapter One\n\nThe first part.",
        "Chapter Two\n\nThe second part.",
        "Chapter Three\n\nThe third part.",
        "Chapter Four\n\nThe fourth part.",
      ],
      titles
    );
    const speakable = sections.map((s) => s.text).join("\n\n");
    const chapters = titles.map((title, index) => ({
      index,
      title,
      startFraction: (index + 1) / 10,
      charStart: speakable.indexOf(title),
    }));
    await seedBook({
      sections,
      chapters,
      segments: [segment(0, 10), segment(1, 20), segment(2, 30, false), segment(3, 40, false)],
    });

    const result = await chaptersForGeneratingJob(await jobRow());

    expect(result.map((c) => c.title)).toEqual(titles);
    expect(result[0]!.startSeconds).toBe(0);
    expect(result[1]!.startSeconds).toBe(10);
    expect(result[2]!.generating).toBe(true);
    expect(result[2]!.startSeconds).toBeUndefined();
    expect(result[3]!.generating).toBe(true);
    expect(result[3]!.startSeconds).toBeUndefined();
  });

  it("times a heading that starts inside a section with the within-section offset", async () => {
    const texts = [
      "The opening paragraph runs for a while before the next heading.",
      "More of the opening chapter text.\n\nInserted Heading\n\nAfter the heading.",
    ];
    const sections = sectionsOf(texts, ["Opening", "Inserted Heading"]);
    const speakable = texts.join("\n\n");
    const offset = texts[1]!.indexOf("Inserted Heading");
    const charStart = speakable.indexOf("Inserted Heading");
    await seedBook({
      sections,
      chapters: [
        { index: 0, title: "Opening", startFraction: 0, charStart: 0 },
        { index: 1, title: "Inserted Heading", startFraction: 0.5, charStart },
      ],
      segments: [segment(0, 12), segment(1, 40)],
    });

    const chapters = await chaptersForGeneratingJob(await jobRow());
    const expected = 12 + headingOffsetSeconds(texts[1]!, offset, 40);
    expect(chapters[1]!.startSeconds).toBeCloseTo(expected, 3);
    expect(chapters[1]!.startSeconds).toBeGreaterThan(12);
    expect(chapters[1]!.startSeconds).toBeLessThan(52);
    expect(chapters[1]!.generating).toBeUndefined();
  });

  it("keeps nested chapters nested while generating", async () => {
    const sections = sectionsOf(
      ["Volume Two\n\nIntro text.", "Part One\n\nBody one.", "Part Two\n\nBody two."],
      ["Volume Two", "Part One", "Part Two"]
    );
    const speakable = sections.map((s) => s.text).join("\n\n");
    await seedBook({
      sections,
      chapters: [
        {
          index: 0,
          title: "Volume Two",
          startFraction: 0,
          charStart: speakable.indexOf("Volume Two"),
          children: [
            { index: 1, title: "Part One", startFraction: 0.2, charStart: speakable.indexOf("Part One") },
            { index: 2, title: "Part Two", startFraction: 0.7, charStart: speakable.indexOf("Part Two") },
          ],
        },
      ],
      segments: [segment(0, 8), segment(1, 15), segment(2, 25, false)],
    });

    const chapters = await chaptersForGeneratingJob(await jobRow());
    expect(chapters).toHaveLength(1);
    expect(chapters[0]!.title).toBe("Volume Two");
    expect(chapters[0]!.children?.map((c) => c.title)).toEqual(["Part One", "Part Two"]);
    expect(chapters[0]!.children?.[1]!.generating).toBe(true);
    expect(chapters[0]!.children?.[1]!.startSeconds).toBeUndefined();
  });

  it("matches the final ready list's titles and order", async () => {
    const sections = sectionsOf(
      ["I.\n\nThe first part.", "II.\n\nThe second part.", "III.\n\nThe third part."],
      ["I.", "II.", "III."]
    );
    const speakable = sections.map((s) => s.text).join("\n\n");
    await seedBook({
      sections,
      chapters: [
        { index: 0, title: "I.", startFraction: 0, charStart: speakable.indexOf("I.") },
        { index: 1, title: "II.", startFraction: 0.3, charStart: speakable.indexOf("II.") },
        { index: 2, title: "III.", startFraction: 0.6, charStart: speakable.indexOf("III.") },
      ],
      segments: [segment(0, 10), segment(1, 20), segment(2, 30)],
    });
    const generating = await chaptersForGeneratingJob(await jobRow());

    await uploadFile(
      `audiobooks/${JOB_ID}`,
      SECTION_STARTS_NAME,
      Buffer.from(JSON.stringify({ sectionStarts: [0, 10, 30], totalSeconds: 60 })),
      "application/json"
    );
    await execute(`UPDATE jobs SET status = 'ready' WHERE id = ?`, [JOB_ID]);
    const ready = await chaptersForReadyJob(await jobRow());

    expect(generating.map((c) => c.title)).toEqual(ready.map((c) => c.title));
    expect(generating.every((c) => c.startSeconds != null)).toBe(true);
  });

  it("keeps the same nested titles and order as the final ready list", async () => {
    const sections = sectionsOf(
      [
        "Volume Two\n\nVolume intro.",
        "Part One\n\nFirst part body.",
        "Part Two\n\nSecond part body.",
        "Volume Three\n\nNext volume.",
      ],
      ["Volume Two", "Part One", "Part Two", "Volume Three"]
    );
    const speakable = sections.map((s) => s.text).join("\n\n");
    await seedBook({
      sections,
      chapters: [
        {
          index: 0,
          title: "Volume Two",
          startFraction: 0,
          charStart: speakable.indexOf("Volume Two"),
          children: [
            { index: 1, title: "Part One", startFraction: 0.1, charStart: speakable.indexOf("Part One") },
            { index: 2, title: "Part Two", startFraction: 0.4, charStart: speakable.indexOf("Part Two") },
          ],
        },
        { index: 3, title: "Volume Three", startFraction: 0.8, charStart: speakable.indexOf("Volume Three") },
      ],
      segments: [segment(0, 5), segment(1, 10), segment(2, 15), segment(3, 20)],
    });
    const generating = await chaptersForGeneratingJob(await jobRow());

    await uploadFile(
      `audiobooks/${JOB_ID}`,
      SECTION_STARTS_NAME,
      Buffer.from(JSON.stringify({ sectionStarts: [0, 5, 15, 30], totalSeconds: 50 })),
      "application/json"
    );
    await execute(`UPDATE jobs SET status = 'ready' WHERE id = ?`, [JOB_ID]);
    const ready = await chaptersForReadyJob(await jobRow());

    const shape = (rows: typeof generating): unknown =>
      rows.map((row) => ({
        title: row.title,
        children: row.children ? shape(row.children) : undefined,
      }));
    expect(shape(generating)).toEqual(shape(ready));
  });

  it.each([true, false])("resolves a late overlay after a cold read (finalized=%s)", async (finalized) => {
    const sections = sectionsOf(["I.\n\nFirst.", "II.\n\nSecond."], ["I.", "II."]);
    const speakable = sections.map((s) => s.text).join("\n\n");
    await seedBook({
      sections,
      chapters: [
        { index: 0, title: "I.", startFraction: 0, charStart: speakable.indexOf("I.") },
        { index: 1, title: "II.", startFraction: 0.5, charStart: speakable.indexOf("II.") },
      ],
      segments: [segment(0, 10), segment(1, 20)],
    });
    await uploadFile(
      `audiobooks/${JOB_ID}`,
      SECTION_STARTS_NAME,
      Buffer.from(JSON.stringify({ sectionStarts: [0, 10], totalSeconds: 30 })),
      "application/json"
    );
    await uploadFile(
      `audiobooks/${JOB_ID}`,
      PLAYBACK_CHAPTERS_NAME,
      Buffer.from(
        JSON.stringify({
          chapters: [
            { index: 0, title: "I.", startFraction: 0, startSeconds: 0, endSeconds: 10 },
            { index: 1, title: "II.", startFraction: 0.3333, startSeconds: 10, endSeconds: 30 },
          ],
        })
      ),
      "application/json"
    );
    const path = `audiobooks/${JOB_ID}/full.mp3`;
    if (finalized) await persistFinalizedChapters(JOB_ID, path, JSON.stringify([segment(0, 10), segment(1, 20)]), 30);
    await execute(`UPDATE jobs SET status = 'ready', audio_storage_path = ? WHERE id = ?`, [
      path,
      JOB_ID,
    ]);
    const { GET } = await import("@/app/api/jobs/[id]/route");
    const get = async () => {
      const response = await GET(
        await buildRequest(`/api/jobs/${JOB_ID}`, { userId: USER_A }),
        routeParams({ id: JOB_ID })
      );
      return (await response.json()).job.chapters as Array<{ title: string }>;
    };

    const first = await get();
    expect(first.map((c) => c.title)).toEqual(["I.", "II."]);

    const { chapterOverlayPath, resetChapterOverlayCacheForTests } = await import(
      "@/lib/tts/chapter-overlay"
    );
    const lateOverlay = {
      version: 1 as const,
      source: "openrouter" as const,
      model: "m",
      generatedAt: new Date().toISOString(),
      totalSeconds: 30,
      chapters: [
        { index: 0, title: "I.", startFraction: 0, startSeconds: 1, endSeconds: 10 },
        { index: 1, title: "II.", startFraction: 0.5, startSeconds: 12, endSeconds: 30 },
      ],
    };
    const key = chapterOverlayPath(JOB_ID, `audiobooks/${JOB_ID}/full.mp3`);
    await uploadFile(key.slice(0, key.lastIndexOf("/")), "chapter-overlay.json", Buffer.from(JSON.stringify(lateOverlay)), "application/json");
    resetChapterOverlayCacheForTests();
    resetChapterServeCachesForTests();
    const after = await get();
    expect(after.map((c) => c.title)).toEqual(["I.", "II."]);
    expect(after[1]!.startSeconds).toBe(finalized ? 10 : 12);
  });

  it("returns no chapters for stream jobs", async () => {
    const sections = sectionsOf(["I.\n\nFirst.", "II.\n\nSecond."], ["I.", "II."]);
    const speakable = sections.map((s) => s.text).join("\n\n");
    await seedBook({
      sections,
      chapters: [
        { index: 0, title: "I.", startFraction: 0, charStart: speakable.indexOf("I.") },
        { index: 1, title: "II.", startFraction: 0.5, charStart: speakable.indexOf("II.") },
      ],
      segments: [segment(0, 10), segment(1, 20)],
    });
    await execute(`UPDATE jobs SET job_kind = 'stream' WHERE id = ?`, [JOB_ID]);
    expect(await chaptersForGeneratingJob(await jobRow())).toEqual([]);
  });

  it("keeps per-format regression books' nested trees while generating", async () => {
    type Row = { title: string; children?: Row[] };
    const books: Array<{ texts: string[]; tree: Row[] }> = [
      {
        texts: [
          "Introduction\n\nBody one.",
          "Background\n\nBody two.",
          "Model Architecture\n\nBody three.",
          "Encoder\n\nBody four.",
          "Decoder\n\nBody five.",
        ],
        tree: [
          { title: "Introduction", children: [{ title: "Background" }] },
          { title: "Model Architecture", children: [{ title: "Encoder" }, { title: "Decoder" }] },
        ],
      },
      {
        texts: [
          "Introduction\n\nBody one.",
          "Deep Residual Learning\n\nBody two.",
          "Architecture\n\nBody three.",
          "Experiments\n\nBody four.",
        ],
        tree: [
          { title: "Introduction", children: [{ title: "Deep Residual Learning" }] },
          { title: "Architecture", children: [{ title: "Experiments" }] },
        ],
      },
      {
        texts: [
          "The Happy Prince\n\nStory one.",
          "The Nightingale and the Rose\n\nStory two.",
          "The Selfish Giant\n\nStory three.",
          "The Devoted Friend\n\nStory four.",
          "The Remarkable Rocket\n\nStory five.",
        ],
        tree: [
          { title: "The Happy Prince" },
          { title: "The Nightingale and the Rose" },
          { title: "The Selfish Giant" },
          { title: "The Devoted Friend" },
          { title: "The Remarkable Rocket" },
        ],
      },
      {
        texts: ["I.\n\nFirst.", "II.\n\nSecond.", "III.\n\nThird."],
        tree: [{ title: "I." }, { title: "II." }, { title: "III." }],
      },
      {
        texts: [
          "Chapter I. Down the Rabbit-Hole\n\nBody one.",
          "Chapter II. The Pool of Tears\n\nBody two.",
          "Chapter III. A Caucus-Race\n\nBody three.",
        ],
        tree: [
          {
            title: "Chapter I. Down the Rabbit-Hole",
            children: [{ title: "Chapter II. The Pool of Tears" }],
          },
          { title: "Chapter III. A Caucus-Race" },
        ],
      },
    ];

    const shape = (rows: Array<{ title: string; children?: unknown[] }>): unknown[] =>
      rows.map((row) => ({
        title: row.title,
        children: row.children ? shape(row.children as Row[]) : undefined,
      }));

    for (const book of books) {
      await resetDatabase();
      const sections = sectionsOf(book.texts, book.texts.map((t) => t.split("\n")[0]!));
      const speakable = sections.map((s) => s.text).join("\n\n");
      let cursor = 0;
      const withOffsets = (rows: Row[]): unknown[] =>
        rows.map((row, index) => {
          const at = Math.max(cursor, speakable.indexOf(row.title, cursor));
          cursor = at + row.title.length;
          return {
            index,
            title: row.title,
            startFraction: (index + 1) / 10,
            charStart: at,
            ...(row.children ? { children: withOffsets(row.children) } : {}),
          };
        });
      await seedBook({
        sections,
        chapters: withOffsets(book.tree),
        segments: sections.map((_, i) => segment(i, 10 * (i + 1))),
      });
      const generating = await chaptersForGeneratingJob(await jobRow());
      expect(shape(generating)).toEqual(shape(book.tree));
    }
  });

  it("caches the early tree and sections per job so a poll does not re-read storage", async () => {
    const sections = sectionsOf(["I.\n\nFirst.", "II.\n\nSecond."], ["I.", "II."]);
    const speakable = sections.map((s) => s.text).join("\n\n");
    await seedBook({
      sections,
      chapters: [
        { index: 0, title: "I.", startFraction: 0, charStart: speakable.indexOf("I.") },
        { index: 1, title: "II.", startFraction: 0.5, charStart: speakable.indexOf("II.") },
      ],
      segments: [segment(0, 10), segment(1, 20)],
    });
    const storage = await import("@/lib/storage");
    const download = vi.spyOn(storage, "downloadFile");
    const row = await jobRow();
    expect((await chaptersForGeneratingJob(row)).length).toBe(2);
    const reads = download.mock.calls.length;
    await chaptersForGeneratingJob(row);
    expect(download.mock.calls.length).toBe(reads);
  });

  it("serves titled chapters from GET while processing", async () => {
    const sections = sectionsOf(["I.\n\nFirst.", "II.\n\nSecond."], ["I.", "II."]);
    const speakable = sections.map((s) => s.text).join("\n\n");
    await seedBook({
      sections,
      chapters: [
        { index: 0, title: "I.", startFraction: 0, charStart: speakable.indexOf("I.") },
        { index: 1, title: "II.", startFraction: 0.5, charStart: speakable.indexOf("II.") },
      ],
      segments: [segment(0, 10), segment(1, 20, false)],
    });
    const { GET } = await import("@/app/api/jobs/[id]/route");
    const response = await GET(
      await buildRequest(`/api/jobs/${JOB_ID}`, { userId: USER_A }),
      routeParams({ id: JOB_ID })
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.job.status).toBe("processing");
    expect(body.job.chapters.map((c: { title: string }) => c.title)).toEqual(["I.", "II."]);
    expect(body.job.chapters[0].startSeconds).toBe(0);
    expect(body.job.chapters[1].generating).toBe(true);
  });
});
