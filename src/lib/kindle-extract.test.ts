import { describe, expect, it } from "vitest";
import { buildMobi6Fixture } from "@/lib/kindle-mobi-fixture";
import { extractKindle } from "@/lib/kindle-extract";

function prose(sentence: string, times = 8): string {
  return Array.from({ length: times }, () => sentence).join(" ");
}

const chapters = [
  {
    title: "Chapter One",
    body: prose("The lamps were lit along the quay and the tide was turning before midnight."),
  },
  {
    title: "Chapter Two",
    body: prose("Night settled over the harbour and the boats were still for a long while."),
  },
  {
    title: "Chapter Three",
    body: prose("The return brought the boat back into the harbour before the morning came."),
  },
];

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

describe("extractKindle printed TOC", () => {
  it("skips the printed Table of Contents in a MOBI6 book and keeps the prose", async () => {
    // The fixture prints a "Table of Contents" heading over one
    // `<p><a filepos="…">` entry per chapter, in its own pagebreak section.
    const extracted = await extractKindle(buildMobi6Fixture({ title: "Quay", chapters }));

    expect(extracted.text).not.toContain("Table of Contents");
    // Each chapter title survives exactly once: its body heading. The copies
    // in the printed list are gone.
    for (const chapter of chapters) {
      expect(countOccurrences(extracted.text, chapter.title)).toBe(1);
    }
    // Real prose around the list stays.
    expect(extracted.text).toContain("Title page of the fixture book.");
    expect(extracted.text).toContain("The lamps were lit along the quay");
    expect(extracted.text).toContain("Night settled over the harbour");
    expect(extracted.text).toContain("The return brought the boat back");

    // The MOBI TOC still resolves onto the kept heading blocks.
    expect(extracted.outline.map((entry) => entry.title)).toEqual([
      "Chapter One",
      "Chapter Two",
      "Chapter Three",
    ]);
    for (const entry of extracted.outline) {
      expect(extracted.blocks[entry.blockIndex]?.text).toContain(entry.title);
    }
    expect(extracted.hint.source).toBe("mobi-toc");
  });

  it("skips the printed Table of Contents when chapters share one section", async () => {
    const extracted = await extractKindle(
      buildMobi6Fixture({ title: "Quay", pageBreaks: false, chapters })
    );

    expect(extracted.text).not.toContain("Table of Contents");
    for (const chapter of chapters) {
      expect(countOccurrences(extracted.text, chapter.title)).toBe(1);
    }
    expect(extracted.text).toContain("The lamps were lit along the quay");
    expect(extracted.outline.map((entry) => entry.title)).toEqual([
      "Chapter One",
      "Chapter Two",
      "Chapter Three",
    ]);
    for (const entry of extracted.outline) {
      expect(extracted.blocks[entry.blockIndex]?.text).toContain(entry.title);
    }
  });
});
