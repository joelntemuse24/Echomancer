import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { downloadFile, fileExists, uploadFile } from "@/lib/storage";
import { anchorChapterTree, setChapterAnchorPauseForTests } from "@/lib/player/playback-chapters";
import {
  buildAndPersistFrozenScript,
  buildFrozenScript,
  loadOrBuildFrozenScript,
  persistFrozenScript,
  frozenPlanPath,
  frozenSectionsPath,
  setFinishPackGateForTests,
  setFrozenPrepWorkerDisabledForTests,
  shutdownFrozenPrepWorker,
  dropPlaybackChapterWalkForTests,
  playbackChapterAnchor,
  playbackChaptersPath,
  warmFrozenPrepWorker,
} from "@/lib/tts/frozen-script";
import {
  FIRST_SECTION_CHARS,
  FISH_HARD_MAX_CHARS,
  FISH_TARGET_CHARS,
  evenTakehomeTargetChars,
  maxCharsForModel,
  hardMaxCharsForModel,
} from "@/lib/tts/section-size";

function midSizeProseBook(): string {
  const para = "A clause of academic prose continues without a heading. ";
  return Array.from({ length: 80 }, () => para.repeat(8)).join("\n\n");
}

function alphaToken(n: number): string {
  let suffix = "";
  let x = n;
  do {
    suffix = String.fromCharCode(97 + (x % 26)) + suffix;
    x = Math.floor(x / 26) - 1;
  } while (x >= 0);
  return `tok${suffix}`;
}

/**
 * Three chapters of uniquely-worded paragraphs: every content word is
 * distinct, so a dropped or duplicated word at a window seam changes
 * the word sequence and fails the comparison against a single pass.
 */
function windowedTestBook(): string {
  const paras: string[] = [];
  let token = 0;
  for (let chapter = 1; chapter <= 3; chapter++) {
    paras.push(`Chapter ${chapter}`);
    for (let para = 0; para < 6; para++) {
      const toks = Array.from({ length: 30 }, () => alphaToken(token++));
      paras.push(`${toks.join(" ")}.`);
    }
  }
  return paras.join("\n\n");
}

function wordsOf(text: string): string[] {
  return text.split(/\s+/).filter(Boolean);
}

