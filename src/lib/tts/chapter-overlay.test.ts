import { beforeEach, describe, expect, it, vi } from "vitest";
import { downloadFile, fileExists, uploadFile } from "@/lib/storage";
import { resetDatabase, USER_A, seedJob, seedUpload, jobRow, buildRequest, routeParams } from "@/test/harness";
import {
  buildChapterOverlay,
  buildOverlayClock,
  chapterOverlayPath,
  parseChapterOverlay,
  readChapterOverlay,
  refreshChapterOverlay,
  writeChapterOverlay,
} from "@/lib/tts/chapter-overlay";
import {
  PLAYBACK_CHAPTERS_NAME,
  persistFrozenScript,
} from "@/lib/tts/frozen-script";
import type { FrozenSection } from "@/lib/tts/types";

const JOB_ID = "dddddddd-0000-4000-8000-0000000000f1";

const SECTIONS: FrozenSection[] = [
  {
    index: 0,
    text: "Copyright 2026 by Example Press.\n\nChapter One\n\nThe lamps were lit along the quay.",
    chapterIndex: 0,
    chapterTitle: "Chapter One",
    charStart: 0,
    charEnd: 81,
    joinKind: "chapter",
  },
  {
    index: 1,
    text: "The tide turned under the boats.\n\nChapter Two\n\nNight settled over the harbor.",
    chapterIndex: 0,
    chapterTitle: "Chapter One",
    charStart: 81,
    charEnd: 160,
    joinKind: "mid-paragraph",
  },
];

