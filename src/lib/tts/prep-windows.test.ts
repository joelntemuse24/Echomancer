import { describe, expect, it } from "vitest";
import type { ChaptersDocument } from "@/lib/book-chapters";
import { prepWindow } from "@/lib/tts/frozen-pack";
import {
  PREP_WINDOW_WORDS,
  assembleWindowedResults,
  countWordsInText,
  sliceChaptersForWindow,
  splitRawTextIntoWindows,
  type PrepWindow,
} from "@/lib/tts/prep-windows";

function words(count: number, start = 0): string {
  return Array.from({ length: count }, (_, i) => `w${start + i}`).join(" ");
}

/** `count` paragraphs, each `wordsPerPara` words and two sentences. */
function bookParagraphs(count: number, wordsPerPara: number): string[] {
  return Array.from({ length: count }, (_, para) => {
    const half = Math.floor(wordsPerPara / 2);
    const first = words(half, para * wordsPerPara);
    const second = words(wordsPerPara - half, para * wordsPerPara + half);
    return `${first} grows louder. ${second} settles down.`;
  });
}

describe("splitRawTextIntoWindows", () => {
  it("exports the measured 20,000-word window", () => {
    expect(PREP_WINDOW_WORDS).toBe(20_000);
  });

  it("returns one whole-text window for a short book", () => {
    const rawText = bookParagraphs(3, 10).join("\n\n");
    expect(splitRawTextIntoWindows(rawText, 100)).toEqual([
      { text: rawText, startOffset: 0, endOffset: rawText.length, windowIndex: 0 },
    ]);
    // Exactly at the target is still one window.
    const exact = words(100);
    expect(splitRawTextIntoWindows(exact, 100)).toEqual([
      { text: exact, startOffset: 0, endOffset: exact.length, windowIndex: 0 },
    ]);
    expect(splitRawTextIntoWindows("", 100)).toEqual([
      { text: "", startOffset: 0, endOffset: 0, windowIndex: 0 },
    ]);
  });

  it("splits only on paragraph boundaries and preserves exact offsets", () => {
    const paragraphs = bookParagraphs(8, 10);
    const rawText = paragraphs.join("\n\n");
    const windows = splitRawTextIntoWindows(rawText, 25);

    // Partition: contiguous, covering, and slices reproduce the windows.
    expect(windows.map((w) => w.text).join("")).toBe(rawText);
    expect(windows[0]!.startOffset).toBe(0);
    expect(windows[windows.length - 1]!.endOffset).toBe(rawText.length);
    windows.forEach((window, index) => {
      expect(window.windowIndex).toBe(index);
      expect(rawText.slice(window.startOffset, window.endOffset)).toBe(window.text);
      expect(countWordsInText(window.text)).toBeLessThanOrEqual(25);
      if (index > 0) expect(window.startOffset).toBe(windows[index - 1]!.endOffset);
    });

    // Every boundary is a paragraph start: the previous window ends with
    // the blank-line separator, and no paragraph straddles two windows.
    for (const window of windows.slice(1)) {
      const at = window.startOffset;
      expect(rawText.slice(at - 2, at)).toBe("\n\n");
    }
    let cursor = 0;
    for (const paragraph of paragraphs) {
      const paraStart = rawText.indexOf(paragraph, cursor);
      const paraEnd = paraStart + paragraph.length;
      const owner = windows.find(
        (w) => paraStart >= w.startOffset && paraEnd <= w.endOffset
      );
      expect(owner).toBeDefined();
      cursor = paraEnd;
    }
    // Sentences are intact too: each sentence sits inside one window.
    for (const paragraph of paragraphs) {
      for (const sentence of paragraph.split(". ")) {
        const at = rawText.indexOf(sentence);
        const owner = windows.find(
          (w) => at >= w.startOffset && at + sentence.length <= w.endOffset
        );
        expect(owner).toBeDefined();
      }
    }
  });

  it("never splits an oversized paragraph", () => {
    const huge = `${words(60)} ends here. ${words(60, 100)} ends there.`;
    const rawText = [bookParagraphs(1, 5)[0]!, huge, bookParagraphs(1, 5)[0]!].join("\n\n");
    const windows = splitRawTextIntoWindows(rawText, 20);
    const hugeWindow = windows.find((w) => w.text.includes(huge));
    expect(hugeWindow).toBeDefined();
    expect(countWordsInText(hugeWindow!.text)).toBeGreaterThan(20);
    // Boundaries still land on paragraph starts around it.
    const hugeAt = rawText.indexOf(huge);
    expect(hugeWindow!.startOffset).toBe(hugeAt);
    expect(rawText.slice(hugeWindow!.endOffset - 2, hugeWindow!.endOffset)).toBe("\n\n");
  });

  it("handles CRLF and spaced blank lines with exact offsets", () => {
    const rawText = `${words(10)}\r\n\r\n${words(10, 20)}\n \n${words(10, 40)}`;
    const windows = splitRawTextIntoWindows(rawText, 15);
    expect(windows.length).toBeGreaterThan(1);
    expect(windows.map((w) => w.text).join("")).toBe(rawText);
    for (const window of windows) {
      expect(rawText.slice(window.startOffset, window.endOffset)).toBe(window.text);
    }
  });
});