describe("frozen script", () => {
  it.each(["edge", "openai", "gemini", "minimax", "zonos", "elevenlabs"])(
    "freezes normalized fallback text within the %s runtime ceiling", async (provider) => {
      const maxChars = maxCharsForModel({ provider });
      const hardMaxChars = hardMaxCharsForModel({ provider, target: maxChars });
      const built = await buildAndPersistFrozenScript(`backstop-${provider}`, {
        rawText: "Dr. Jones paid $3.50 for 2 books; ".repeat(200),
        maxChars, hardMaxChars, packProvider: provider,
      });
      expect(hardMaxChars).toBe(maxChars);
      expect(built.speakable).toContain("Doctor Jones paid three dollars and fifty cents for two books;");
      expect(built.sections.length).toBeGreaterThan(1);
      expect(built.sections.every((section) => section.text.length <= maxChars)).toBe(true);
    }
  );
  it("keeps a stored nested outline", async () => {
    const rawText = ["Part One", "Opening words introduce the first part. ".repeat(30),
      "Early Days", "The early days continue the story. ".repeat(30),
      "Part Two", "The second part concludes the story. ".repeat(30)].join("\n\n");
    const chapter = (title: string, level: number) => ({
      index: 0, title, level, charStart: rawText.indexOf(title), charEnd: rawText.length, match: title,
    });
    const doc = { version: 1, source: "pdf-outline", chapters: [
      { ...chapter("Part One", 1), children: [chapter("Early Days", 2)] }, chapter("Part Two", 1),
    ] };
    await uploadFile("pdfs/freeze-outline", "chapters.json", Buffer.from(JSON.stringify(doc)), "application/json");
    const built = await buildAndPersistFrozenScript("freeze-outline-job", {
      rawText, maxChars: 800, pdfStoragePath: "pdfs/freeze-outline/content.txt",
    });
    expect(built.speakable).toContain("Early Days");
    expect(built.speakable).toContain("Part Two");
  });

  it("publishes speakable.txt only after claiming sections.json", async () => {
    const jobId = "persist-parallel";
    const storage = await import("@/lib/storage");
    const upload = vi.spyOn(storage, "uploadFile");
    try {
      await persistFrozenScript(jobId, {
        speakable: "Opening words introduce the first part.",
        sections: [{
          index: 0,
          text: "Opening words introduce the first part.",
          charStart: 0,
          charEnd: 40,
          chapterIndex: 0,
          chapterTitle: null,
        }],
      });
      const calls = upload.mock.calls.filter(([prefix]) => prefix === `audiobooks/${jobId}`);
      expect(calls.map((call) => call[1])).toEqual(["sections.json", "speakable.txt"]);
      expect(calls[0]?.[4]).toEqual({ createOnly: true });
      expect(await fileExists(`audiobooks/${jobId}/speakable.txt`)).toBe(true);
      expect(await fileExists(`audiobooks/${jobId}/sections.json`)).toBe(true);
    } finally {
      upload.mockRestore();
    }
  });

  it("repairs a missing speakable.txt when an identical sections publish retries", async () => {
    const jobId = "persist-repair-speakable";
    const script = {
      speakable: "Opening words introduce the first part.",
      sections: [{
        index: 0,
        text: "Opening words introduce the first part.",
        charStart: 0,
        charEnd: 40,
        chapterIndex: 0,
        chapterTitle: null,
      }],
    };
    await uploadFile(
      `audiobooks/${jobId}`,
      "sections.json",
      Buffer.from(JSON.stringify(script.sections)),
      "application/json"
    );
    expect(await fileExists(`audiobooks/${jobId}/speakable.txt`)).toBe(false);
    await persistFrozenScript(jobId, script);
    expect(await fileExists(`audiobooks/${jobId}/speakable.txt`)).toBe(true);
    expect((await downloadFile(`audiobooks/${jobId}/speakable.txt`)).toString("utf8"))
      .toBe(script.speakable);
  });

  it("persists the opening plan before returning and lets a handoff finish the winner pack", async () => {
    const jobId = "plan-handoff-before-full";
    const rawText = Array.from(
      { length: 80 },
      (_, index) => `Paragraph ${index} continues the book with another spoken sentence.`
    ).join("\n\n");
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
    setFinishPackGateForTests(gateA);
    try {
      const winner = await buildAndPersistFrozenScript(jobId, {
        rawText,
        maxChars: 250,
        deferPersist: true,
        deferPlaybackChapters: true,
        openingFirst: true,
      });
      expect(await fileExists(frozenPlanPath(jobId))).toBe(true);
      expect(await fileExists(frozenSectionsPath(jobId))).toBe(false);
      expect(winner.sections.length).toBeGreaterThan(0);

      // The first worker has the plan but has not written the full pack.
      // A second tick with different sizing adopts the stored plan instead
      // of publishing its own opening.
      setFinishPackGateForTests(null);
      const handoff = await buildAndPersistFrozenScript(jobId, {
        rawText,
        maxChars: 900,
        deferPersist: true,
        deferPlaybackChapters: true,
        openingFirst: true,
      });
      expect(handoff.sections).toEqual(winner.sections);
      expect(handoff.speakable).toBe(winner.speakable);
      const full = await handoff.finishPack!;
      await handoff.persist;
      const stored = JSON.parse(
        (await downloadFile(frozenSectionsPath(jobId))).toString("utf8")
      ) as { text: string }[];
      expect(stored.map((section) => section.text)).toEqual(
        full.sections.map((section) => section.text)
      );

      releaseA();
      const late = await winner.finishPack!;
      await winner.persist;
      expect(late.sections).toEqual(full.sections);
      expect((await downloadFile(frozenSectionsPath(jobId))).toString("utf8"))
        .toBe(JSON.stringify(full.sections));
    } finally {
      releaseA();
      setFinishPackGateForTests(null);
    }
  }, 30_000);

  it("reloads the stored winner when a later plan differs", async () => {
    const jobId = "plan-conflict-different-plans";
    const rawText = Array.from(
      { length: 60 },
      (_, index) => `Paragraph ${index} continues the book with another spoken sentence.`
    ).join("\n\n");
    const first = await buildAndPersistFrozenScript(jobId, {
      rawText,
      maxChars: 240,
      deferPersist: true,
      deferPlaybackChapters: true,
      openingFirst: true,
    });
    const firstFull = await first.finishPack!;
    await first.persist;
    const second = await buildAndPersistFrozenScript(jobId, {
      rawText,
      maxChars: 700,
      deferPersist: true,
      deferPlaybackChapters: true,
      openingFirst: true,
    });
    expect(second.sections).toEqual(firstFull.sections);
    expect(second.speakable).toBe(firstFull.speakable);
    expect(second.finishPack).toBeUndefined();
    const stored = JSON.parse(
      (await downloadFile(frozenSectionsPath(jobId))).toString("utf8")
    ) as { text: string }[];
    expect(stored).toEqual(firstFull.sections);
  }, 30_000);

  it("returns the opening pack before the rest of a long book is stored", async () => {
    const jobId = "opening-first-pack";
    const rawText = Array.from(
      { length: 60 },
      (_, index) => `Paragraph ${index} continues the book with another spoken sentence.`
    ).join("\n\n");
    const built = await buildAndPersistFrozenScript(jobId, {
      rawText,
      maxChars: 400,
      deferPersist: true,
      deferPlaybackChapters: true,
      openingFirst: true,
    });
    expect(built.openingCount).toBe(8);
    expect(built.sections).toHaveLength(8);
    expect(built.finishPack).toBeDefined();
    expect(await fileExists(`audiobooks/${jobId}/sections.json`)).toBe(false);
    const full = await built.finishPack!;
    expect(full.sections.length).toBeGreaterThan(8);
    expect(full.sections.slice(0, 8).map((section) => section.text)).toEqual(
      built.sections.map((section) => section.text)
    );
    await built.persist;
    const stored = JSON.parse(
      (await downloadFile(`audiobooks/${jobId}/sections.json`)).toString("utf8")
    ) as { text: string }[];
    expect(stored).toHaveLength(full.sections.length);
  });

  it("produces the same opening and full pack on the yielding fallback as on the worker", async () => {
    const rawText = Array.from(
      { length: 60 },
      (_, index) => `Paragraph ${index} continues the book with another spoken sentence.`
    ).join("\n\n");
    const input = {
      rawText,
      maxChars: 400,
      deferPersist: true,
      deferPlaybackChapters: true,
      openingFirst: true,
    } as const;
    const workerBuilt = await buildAndPersistFrozenScript("fallback-compare-worker", { ...input });
    expect(workerBuilt.openingCount).toBe(8);
    expect(workerBuilt.finishPack).toBeDefined();
    const workerFull = await workerBuilt.finishPack!;
    await workerBuilt.persist;

    setFrozenPrepWorkerDisabledForTests(true);
    try {
      const fallbackBuilt = await buildAndPersistFrozenScript("fallback-compare-yielding", {
        ...input,
      });
      expect(fallbackBuilt.openingCount).toBe(8);
      expect(fallbackBuilt.finishPack).toBeDefined();
      expect(fallbackBuilt.speakable).toBe(workerBuilt.speakable);
      expect(fallbackBuilt.sections.map((section) => section.text)).toEqual(
        workerBuilt.sections.map((section) => section.text)
      );
      const fallbackFull = await fallbackBuilt.finishPack!;
      await fallbackBuilt.persist;
      expect(fallbackFull.speakable).toBe(workerFull.speakable);
      expect(fallbackFull.sections).toEqual(workerFull.sections);
    } finally {
      setFrozenPrepWorkerDisabledForTests(false);
    }
  });

  it("reads env set after the shared prep worker was warmed", async () => {
    // The shared prep worker is long-lived, so a copy of `process.env`
    // taken at spawn would freeze the values it sees for packing
    // (`kokoroCpuSectionPlan` reads `KOKORO_CPU_SECTION_CHARS` in the
    // worker). Warm it first, then change the variable: the worker path
    // must pack exactly like the yielding main-thread path.
    const previousSectionChars = process.env.KOKORO_CPU_SECTION_CHARS;
    const previousRuntime = process.env.KOKORO_RUNTIME;
    const para = "A clause of academic prose continues without a heading. ";
    const rawText = Array.from({ length: 160 }, () => para.repeat(2)).join("\n\n");
    const input = {
      rawText,
      maxChars: 2000,
      packProvider: "arthur",
      deferPersist: true,
      deferPlaybackChapters: true,
    } as const;
    setFrozenPrepWorkerDisabledForTests(false);
    delete process.env.KOKORO_CPU_SECTION_CHARS;
    delete process.env.KOKORO_RUNTIME;
    try {
      await shutdownFrozenPrepWorker();
      await warmFrozenPrepWorker();
      process.env.KOKORO_CPU_SECTION_CHARS = "1200";

      const workerBuilt = await buildAndPersistFrozenScript(
        "prep-worker-env-after-warm",
        { ...input }
      );
      await workerBuilt.persist;
      const steady = workerBuilt.sections
        .slice(2)
        .map((section) => section.text.length);
      const steadyAvg =
        steady.reduce((sum, length) => sum + length, 0) / steady.length;
      expect(steadyAvg).toBeGreaterThan(900);

      setFrozenPrepWorkerDisabledForTests(true);
      const fallbackBuilt = await buildAndPersistFrozenScript(
        "prep-worker-env-after-warm-yielding",
        { ...input }
      );
      await fallbackBuilt.persist;
      expect(fallbackBuilt.speakable).toBe(workerBuilt.speakable);
      expect(workerBuilt.sections).toEqual(fallbackBuilt.sections);
    } finally {
      setFrozenPrepWorkerDisabledForTests(false);
      if (previousSectionChars === undefined) {
        delete process.env.KOKORO_CPU_SECTION_CHARS;
      } else {
        process.env.KOKORO_CPU_SECTION_CHARS = previousSectionChars;
      }
      if (previousRuntime === undefined) {
        delete process.env.KOKORO_RUNTIME;
      } else {
        process.env.KOKORO_RUNTIME = previousRuntime;
      }
    }
  }, 30_000);

  it("respawns the prep worker after shutdown for later books", async () => {
    await shutdownFrozenPrepWorker();
    const rawText = Array.from(
      { length: 20 },
      (_, index) => `Paragraph ${index} continues the book with another spoken sentence.`
    ).join("\n\n");
    const first = await buildAndPersistFrozenScript("prep-worker-respawn-a", {
      rawText,
      maxChars: 400,
      deferPersist: true,
      deferPlaybackChapters: true,
    });
    expect(first.sections.length).toBeGreaterThan(0);
    await first.persist;
    // The respawned worker is reused, not respawned again per book.
    const second = await buildAndPersistFrozenScript("prep-worker-respawn-b", {
      rawText,
      maxChars: 400,
      deferPersist: true,
      deferPlaybackChapters: true,
      openingFirst: true,
    });
    expect(second.sections.map((section) => section.text)).toEqual(
      first.sections.slice(0, second.sections.length).map((section) => section.text)
    );
    if (second.finishPack) await second.finishPack;
    await second.persist;
  });

  it("returns packed sections before sections.json is stored when persist is deferred", async () => {
    const jobId = "defer-persist-section0";
    const rawText = "Opening words introduce the first part. ".repeat(40);
    const built = await buildAndPersistFrozenScript(jobId, {
      rawText,
      maxChars: 800,
      deferPersist: true,
      deferPlaybackChapters: true,
    });
    expect(built.sections.length).toBeGreaterThan(0);
    expect(built.persist).toBeDefined();
    await built.persist;
    expect(await fileExists(`audiobooks/${jobId}/sections.json`)).toBe(true);
  });

  it("holds a deferred persist failure until the caller reads it", async () => {
    const jobId = "defer-persist-reject";
    const rawText = "Opening words introduce the first part. ".repeat(40);
    const storage = await import("@/lib/storage");
    const original = storage.uploadFile;
    const upload = vi.spyOn(storage, "uploadFile").mockImplementation(async (prefix, name, data, contentType) => {
      if (name === "sections.json") throw new Error("sections upload failed");
      return original(prefix, name, data, contentType);
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const built = await buildAndPersistFrozenScript(jobId, {
        rawText,
        maxChars: 800,
        deferPersist: true,
        deferPlaybackChapters: true,
      });
      await built.persist;
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      expect(built.persistError?.()).toBeInstanceOf(Error);
      expect(String(built.persistError?.())).toContain("sections upload failed");
    } finally {
      process.off("unhandledRejection", onUnhandled);
      upload.mockRestore();
    }
  });

  it("stores sections.json before the chapter anchor finishes", async () => {
    const jobId = "anchor-after-sections";
    const rawText = ["Part One", "Opening words introduce the first part. ".repeat(30),
      "Early Days", "The early days continue the story. ".repeat(30),
      "Part Two", "The second part concludes the story. ".repeat(30)].join("\n\n");
    const chapter = (title: string, level: number) => ({
      index: 0, title, level, charStart: rawText.indexOf(title), charEnd: rawText.length, match: title,
    });
    const doc = { version: 1, source: "pdf-outline", chapters: [
      { ...chapter("Part One", 1), children: [chapter("Early Days", 2)] }, chapter("Part Two", 1),
    ] };
    await uploadFile("pdfs/anchor-after", "chapters.json", Buffer.from(JSON.stringify(doc)), "application/json");
    let releaseAnchor: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseAnchor = resolve;
    });
    setChapterAnchorPauseForTests(() => gate);
    try {
    const built = await buildAndPersistFrozenScript(jobId, {
      rawText, maxChars: 800, pdfStoragePath: "pdfs/anchor-after/content.txt",
    });
    expect(await fileExists(playbackChaptersPath(jobId))).toBe(false);
    releaseAnchor();
    setChapterAnchorPauseForTests(null);
    await playbackChapterAnchor(jobId);
    const stored = JSON.parse((await downloadFile(playbackChaptersPath(jobId))).toString("utf8")) as {
      chapters: Array<{ title: string; charStart: number; children?: Array<{ title: string; charStart: number }> }>;
    };
    const anchored = anchorChapterTree(doc.chapters, built.speakable);
    expect(stored.chapters.map((chapter) => chapter.title)).toEqual(anchored.map((chapter) => chapter.title));
    expect(stored.chapters.map((chapter) => chapter.charStart)).toEqual(
      anchored.map((chapter) => chapter.charStart)
    );
    expect(stored.chapters[0]?.children?.[0]?.charStart).toBe(anchored[0]?.children?.[0]?.charStart);
    } finally {
      setChapterAnchorPauseForTests(null);
    }
  });

  it("starts the chapter walk again after a restart drops the in-memory promise", async () => {
    const jobId = "anchor-after-restart";
    const rawText = ["Part One", "Opening words introduce the first part. ".repeat(30),
      "Early Days", "The early days continue the story. ".repeat(30),
      "Part Two", "The second part concludes the story. ".repeat(30)].join("\n\n");
    const chapter = (title: string, level: number) => ({
      index: 0, title, level, charStart: rawText.indexOf(title), charEnd: rawText.length, match: title,
    });
    const doc = { version: 1, source: "pdf-outline", chapters: [
      { ...chapter("Part One", 1), children: [chapter("Early Days", 2)] }, chapter("Part Two", 1),
    ] };
    await uploadFile("pdfs/anchor-restart", "chapters.json", Buffer.from(JSON.stringify(doc)), "application/json");
    let releaseAnchor: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseAnchor = resolve;
    });
    setChapterAnchorPauseForTests(() => gate);
    const input = {
      rawText, maxChars: 800, pdfStoragePath: "pdfs/anchor-restart/content.txt",
    };
    try {
      const built = await buildAndPersistFrozenScript(jobId, input);
      expect(await fileExists(playbackChaptersPath(jobId))).toBe(false);
      dropPlaybackChapterWalkForTests(jobId);
      setChapterAnchorPauseForTests(null);
      const loaded = await loadOrBuildFrozenScript(jobId, input);
      expect(loaded.rebuilt).toBe(false);
      await playbackChapterAnchor(jobId);
      const stored = JSON.parse((await downloadFile(playbackChaptersPath(jobId))).toString("utf8")) as {
        chapters: Array<{ title: string; charStart: number; children?: Array<{ title: string; charStart: number }> }>;
      };
      const anchored = anchorChapterTree(doc.chapters, built.speakable);
      expect(stored.chapters.map((row) => row.title)).toEqual(anchored.map((row) => row.title));
      expect(stored.chapters[0]?.children?.[0]?.charStart).toBe(anchored[0]?.children?.[0]?.charStart);
    } finally {
      releaseAnchor();
      setChapterAnchorPauseForTests(null);
      dropPlaybackChapterWalkForTests(jobId);
    }
  });

  it("reuses sections.json instead of re-splitting when the cleaner would change", async () => {
    const jobId = "ffffffff-0000-4000-8000-000000000001";
    const original = [
      "Chapter 1",
      "Frozen opening paragraph that must keep its index. ".repeat(20),
      "Chapter 2",
      "Second frozen chapter stays on index 1. ".repeat(20),
    ].join("\n\n");
    const first = buildFrozenScript({
      rawText: original,
      maxChars: 800,
    });
    expect(first.sections.length).toBeGreaterThan(1);
    await persistFrozenScript(jobId, first);

    const mutated = buildFrozenScript({
      rawText: "A totally different book that would pack into one blob. ".repeat(80),
      maxChars: 200,
    });
    expect(mutated.sections.map((s) => s.text)).not.toEqual(
      first.sections.map((s) => s.text)
    );

    const loaded = await loadOrBuildFrozenScript(jobId, {
      rawText: "A totally different book that would pack into one blob. ".repeat(80),
      maxChars: 200,
    });
    expect(loaded.rebuilt).toBe(false);
    expect(loaded.sections.map((s) => s.text)).toEqual(
      first.sections.map((s) => s.text)
    );
    expect(loaded.sections[0]!.text).toContain("Frozen opening paragraph");
  });

  it("freezes the cleaned speakable without cue tags and does not rebuild later ticks", async () => {
    const jobId = "ffffffff-0000-4000-8000-000000000002";
    const chapter1 =
      "Chapter 1\n\nShe whispered UNIQUEONE softly near the quay. " +
      "The tide turned along the stones while evening settled in. ".repeat(40);
    const chapter2 =
      "Chapter 2\n\nHe sighed UNIQUETWO and looked away across the dark water. " +
      "Night held its breath over the river until dawn. ".repeat(40);
    const rawText = `${chapter1}\n\n${chapter2}`;

    const first = await loadOrBuildFrozenScript(jobId, {
      rawText,
      maxChars: 800,
    });
    expect(first.rebuilt).toBe(true);
    expect(first.speakable).not.toMatch(/\[[^\]]+\]/);
    expect(first.sections.length).toBeGreaterThan(1);
    expect(first.sections.every((s) => !/\[[^\]]+\]/.test(s.text))).toBe(true);
    expect(first.sections.some((s) => s.text.includes("UNIQUEONE"))).toBe(
      true
    );
    expect(first.sections.some((s) => s.text.includes("UNIQUETWO"))).toBe(
      true
    );

    const second = await loadOrBuildFrozenScript(jobId, {
      rawText: "A different book. ".repeat(40),
      maxChars: 200,
    });
    expect(second.rebuilt).toBe(false);
    expect(second.speakable).toBe(first.speakable);
  });

  it("caps section 0 when evenFanout is unset", () => {
    const packed = buildFrozenScript({
      rawText: midSizeProseBook(),
      maxChars: FISH_TARGET_CHARS,
      hardMaxChars: FISH_HARD_MAX_CHARS,
      firstSectionMaxChars: FIRST_SECTION_CHARS,
    });
    expect(packed.sections[0]!.text.length).toBeLessThanOrEqual(
      FIRST_SECTION_CHARS + 80
    );
  });

  it("evenFanout still caps section 0 so the first audio is short", () => {
    const packed = buildFrozenScript({
      rawText: midSizeProseBook(),
      maxChars: FISH_TARGET_CHARS,
      hardMaxChars: FISH_HARD_MAX_CHARS,
      firstSectionMaxChars: FIRST_SECTION_CHARS,
      evenFanout: 5,
    });
    const lengths = packed.sections.map((s) => s.text.length);
    const first = lengths[0]!;
    const max = Math.max(...lengths);
    const target = evenTakehomeTargetChars(packed.speakable.length, 5);

    expect(first).toBeGreaterThan(FIRST_SECTION_CHARS - 150);
    expect(first).toBeLessThan(FIRST_SECTION_CHARS + 120);
    expect(max).toBeGreaterThan(first * 2);
    expect(Math.abs(max - target)).toBeLessThan(target * 0.35);
    expect(max).toBeLessThanOrEqual(FISH_HARD_MAX_CHARS);
  });

  it("never lets evenFanout raise a caller's section ceiling", () => {
    // `job 12534aaa` (2026-11-06): the clone path asked for 2,000-char
    // sections, but it also passed evenFanout, and even packing sized the
    // sections from the book length and **ignored maxChars**. 16,990 chars at
    // fanout 4 became target=4248 and four ~4.2k sections, which is what let a
    // single GPU row drift away from the reference for four minutes.
    const rawText = midSizeProseBook();
    const evenTarget = evenTakehomeTargetChars(rawText.length, 4);
    expect(evenTarget).toBeGreaterThan(2_000);
    const packed = buildFrozenScript({
      rawText,
      maxChars: 2_000,
      // The clone path also pins the hard max to the same width.
      hardMaxChars: 2_000,
      firstSectionMaxChars: FIRST_SECTION_CHARS,
      evenFanout: 4,
    });
    const bodyMax = Math.max(
      ...packed.sections.slice(1).map((s) => s.text.length)
    );
    expect(bodyMax).toBeLessThanOrEqual(2_000);
    expect(bodyMax).toBeLessThan(evenTarget);
  });

  it("logs pack summary with evenFanout, counts, first, and max", async () => {
    const jobId = "ffffffff-0000-4000-8000-000000000003";
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const packed = await buildAndPersistFrozenScript(jobId, {
        rawText: midSizeProseBook(),
        maxChars: FISH_TARGET_CHARS,
        hardMaxChars: FISH_HARD_MAX_CHARS,
        firstSectionMaxChars: FIRST_SECTION_CHARS,
        evenFanout: 5,
      });
      const first = packed.sections[0]!.text.length;
      const max = Math.max(...packed.sections.map((s) => s.text.length));
      const target = evenTakehomeTargetChars(packed.speakable.length, 5);
      const line = log.mock.calls
        .map((c) => String(c[0]))
        .find((s) => s.includes("evenFanout="));
      expect(line).toBeTruthy();
      expect(line).toContain("evenFanout=5");
      expect(line).toContain(`sections=${packed.sections.length}`);
      expect(line).toContain(`target=${target}`);
      expect(line).toContain(`first=${first}`);
      expect(line).toContain(`max=${max}`);
    } finally {
      log.mockRestore();
    }
  });

  it("freezes the deterministic clean even when a stale listen-prep record exists", async () => {
    const uploadId = "freeze-running-clean";
    const jobId = "ffffffff-0000-4000-8000-000000000004";
    const junk = "*** START OF THE PROJECT GUTENBERG EBOOK TEST ***";
    const prose = "She walked to the quay and closed the ledger before dawn.";
    const rawText = `${junk}\n${prose}\n`;
    // A record an older deploy left behind is inert: nothing reads it.
    await uploadFile(
      `pdfs/${uploadId}`,
      "listen-prep.json",
      Buffer.from(
        JSON.stringify({
          status: "running",
          sourceHash: createHash("sha256").update(rawText, "utf8").digest("hex"),
          startedAt: Date.now(),
          attempts: 1,
        }),
        "utf8"
      ),
      "application/json"
    );
    const started = Date.now();
    const packed = await buildAndPersistFrozenScript(jobId, {
      rawText,
      maxChars: 800,
      pdfStoragePath: `pdfs/${uploadId}/content.txt`,
    });
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(packed.speakable).toContain(prose);
    expect(packed.speakable).not.toContain("GUTENBERG");
    expect(packed.sections.some((section) => section.text.includes("GUTENBERG"))).toBe(
      false
    );
  });

  it("freezes from the deterministic pre-pass when nothing is stored", async () => {
    const uploadId = "freeze-no-clean";
    const jobId = "ffffffff-0000-4000-8000-000000000007";
    const junk = "*** START OF THE PROJECT GUTENBERG EBOOK TEST ***";
    const prose = "She walked to the quay and closed the ledger before dawn.";
    const started = Date.now();
    const packed = await buildAndPersistFrozenScript(jobId, {
      rawText: `${junk}\n${prose}\n`,
      maxChars: 800,
      pdfStoragePath: `pdfs/${uploadId}/content.txt`,
    });
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(packed.speakable).toContain(prose);
    expect(packed.speakable).not.toContain("GUTENBERG");
  });

  it("ignores a stored cleaned file and packs the source itself", async () => {
    const uploadId = "freeze-stored-clean";
    const jobId = "ffffffff-0000-4000-8000-000000000008";
    const prose = "She walked to the quay and closed the ledger before dawn.";
    const rawText = `She kept the letter in the drawer beside the window.\n${prose}\n`;
    // A cleaned copy left by the removed cleanup pass used to be preferred
    // over the source. The script now comes from the book's own text, so a
    // line that copy dropped is still spoken.
    await uploadFile(
      `pdfs/${uploadId}`,
      "listen-cleaned.txt",
      Buffer.from(`${prose}\n`, "utf8"),
      "text/plain"
    );
    const packed = await buildAndPersistFrozenScript(jobId, {
      rawText,
      maxChars: 800,
      pdfStoragePath: `pdfs/${uploadId}/content.txt`,
    });
    expect(packed.speakable).toContain(prose);
    expect(packed.speakable).toContain("She kept the letter in the drawer");
  });

  it("freezes an empty book without a model pass", async () => {
    const uploadId = "freeze-empty";
    const jobId = "ffffffff-0000-4000-8000-000000000006";
    const packed = await buildAndPersistFrozenScript(jobId, {
      rawText: "   \n",
      maxChars: 800,
      pdfStoragePath: `pdfs/${uploadId}/content.txt`,
    });
    expect(packed.speakable.trim()).toBe("");
  });

  it("freezes from the deterministic pre-pass when no cleaned file is stored", async () => {
    const uploadId = "freeze-no-clean";
    const jobId = "ffffffff-0000-4000-8000-000000000007";
    const junk = "*** START OF THE PROJECT GUTENBERG EBOOK TEST ***";
    const prose = "She walked to the quay and closed the ledger before dawn.";
    const started = Date.now();
    const packed = await buildAndPersistFrozenScript(jobId, {
      rawText: `${junk}\n${prose}\n`,
      maxChars: 800,
      pdfStoragePath: `pdfs/${uploadId}/content.txt`,
    });
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(packed.speakable).toContain(prose);
    expect(packed.speakable).not.toContain("GUTENBERG");
  });

  it("freezes an empty book without a model pass", async () => {
    const uploadId = "freeze-empty";
    const jobId = "ffffffff-0000-4000-8000-000000000006";
    const packed = await buildAndPersistFrozenScript(jobId, {
      rawText: "   \n",
      maxChars: 800,
      pdfStoragePath: `pdfs/${uploadId}/content.txt`,
    });
    expect(packed.speakable.trim()).toBe("");
  });

  it("never makes a network call while freezing, even with an OpenRouter key set", async () => {
    const previousKey = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = "sk-or-test";
    // The freeze path has no model and no listener-prep. Any fetch at all
    // would be a regression, so the mock fails the test the moment it runs.
    const stuck = vi.fn<typeof fetch>(() => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", stuck);
    const uploadId = "freeze-key-no-wait";
    const jobId = "ffffffff-0000-4000-8000-000000000009";
    const prose = "She walked to the quay and closed the ledger before dawn.";
    try {
      const packed = await Promise.race([
        buildAndPersistFrozenScript(jobId, {
          rawText: `${prose}\n`,
          maxChars: 800,
          pdfStoragePath: `pdfs/${uploadId}/content.txt`,
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("freeze waited on a network call")), 1_500)
        ),
      ]);
      expect(packed.speakable).toContain(prose);
      expect(packed.sections.length).toBeGreaterThan(0);
      expect(stuck).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      if (previousKey === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = previousKey;
    }
  });

  it("packs with caller fit functions on the yielding path", async () => {
    const rawText = Array.from(
      { length: 60 },
      (_, index) => `Paragraph ${index} continues the book with another spoken sentence.`
    ).join("\n\n");
    const plainFits = {
      fitSecondSection: (openingChars: number) => Math.max(200, 800 - openingChars),
      fitThirdSection: (openingChars: number, secondChars: number) =>
        Math.max(200, 1200 - openingChars - secondChars),
      fitNextSection: (priorChars: number[]) =>
        Math.max(200, 1600 - priorChars.reduce((sum, n) => sum + n, 0)),
    };
    let secondCalls = 0;
    let thirdCalls = 0;
    let nextCalls = 0;
    const built = await buildAndPersistFrozenScript("fit-functions-pack", {
      rawText,
      maxChars: 400,
      secondSectionMaxChars: 400,
      thirdSectionMaxChars: 400,
      deferPersist: true,
      deferPlaybackChapters: true,
      openingFirst: true,
      fitSecondSection: (openingChars) => {
        secondCalls += 1;
        return plainFits.fitSecondSection(openingChars);
      },
      fitThirdSection: (openingChars, secondChars) => {
        thirdCalls += 1;
        return plainFits.fitThirdSection(openingChars, secondChars);
      },
      fitNextSection: (priorChars) => {
        nextCalls += 1;
        return plainFits.fitNextSection(priorChars);
      },
    });
    expect(secondCalls).toBeGreaterThan(0);
    expect(thirdCalls).toBeGreaterThan(0);
    expect(nextCalls).toBeGreaterThan(0);
    const full = await built.finishPack!;
    await built.persist;
    expect(full.sections.length).toBeGreaterThan(built.sections.length);
    expect(full.speakable).toBe(built.speakable);
    expect(built.sections.map((section) => section.text)).toEqual(
      full.sections.slice(0, built.sections.length).map((section) => section.text)
    );
  });

  it("keeps the loop turning through a 1M-char book and returns the opening first", async () => {
    const para =
      "The harbour bell rang over the water while the crews hauled the nets ashore and the gulls cried above the masts. ";
    let rawText = "";
    for (let chapter = 1; rawText.length < 1_020_000; chapter++) {
      rawText += `Chapter ${chapter}\n\n${Array.from({ length: 10 }, () => para.repeat(6)).join("\n\n")}\n\n`;
    }
    expect(rawText.length).toBeGreaterThanOrEqual(1_000_000);
    let last = performance.now();
    let maxStall = 0;
    let beats = 0;
    const heartbeat = setInterval(() => {
      const now = performance.now();
      maxStall = Math.max(maxStall, now - last - 10);
      last = now;
      beats += 1;
    }, 10);
    try {
      const t0 = performance.now();
      const built = await buildAndPersistFrozenScript("opening-big-book", {
        rawText,
        maxChars: 2500,
        deferPersist: true,
        deferPlaybackChapters: true,
        openingFirst: true,
        packProvider: "omnivoice",
      });
      const openingMs = performance.now() - t0;
      const stallAtOpening = maxStall;
      expect(built.finishPack).toBeDefined();
      // Structural windowed prep: the opening is all of window 0
      // (~20,000 words), not the old fixed 8-section prefix.
      expect(built.sections.length).toBeGreaterThan(8);
      const full = await built.finishPack!;
      await built.persist;
      const totalMs = performance.now() - t0;
      expect(full.sections.length).toBeGreaterThan(built.sections.length);
      expect(full.sections.slice(0, built.sections.length)).toEqual(built.sections);
      // The loop kept turning for the whole prep: the longest stall is well
      // under the measured prep time, on any machine speed.
      expect(beats).toBeGreaterThan(10);
      expect(stallAtOpening).toBeLessThan(openingMs * 0.5);
      expect(maxStall).toBeLessThan(totalMs * 0.5);
    } finally {
      clearInterval(heartbeat);
    }
  }, 180_000);

  it("opens with window 0 on a multi-window book and keeps it identical in the full pack", async () => {
    const rawText = windowedTestBook();
    const input = {
      rawText,
      maxChars: 250,
      // A small window stands in for the 20,000-word production window.
      prepWindowWords: 300,
      deferPersist: true,
      deferPlaybackChapters: true,
      openingFirst: true,
    } as const;
    const built = await buildAndPersistFrozenScript("windowed-opening", { ...input });
    expect(built.finishPack).toBeDefined();
    // All of window 0, not the legacy fixed 8-section opening prefix.
    expect(built.sections.length).toBeGreaterThan(8);
    expect(built.openingCount).toBe(built.sections.length);
    expect(built.sections.map((s) => s.index)).toEqual(
      built.sections.map((_, i) => i)
    );

    const full = await built.finishPack!;
    await built.persist;
    // Window 0's sections are byte-identical in the full result.
    expect(full.sections.slice(0, built.sections.length)).toEqual(built.sections);
    expect(full.sections.map((s) => s.index)).toEqual(
      full.sections.map((_, i) => i)
    );
    const stored = JSON.parse(
      (await downloadFile(`audiobooks/windowed-opening/sections.json`)).toString("utf8")
    ) as unknown[];
    expect(stored).toHaveLength(full.sections.length);

    // Seams drop and duplicate nothing: the windowed word sequence is
    // the single-pass word sequence, in speakable and in sections.
    const single = await buildAndPersistFrozenScript("windowed-single-pass", {
      rawText,
      maxChars: 250,
    });
    expect(wordsOf(full.speakable)).toEqual(wordsOf(single.speakable));
    expect(wordsOf(full.sections.map((s) => s.text).join("\n\n"))).toEqual(
      wordsOf(single.sections.map((s) => s.text).join("\n\n"))
    );

    // Chapter numbering continues across windows: one index per chapter
    // title, in book order, whether the heading opened a section or
    // landed inside one as a mark.
    const chapterByTitle = new Map<string, number>();
    for (const section of full.sections) {
      if (section.chapterTitle && !chapterByTitle.has(section.chapterTitle)) {
        chapterByTitle.set(section.chapterTitle, section.chapterIndex);
      }
      for (const mark of section.chapterMarks ?? []) {
        if (!chapterByTitle.has(mark.title)) {
          chapterByTitle.set(mark.title, mark.chapterIndex);
        }
      }
    }
    expect([...chapterByTitle.entries()].sort((a, b) => a[1] - b[1]).map(([t]) => t)).toEqual([
      "Chapter 1",
      "Chapter 2",
      "Chapter 3",
    ]);
    const indexes = full.sections.map((s) => s.chapterIndex);
    expect(indexes).toEqual([...indexes].sort((a, b) => a - b));
  });

  it("produces the same windowed pack and timing logs on the yielding fallback as on the worker", async () => {
    const rawText = windowedTestBook();
    const input = {
      rawText,
      maxChars: 250,
      prepWindowWords: 300,
      deferPersist: true,
      deferPlaybackChapters: true,
      openingFirst: true,
    } as const;
    const workerBuilt = await buildAndPersistFrozenScript("windowed-parity-worker", {
      ...input,
    });
    const workerFull = await workerBuilt.finishPack!;
    await workerBuilt.persist;

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    setFrozenPrepWorkerDisabledForTests(true);
    try {
      const fallbackBuilt = await buildAndPersistFrozenScript(
        "windowed-parity-yielding",
        { ...input }
      );
      expect(fallbackBuilt.finishPack).toBeDefined();
      expect(fallbackBuilt.sections.length).toBeGreaterThan(8);
      const fallbackFull = await fallbackBuilt.finishPack!;
      await fallbackBuilt.persist;
      expect(fallbackFull.speakable).toBe(workerFull.speakable);
      expect(fallbackFull.sections).toEqual(workerFull.sections);
      expect(fallbackBuilt.sections).toEqual(
        workerBuilt.sections
      );
      const lines = log.mock.calls.map((c) => String(c[0]));
      const windowLine = lines.find((line) =>
        line.includes("[Job windowed-parity-yielding] prep window=0/")
      );
      expect(windowLine).toBeTruthy();
      expect(windowLine).toMatch(/words=\d+ total_ms=\d+ chap_ms=\d+ clean_ms=\d+/);
    } finally {
      setFrozenPrepWorkerDisabledForTests(false);
      log.mockRestore();
    }
  });

  it("keeps the legacy 8-section opening for a book inside one window", async () => {
    const rawText = Array.from(
      { length: 60 },
      (_, index) => `Paragraph ${index} continues the book with another spoken sentence.`
    ).join("\n\n");
    const built = await buildAndPersistFrozenScript("windowed-short-book", {
      rawText,
      maxChars: 400,
      prepWindowWords: 20_000,
      deferPersist: true,
      deferPlaybackChapters: true,
      openingFirst: true,
    });
    expect(built.openingCount).toBe(8);
    expect(built.sections).toHaveLength(8);
    const full = await built.finishPack!;
    await built.persist;
    expect(full.sections.slice(0, 8).map((s) => s.text)).toEqual(
      built.sections.map((s) => s.text)
    );
  });

  it("packs Kokoro sections from the caller's plan, not the executor env", () => {
    const para = "A clause of academic prose continues without a facetious heading. ";
    const rawText = Array.from({ length: 120 }, () => para.repeat(3)).join("\n\n");
    const plan = {
      maxChars: 700, firstSectionMaxChars: 400, secondSectionMaxChars: 550,
      thirdSectionMaxChars: 700, minSectionChars: 700,
    };
    const previousRuntime = process.env.KOKORO_RUNTIME;
    const previousSectionChars = process.env.KOKORO_CPU_SECTION_CHARS;
    delete process.env.KOKORO_CPU_SECTION_CHARS;
    try {
      const input = {
        rawText, maxChars: 2000, packProvider: "arthur", kokoroSectionPlan: plan,
      } as const;
      process.env.KOKORO_RUNTIME = "onnx";
      const onnxBuilt = buildFrozenScript({ ...input });
      delete process.env.KOKORO_RUNTIME;
      const torchBuilt = buildFrozenScript({ ...input });
      expect(torchBuilt.sections.map((s) => s.text)).toEqual(onnxBuilt.sections.map((s) => s.text));
      // The 700 plan really packed (past the 350 ONNX env target).
      expect(Math.max(...onnxBuilt.sections.map((s) => s.text.length))).toBeGreaterThan(400);
    } finally {
      if (previousRuntime === undefined) delete process.env.KOKORO_RUNTIME;
      else process.env.KOKORO_RUNTIME = previousRuntime;
      if (previousSectionChars === undefined) delete process.env.KOKORO_CPU_SECTION_CHARS;
      else process.env.KOKORO_CPU_SECTION_CHARS = previousSectionChars;
    }
  });
});