function anchorResponse(rows: Array<{ title: string; sectionIndex: number; matchQuote: string; kind: string }>) {
  return new Response(
    JSON.stringify({ choices: [{ message: { content: JSON.stringify({ chapters: rows }) } }] }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

beforeEach(async () => {
  vi.restoreAllMocks();
  await resetDatabase();
});

describe("chapter overlay", () => {
  it("writes a derived overlay and never overwrites playback-chapters.json or chapters.json", async () => {
    const existing = Buffer.from(
      JSON.stringify({ chapters: [{ index: 0, title: "EPUB Chapter", startFraction: 0 }] })
    );
    await uploadFile(`audiobooks/${JOB_ID}`, PLAYBACK_CHAPTERS_NAME, existing, "application/json");
    const uploadId = "22222222-2222-4222-8222-222222222222";
    await uploadFile(`pdfs/${uploadId}`, "chapters.json", Buffer.from(JSON.stringify({
      version: 1,
      source: "epub-spine",
      chapters: [{ index: 0, title: "EPUB Chapter", charStart: 0, charEnd: 160 }],
    })), "application/json");

    const fetchMock = vi.fn(async () =>
      anchorResponse([
        { title: "Chapter One", sectionIndex: 0, matchQuote: "Chapter One", kind: "chapter" },
        { title: "Chapter Two", sectionIndex: 1, matchQuote: "Chapter Two", kind: "chapter" },
        { title: "Contents", sectionIndex: 0, matchQuote: "Chapter One", kind: "contents" },
      ])
    );

    const overlay = await refreshChapterOverlay(
      JOB_ID,
      {
        sections: SECTIONS,
        segments: [
          { index: 0, durationSeconds: 10 },
          { index: 1, durationSeconds: 20 },
        ],
        joinKinds: SECTIONS.map((section) => section.joinKind),
        crossfadeMs: 120,
        env: { OPENROUTER_API_KEY: "sk-or-test" } as NodeJS.ProcessEnv,
        fetch: fetchMock as unknown as typeof fetch,
        allowInVitest: true,
      },
      { log: () => {} }
    );

    expect(overlay).not.toBeNull();
    expect(overlay!.source).toBe("openrouter");
    expect(overlay!.chapters.map((chapter) => chapter.title)).toEqual(["Chapter One", "Chapter Two"]);
    expect(await fileExists(chapterOverlayPath(JOB_ID))).toBe(true);
    // The fallback files are byte-for-byte unchanged.
    expect((await downloadFile(`audiobooks/${JOB_ID}/${PLAYBACK_CHAPTERS_NAME}`)).equals(existing)).toBe(true);
    const storedChapters = JSON.parse(
      (await downloadFile(`pdfs/${uploadId}/chapters.json`)).toString("utf8")
    ) as { source: string };
    expect(storedChapters.source).toBe("epub-spine");

    const read = await readChapterOverlay(JOB_ID);
    expect(read?.chapters.map((chapter) => chapter.title)).toEqual(["Chapter One", "Chapter Two"]);
    // Timestamps come from measured durations and the mid-paragraph join fade.
    // Section 0 starts at 0; section 1 starts at 10 - 0.012 (micro fade), and
    // Chapter Two is in the middle of section 1, not at its first sample.
    const chapterOne = read!.chapters.find((chapter) => chapter.title === "Chapter One")!;
    const chapterTwo = read!.chapters.find((chapter) => chapter.title === "Chapter Two")!;
    expect(chapterOne.startSeconds!).toBeGreaterThan(0);
    expect(chapterTwo.startSeconds!).toBeGreaterThanOrEqual(9.98);
    expect(chapterTwo.startSeconds!).toBeLessThan(30);
  });

  it("falls back cleanly when OPENROUTER_API_KEY is unset", async () => {
    const fetchMock = vi.fn();
    const overlay = await refreshChapterOverlay(
      JOB_ID,
      {
        sections: SECTIONS,
        segments: [
          { index: 0, durationSeconds: 10 },
          { index: 1, durationSeconds: 20 },
        ],
        env: {} as NodeJS.ProcessEnv,
        fetch: fetchMock as unknown as typeof fetch,
        allowInVitest: true,
      },
      { log: () => {} }
    );
    expect(overlay).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await fileExists(chapterOverlayPath(JOB_ID))).toBe(false);
  });

  it("falls back cleanly when the request fails and leaves no partial overlay", async () => {
    const fetchMock = vi.fn(async () => new Response("error", { status: 500 }));
    const overlay = await buildChapterOverlay({
      sections: SECTIONS,
      segments: [
        { index: 0, durationSeconds: 10 },
        { index: 1, durationSeconds: 20 },
      ],
      env: {
        OPENROUTER_API_KEY: "sk-or-test",
        CHAPTER_ANCHOR_RETRY_MS: "0",
      } as NodeJS.ProcessEnv,
      fetch: fetchMock as unknown as typeof fetch,
      allowInVitest: true,
    });
    expect(overlay).toBeNull();
    expect(await fileExists(chapterOverlayPath(JOB_ID))).toBe(false);
  });

  it("needs a measured clock; without durations or section starts it produces nothing", () => {
    expect(buildOverlayClock({ sections: SECTIONS, segments: [] })).toBeNull();
    expect(buildOverlayClock({ sections: SECTIONS, segments: [{ index: 0, durationSeconds: 0 }] })).toBeNull();
  });

  it("prefers the measured finalize section clock over per-section durations", () => {
    const clock = buildOverlayClock({
      sections: SECTIONS,
      segments: [
        { index: 0, durationSeconds: 999 },
        { index: 1, durationSeconds: 999 },
      ],
      sectionStarts: [0, 44.5],
      totalSeconds: 100,
    });
    expect(clock?.sectionStarts).toEqual([0, 44.5]);
    expect(clock?.totalSeconds).toBe(100);
  });

  it("parses only its own version and source", () => {
    const good = JSON.stringify({
      version: 1,
      source: "openrouter",
      model: "m",
      generatedAt: "2026-01-01T00:00:00.000Z",
      totalSeconds: 30,
      chapters: [
        { index: 0, title: "One", startFraction: 0, startSeconds: 0, endSeconds: 12 },
        { index: 1, title: "Two", startFraction: 0.4, startSeconds: 12, endSeconds: 30 },
      ],
    });
    expect(parseChapterOverlay(good)?.chapters).toHaveLength(2);
    expect(parseChapterOverlay(JSON.stringify({ ...JSON.parse(good), source: "epub-spine" }))).toBeNull();
    expect(parseChapterOverlay(JSON.stringify({ ...JSON.parse(good), version: 2 }))).toBeNull();
    expect(parseChapterOverlay("{")).toBeNull();
  });

  it("caches reads so repeated polls do not re-fetch a missing or stored overlay", async () => {
    const storage = await import("@/lib/storage");
    const downloadSpy = vi.spyOn(storage, "downloadFile");
    expect(await readChapterOverlay(JOB_ID)).toBeNull();
    expect(await readChapterOverlay(JOB_ID)).toBeNull();
    expect(downloadSpy).toHaveBeenCalledTimes(1);

    await writeChapterOverlay(JOB_ID, {
      version: 1,
      source: "openrouter",
      model: "m",
      generatedAt: new Date().toISOString(),
      totalSeconds: 30,
      chapters: [
        { index: 0, title: "One", startFraction: 0, startSeconds: 0, endSeconds: 15 },
        { index: 1, title: "Two", startFraction: 0.5, startSeconds: 15, endSeconds: 30 },
      ],
    });
    downloadSpy.mockClear();
    const read = await readChapterOverlay(JOB_ID);
    expect(read?.chapters.map((chapter) => chapter.title)).toEqual(["One", "Two"]);
    await readChapterOverlay(JOB_ID);
    expect(downloadSpy).not.toHaveBeenCalled();
  });

  it("clears a stale overlay on retry and re-finalize", async () => {
    await writeChapterOverlay(JOB_ID, {
      version: 1,
      source: "openrouter",
      model: "m",
      generatedAt: new Date().toISOString(),
      totalSeconds: 30,
      chapters: [{ index: 0, title: "Stale", startFraction: 0 }],
    });
    expect(await readChapterOverlay(JOB_ID)).not.toBeNull();
    const { clearChapterOverlay } = await import("@/lib/tts/chapter-overlay");
    await clearChapterOverlay(JOB_ID);
    expect(await fileExists(chapterOverlayPath(JOB_ID))).toBe(false);
    expect(await readChapterOverlay(JOB_ID)).toBeNull();
  });

  it("keeps a delayed old refresh isolated after a retry", async () => {
    const oldAudio = `audiobooks/${JOB_ID}/final/old-lease/full.mp3`;
    const newAudio = `audiobooks/${JOB_ID}/final/new-lease/full.mp3`;
    let release!: (response: Response) => void;
    const response = new Promise<Response>((resolve) => { release = resolve; });
    const fetchMock = vi.fn(() => response);
    const oldRefresh = refreshChapterOverlay(JOB_ID, {
      sections: SECTIONS, sectionStarts: [0, 10], totalSeconds: 30,
      env: { OPENROUTER_API_KEY: "test" }, fetch: fetchMock,
    }, { audioPath: oldAudio });
    expect(fetchMock).toHaveBeenCalledOnce();
    const { clearChapterOverlay } = await import("@/lib/tts/chapter-overlay");
    await clearChapterOverlay(JOB_ID);
    await writeChapterOverlay(JOB_ID, {
      version: 1, source: "openrouter", model: "m", generatedAt: new Date().toISOString(),
      totalSeconds: 40,
      chapters: [{ index: 0, title: "New Chapter", startFraction: 0, startSeconds: 0, endSeconds: 40 }],
    }, newAudio);
    release(anchorResponse([
      { title: "Chapter One", sectionIndex: 0, matchQuote: "Chapter One", kind: "chapter" },
      { title: "Chapter Two", sectionIndex: 1, matchQuote: "Chapter Two", kind: "chapter" },
    ]));
    expect(await oldRefresh).not.toBeNull();
    expect(await readChapterOverlay(JOB_ID)).toBeNull();
    expect((await readChapterOverlay(JOB_ID, newAudio))?.chapters[0].title).toBe("New Chapter");
  });

  it("is preferred by the player job route only when stored", async () => {
    const pdfPath = await seedUpload({
      id: "77777777-7777-4777-8777-777777777777",
      userId: USER_A,
      text: "Chapter One\n\nThe lamps were lit along the quay before midnight.",
    });
    await seedJob({
      id: JOB_ID,
      userId: USER_A,
      pdfStoragePath: pdfPath,
      status: "ready",
      audioStoragePath: `audiobooks/${JOB_ID}/full.mp3`,
      ttsProvider: "drew",
      catalogVoiceId: "drew",
      model: "kokoro/drew",
    });
    await persistFrozenScript(JOB_ID, { speakable: SECTIONS.map((s) => s.text).join("\n\n"), sections: SECTIONS });
    await uploadFile(
      `audiobooks/${JOB_ID}`,
      PLAYBACK_CHAPTERS_NAME,
      Buffer.from(JSON.stringify({
        chapters: [
          { index: 0, title: "Overlay One", startFraction: 0, startSeconds: 0 },
          { index: 1, title: "Overlay Two", startFraction: 0.5, startSeconds: 10 },
        ],
      })),
      "application/json"
    );

    const { GET } = await import("@/app/api/jobs/[id]/route");
    const fallback = await GET(
      await buildRequest(`/api/jobs/${JOB_ID}`, { userId: USER_A }),
      routeParams({ id: JOB_ID })
    );
    const fallbackBody = await fallback.json();
    expect(fallbackBody.job.chapters.map((c: { title: string }) => c.title)).toEqual([
      "Overlay One",
      "Overlay Two",
    ]);

    await writeChapterOverlay(JOB_ID, {
      version: 1,
      source: "openrouter",
      model: "openai/gpt-4o-mini",
      generatedAt: new Date().toISOString(),
      totalSeconds: 30,
      chapters: [
        { index: 0, title: "Overlay One", startFraction: 0, startSeconds: 2, endSeconds: 15 },
        { index: 1, title: "Overlay Two", startFraction: 0.5, startSeconds: 17, endSeconds: 30 },
      ],
    });

    const preferred = await GET(
      await buildRequest(`/api/jobs/${JOB_ID}`, { userId: USER_A }),
      routeParams({ id: JOB_ID })
    );
    const preferredBody = await preferred.json();
    expect(preferredBody.job.chapters.map((c: { title: string }) => c.title)).toEqual([
      "Overlay One",
      "Overlay Two",
    ]);
    expect(preferredBody.job.chapters[0].startSeconds).toBe(2);
    const { execute } = await import("@/lib/turso");
    const winningAudio = `audiobooks/${JOB_ID}/final/cpu-winner/full.mp3`;
    const losingAudio = `audiobooks/${JOB_ID}/final/cpu-loser/full.mp3`;
    const winning = {
      version: 1 as const, source: "openrouter" as const, model: "m",
      generatedAt: new Date().toISOString(), totalSeconds: 30,
      chapters: [
        { index: 0, title: "Overlay One", startFraction: 0, startSeconds: 1, endSeconds: 15 },
        { index: 1, title: "Overlay Two", startFraction: 0.5, startSeconds: 16, endSeconds: 30 },
      ],
    };
    await writeChapterOverlay(JOB_ID, winning, winningAudio);
    await execute("UPDATE jobs SET audio_storage_path = ? WHERE id = ?", [winningAudio, JOB_ID]);
    const readTitles = async () => {
      const response = await GET(
        await buildRequest(`/api/jobs/${JOB_ID}`, { userId: USER_A }), routeParams({ id: JOB_ID })
      );
      expect(response.status).toBe(200);
      const body = await response.json();
      return body.job.chapters.map((chapter: { title: string }) => chapter.title);
    };
    expect(await readTitles()).toEqual(["Overlay One", "Overlay Two"]);
    const { clearChapterOverlay } = await import("@/lib/tts/chapter-overlay");
    await clearChapterOverlay(JOB_ID, losingAudio);
    await writeChapterOverlay(JOB_ID, {
      ...winning,
      chapters: [
        { ...winning.chapters[0], title: "Stale Chapter" },
        { ...winning.chapters[1], title: "Stale Chapter Two" },
      ],
    }, losingAudio);
    expect(await readTitles()).toEqual(["Overlay One", "Overlay Two"]);
    const { resetChapterOverlayCacheForTests } = await import("@/lib/tts/chapter-overlay");
    resetChapterOverlayCacheForTests();
    expect(await readTitles()).toEqual(["Overlay One", "Overlay Two"]);
    await execute("UPDATE jobs SET audio_storage_path = ? WHERE id = ?", [
      `audiobooks/${JOB_ID}/final/new-lease/full.mp3`, JOB_ID,
    ]);
    expect(await readTitles()).toEqual(["Overlay One", "Overlay Two"]);
    const row = await jobRow(JOB_ID);
    expect(row?.status).toBe("ready");
  });
});