describe("sliceChaptersForWindow", () => {
  it("filters, rebases, clamps, and promotes children", () => {
    const rawText = [
      "Part One",
      words(30),
      "Chapter One",
      words(30, 100),
      "Chapter Two",
      words(30, 200),
    ].join("\n\n");
    const at = (title: string) => rawText.indexOf(title);
    const doc: ChaptersDocument = {
      version: 1,
      source: "pdf-outline",
      chapters: [
        {
          index: 0,
          title: "Part One",
          level: 1,
          charStart: at("Part One"),
          charEnd: rawText.length,
          match: "Part One",
          children: [
            {
              index: 1,
              title: "Chapter One",
              level: 2,
              charStart: at("Chapter One"),
              charEnd: at("Chapter Two"),
              match: "Chapter One",
            },
            {
              index: 2,
              title: "Chapter Two",
              level: 2,
              charStart: at("Chapter Two"),
              charEnd: rawText.length,
              match: "Chapter Two",
            },
          ],
        },
      ],
    };
    const window: PrepWindow = {
      text: rawText.slice(at("Chapter One")),
      startOffset: at("Chapter One"),
      endOffset: rawText.length,
      windowIndex: 1,
    };
    const sliced = sliceChaptersForWindow(doc, window);
    expect(sliced?.source).toBe("pdf-outline");
    // The Part starts before the window, so its children are promoted
    // and rebased; Chapter One now starts the window.
    expect(sliced?.chapters.map((c) => c.title)).toEqual(["Chapter One", "Chapter Two"]);
    expect(sliced?.chapters[0]!.charStart).toBe(0);
    expect(sliced?.chapters[0]!.charEnd).toBe(at("Chapter Two") - at("Chapter One"));
    expect(sliced?.chapters[1]!.charEnd).toBe(window.text.length);
    expect(sliced?.chapters.map((c) => c.index)).toEqual([0, 1]);

    const firstWindow: PrepWindow = {
      text: rawText.slice(0, at("Chapter Two")),
      startOffset: 0,
      endOffset: at("Chapter Two"),
      windowIndex: 0,
    };
    const first = sliceChaptersForWindow(doc, firstWindow);
    expect(first?.chapters).toHaveLength(1);
    expect(first?.chapters[0]!.children?.map((c) => c.title)).toEqual(["Chapter One"]);
    expect(first?.chapters[0]!.charEnd).toBe(firstWindow.text.length);
  });
});

describe("prepWindow", () => {
  const prose = (count: number) =>
    Array.from({ length: count }, (_, i) => `Sentence number ${i} carries the story onward.`).join("\n\n");

  it("strips front matter on window 0 only", () => {
    const notice = "All rights reserved. Printed in Canada.";
    const text = `${notice}\n\nChapter 1\n\n${prose(6)}`;
    const window: PrepWindow = { text, startOffset: 0, endOffset: text.length, windowIndex: 0 };
    const first = prepWindow(window, {
      loadedChapters: null,
      packInput: { maxChars: 400 },
      isFirstWindow: true,
      priorHadContent: false,
    });
    expect(first.speakable).not.toContain("All rights reserved");
    expect(first.timings.frontMatterMs).toBeGreaterThanOrEqual(0);

    const laterWindow: PrepWindow = { ...window, windowIndex: 1 };
    const later = prepWindow(laterWindow, {
      loadedChapters: null,
      packInput: { maxChars: 400 },
      isFirstWindow: false,
      priorHadContent: true,
    });
    expect(later.speakable).toContain("All rights reserved");
    expect(later.timings.frontMatterMs).toBe(0);
  });

  it("packs later windows at the steady target, not the opening ramp", () => {
    const text = prose(200);
    const window: PrepWindow = { text, startOffset: 0, endOffset: text.length, windowIndex: 1 };
    const packInput = { maxChars: 4_000, firstSectionMaxChars: 300 };
    const later = prepWindow(window, {
      loadedChapters: null,
      packInput,
      isFirstWindow: false,
      chapterNumberOffset: 0,
      priorHadContent: true,
    });
    expect(later.sections.length).toBeGreaterThan(1);
    // The opening cap would have closed this near 300 chars.
    expect(later.sections[0]!.text.length).toBeGreaterThan(1_500);

    const first = prepWindow(
      { ...window, windowIndex: 0 },
      { loadedChapters: null, packInput, isFirstWindow: true, priorHadContent: false }
    );
    expect(first.sections[0]!.text.length).toBeLessThanOrEqual(500);
  });

  it("continues chapter numbering across windows without restarting", () => {
    const chapterText = `Chapter 9\n\n${prose(8)}`;
    const window: PrepWindow = {
      text: chapterText,
      startOffset: 500,
      endOffset: 500 + chapterText.length,
      windowIndex: 1,
    };
    const opened = prepWindow(window, {
      loadedChapters: null,
      packInput: { maxChars: 400 },
      isFirstWindow: false,
      chapterNumberOffset: 2,
      priorHadContent: true,
    });
    // Window opens on a chapter heading: that heading is chapter 3.
    expect(opened.sections[0]!.joinKind).toBe("chapter");
    expect(opened.sections[0]!.chapterIndex).toBe(3);
    expect(opened.finalChapterIndex).toBeGreaterThanOrEqual(3);

    const midChapter = prepWindow(
      { text: prose(8), startOffset: 900, endOffset: 900 + prose(8).length, windowIndex: 2 },
      {
        loadedChapters: null,
        packInput: { maxChars: 400 },
        isFirstWindow: false,
        chapterNumberOffset: opened.finalChapterIndex,
        priorHadContent: opened.sections.length > 0,
      }
    );
    expect(midChapter.sections[0]!.chapterIndex).toBe(opened.finalChapterIndex);
  });

  it("starts chapter numbering at 0 when window 0 emitted no sections", () => {
    // Window 0 fully stripped by front-matter/TOC (empty after the
    // strip) emits no sections, so its finalChapterIndex stays 0 and
    // priorHadContent is false for window 1.
    const first = prepWindow(
      { text: "", startOffset: 0, endOffset: 0, windowIndex: 0 },
      {
        loadedChapters: null,
        packInput: { maxChars: 400 },
        isFirstWindow: true,
        chapterNumberOffset: 0,
        priorHadContent: false,
      }
    );
    expect(first.sections).toHaveLength(0);
    expect(first.finalChapterIndex).toBe(0);

    const chapterText = `Chapter 1\n\n${prose(8)}`;
    const second = prepWindow(
      {
        text: chapterText,
        startOffset: 0,
        endOffset: chapterText.length,
        windowIndex: 1,
      },
      {
        loadedChapters: null,
        packInput: { maxChars: 400 },
        isFirstWindow: false,
        chapterNumberOffset: first.finalChapterIndex,
        priorHadContent: first.sections.length > 0,
      }
    );
    expect(second.sections[0]!.joinKind).toBe("chapter");
    // No prior content: this heading is chapter 0, not chapter 1.
    expect(second.sections[0]!.chapterIndex).toBe(0);
    expect(second.appliedChapterOffset).toBe(0);
    for (const mark of second.sections[0]!.chapterMarks ?? []) {
      expect(mark.chapterIndex).toBe(0);
    }
  });

  it("records per-stage timings", () => {
    const text = prose(10);
    const result = prepWindow(
      { text, startOffset: 0, endOffset: text.length, windowIndex: 0 },
      { loadedChapters: null, packInput: { maxChars: 400 }, isFirstWindow: true, priorHadContent: false }
    );
    for (const key of [
      "chapMs",
      "cleanMs",
      "restoreMs",
      "speakableMs",
      "frontMatterMs",
      "unitsMs",
      "packMs",
      "totalMs",
    ] as const) {
      expect(result.timings[key]).toBeGreaterThanOrEqual(0);
    }
    expect(result.words).toBe(countWordsInText(text));
  });
});

describe("assembleWindowedResults", () => {
  it("renumbers sections contiguously and merges chapters without duplicates", () => {
    const rawText = [
      "Chapter 1",
      words(20),
      "Chapter 2",
      words(20, 100),
      "Chapter 3",
      words(20, 200),
    ].join("\n\n");
    const at = (title: string) => rawText.indexOf(title);
    const windows = splitRawTextIntoWindows(rawText, 25);
    expect(windows.length).toBeGreaterThan(1);

    const docFor = (window: PrepWindow): ChaptersDocument => ({
      version: 1,
      source: "heading-lines",
      chapters: (["Chapter 1", "Chapter 2", "Chapter 3"] as const)
        .filter((title) => {
          const start = at(title);
          return start >= window.startOffset && start < window.endOffset;
        })
        .map((title, i) => ({
          index: i,
          title,
          level: 1,
          charStart: at(title) - window.startOffset,
          charEnd: title === "Chapter 3" ? window.endOffset - window.startOffset : 10,
          match: title,
        })),
    });

    const slices = windows.map((window) => ({
      window,
      speakable: window.text,
      sections: [
        {
          index: 0,
          text: `Section in window ${window.windowIndex}.`,
          chapterIndex: window.windowIndex,
          chapterTitle: null,
          charStart: 0,
          charEnd: 10,
        },
      ],
      chaptersDoc: docFor(window),
    }));
    const assembled = assembleWindowedResults(slices, { rawLength: rawText.length });

    expect(assembled.sections.map((s) => s.index)).toEqual(
      slices.map((_, i) => i)
    );
    let cursor = 0;
    for (const section of assembled.sections) {
      expect(section.charStart).toBe(cursor);
      cursor = section.charEnd;
      expect(section.charEnd - section.charStart).toBe(section.text.length);
    }
    expect(assembled.speakable).toContain("Chapter 3");
    const titles = assembled.chaptersDoc.chapters.map((c) => c.title);
    expect(titles).toEqual(["Chapter 1", "Chapter 2", "Chapter 3"]);
    expect(assembled.chaptersDoc.chapters.map((c) => c.charStart)).toEqual([
      at("Chapter 1"),
      at("Chapter 2"),
      at("Chapter 3"),
    ]);
    expect(assembled.chaptersDoc.chapters.map((c) => c.index)).toEqual([0, 1, 2]);
  });
});
