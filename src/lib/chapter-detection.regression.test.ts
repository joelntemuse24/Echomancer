/**
 * Durable chapter-detection regressions.
 *
 * These fixtures model the Democracy in America failure: catalog lines and a
 * printed contents page became chapters, a flat multi-volume outline lost its
 * nesting, and a Kindle file needed Calibre. Each case is deterministic and
 * does not call a network or a GPU.
 */

import { describe, expect, it } from "vitest";
import { extractDocument } from "@/lib/text-extraction";
import { resolveChapters, safeResolveChapters } from "@/lib/book-chapters";
import { chapterHintFromExtracted } from "@/lib/extract-hint";
import { toSpeakableText } from "@/lib/tts/speakable-text";
import { demoteSubsections } from "@/lib/chapter-levels";
import { outlineLooksDegenerate } from "@/lib/chapter-guard";
import { hasValidChapterStructure } from "@/lib/tts/chapter-choice";
import { buildMobi6Fixture } from "@/lib/kindle-mobi-fixture";
import { buildKf8Fixture } from "@/lib/kindle-kf8-fixture";
import { KINDLE_DRM_MESSAGE } from "@/lib/kindle-extract";
import { installKindleDom } from "@/lib/kindle-dom";
import { isCatalogingLine } from "@/lib/front-matter";
import { htmlRegionToBlocks } from "@/lib/html-blocks";
import { MOBI } from "@/lib/vendor/foliate-js/mobi.js";
import { playbackTreeFromCharStarts } from "@/lib/player/playback-chapters";
import { runUploadExtract, type ExtractIo, type ExtractSnapshot } from "@/lib/uploads/run-extract";
import { parseChaptersDocument } from "@/lib/book-chapters";

function prose(sentence: string, times = 8): string {
  return Array.from({ length: times }, () => sentence).join(" ");
}

function allTitles(nodes: { title: string; children?: unknown[] }[]): string[] {
  return nodes.flatMap((node) => [
    node.title,
    ...allTitles((node.children ?? []) as typeof nodes),
  ]);
}

function assemblePdf(objects: string[]): Buffer {
  let body = "%PDF-1.4\n";
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, "latin1"));
    body += `${obj}\n`;
  }
  const xrefStart = Buffer.byteLength(body, "latin1");
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  body += xref;
  body += `trailer<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

type PdfLineSpec = { text: string; size?: number; x?: number; gap?: number };

function buildLayoutPdf(
  pages: PdfLineSpec[][],
  outline?: { title: string; pageIndex: number }[]
): Buffer {
  const pagesId = 2;
  let next = 3;
  const pageRefs: number[] = [];
  const later: { id: number; body: string }[] = [];
  for (const lines of pages) {
    const pageId = next++;
    const contentId = next++;
    pageRefs.push(pageId);
    const cmds: string[] = ["BT"];
    let first = true;
    for (const line of lines) {
      const size = line.size ?? 12;
      const x = line.x ?? 72;
      const safe = line.text.replace(/\\/g, "\\\\").replace(/[()]/g, "\\$&");
      if (first) {
        cmds.push(`/F1 ${size} Tf ${x} 720 Td (${safe}) Tj`);
        first = false;
      } else {
        const drop = line.gap ?? 18;
        cmds.push(`/F1 ${size} Tf 0 -${drop} Td (${safe}) Tj`);
      }
    }
    cmds.push("ET");
    const stream = cmds.join("\n");
    later.push({
      id: contentId,
      body: `${contentId} 0 obj<< /Length ${Buffer.byteLength(stream, "latin1")} >>stream\n${stream}\nendstream\nendobj`,
    });
    later.push({
      id: pageId,
      body: `${pageId} 0 obj<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Contents ${contentId} 0 R /Resources << /Font << /F1 FONT 0 R >> >> >>endobj`,
    });
  }
  const fontId = next++;
  let outlineRoot = 0;
  const outlineIds: number[] = [];
  if (outline && outline.length > 0) {
    outlineRoot = next++;
    for (let i = 0; i < outline.length; i++) outlineIds.push(next++);
  }
  const ordered = new Array<string>(next - 1);
  ordered[0] = outlineRoot
    ? `1 0 obj<< /Type /Catalog /Pages 2 0 R /Outlines ${outlineRoot} 0 R >>endobj`
    : "1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj";
  ordered[1] =
    `2 0 obj<< /Type /Pages /Kids [${pageRefs.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>endobj`;
  for (const item of later) {
    ordered[item.id - 1] = item.body.replaceAll("FONT", String(fontId));
  }
  ordered[fontId - 1] =
    `${fontId} 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj`;
  if (outline && outlineRoot) {
    ordered[outlineRoot - 1] =
      `${outlineRoot} 0 obj<< /Type /Outlines /First ${outlineIds[0]} 0 R /Last ${outlineIds[outlineIds.length - 1]} 0 R /Count ${outline.length} >>endobj`;
    outline.forEach((entry, i) => {
      const id = outlineIds[i]!;
      const prev = i > 0 ? `/Prev ${outlineIds[i - 1]} 0 R` : "";
      const nxt = i + 1 < outline.length ? `/Next ${outlineIds[i + 1]} 0 R` : "";
      const pageId = pageRefs[entry.pageIndex]!;
      const title = entry.title.replace(/\\/g, "\\\\").replace(/[()]/g, "\\$&");
      ordered[id - 1] =
        `${id} 0 obj<< /Title (${title}) /Parent ${outlineRoot} 0 R ${prev} ${nxt} /Dest [${pageId} 0 R /XYZ 0 792 0] >>endobj`;
    });
  }
  return assemblePdf(ordered);
}

function memoryIo(fileName: string, bytes: Uint8Array) {
  let row: ExtractSnapshot | null = {
    status: "uploaded",
    sourcePath: "pdfs/u/source",
    fileName,
    contentType: "application/octet-stream",
    errorMessage: null,
    extractHost: null,
  };
  const objects = new Map<string, Uint8Array>();
  objects.set("source", bytes);
  const io: ExtractIo = {
    async load() {
      return row ? { ...row } : null;
    },
    async claim(_id, host) {
      if (!row || row.status === "ready" || row.status === "failed") return false;
      row = { ...row, status: "extracting", extractHost: host };
      return true;
    },
    async fail(_id, _host, message) {
      if (!row) return;
      row = { ...row, status: "failed", errorMessage: message };
    },
    async finish() {
      if (!row) return;
      row = { ...row, status: "ready" };
    },
    async readSource() {
      return objects.get("source") ?? null;
    },
    async writeObject(key, data) {
      objects.set(key, data);
    },
  };
  return { io, objects };
}

describe("flat multi-volume PDF outline nesting", () => {
  it("nests Parts under Volume Two instead of listing them as siblings", () => {
    const entries = [
      "Volume One",
      "Part One",
      "Chapter 1",
      "Chapter 2",
      "Volume Two",
      "Notice",
      "Part One",
      "Part Two",
      "Part Three",
      "Part Four",
    ].map((title) => ({ title, level: 1, blockIndex: 0 }));
    const levels = Object.fromEntries(
      demoteSubsections(entries).map((entry) => [entry.title + entry.blockIndex, entry.level])
    );
    const ranked = demoteSubsections(entries);
    expect(ranked.find((entry) => entry.title === "Volume One")?.level).toBe(1);
    expect(ranked.find((entry) => entry.title === "Volume Two")?.level).toBe(1);
    const vol2 = ranked.findIndex((entry) => entry.title === "Volume Two");
    expect(ranked[vol2 + 2]?.title).toBe("Part One");
    expect(ranked[vol2 + 2]?.level).toBe(2);
    expect(ranked[vol2 + 3]?.level).toBe(2);
    void levels;
  });

  it("propagates a bookmarked multi-volume outline into stored and playback chapters", async () => {
    const pages: PdfLineSpec[][] = [
      [{ text: "Volume One", size: 18, x: 220 }, { text: prose("The first volume opens on the harbour road."), gap: 28 }],
      [{ text: "Chapter 1", size: 16 }, { text: prose("Chapter one of volume one tells the founding.") }],
      [{ text: "Volume Two", size: 18, x: 220 }, { text: prose("The second volume turns to the institutions.") }],
      [{ text: "Part One", size: 16 }, { text: prose("Part one of volume two describes the towns.") }],
      [{ text: "Part Two", size: 16 }, { text: prose("Part two of volume two describes the courts.") }],
    ];
    const pdf = buildLayoutPdf(pages, [
      { title: "Volume One", pageIndex: 0 },
      { title: "Chapter 1", pageIndex: 1 },
      { title: "Volume Two", pageIndex: 2 },
      { title: "Part One", pageIndex: 3 },
      { title: "Part Two", pageIndex: 4 },
    ]);
    const extracted = await extractDocument(pdf, "democracy.pdf", "application/pdf");
    expect(extracted.hint.source).toBe("pdf-outline");
    expect(extracted.outline?.length).toBeGreaterThanOrEqual(4);
    const spoken = toSpeakableText(extracted.text, { normalizeTitles: false });
    const hint = chapterHintFromExtracted(extracted, spoken);
    const doc = resolveChapters(spoken, hint);
    expect(doc.source).toBe("pdf-outline");
    expect(hasValidChapterStructure(spoken, doc)).toBe(true);
    const volumeTwo = doc.chapters.find((chapter) => /volume two/i.test(chapter.title));
    expect(volumeTwo).toBeTruthy();
    const nested = (volumeTwo?.children ?? []).map((child) => child.title.toLowerCase());
    expect(nested.some((title) => title.includes("part one"))).toBe(true);
    expect(doc.chapters.some((chapter) => /^part one$/i.test(chapter.title))).toBe(false);

    const playback = playbackTreeFromCharStarts(doc.chapters, spoken.length);
    expect(playback.length).toBeGreaterThanOrEqual(2);
    expect(allTitles(playback).some((title) => /volume two/i.test(title))).toBe(true);

    const mem = memoryIo("democracy.pdf", pdf);
    const result = await runUploadExtract("u", "node", mem.io);
    expect(result.outcome).toBe("ready");
    const stored = parseChaptersDocument(
      new TextDecoder().decode(mem.objects.get("pdfs/u/chapters.json")!)
    );
    expect(stored?.source).toBe("pdf-outline");
    expect(stored?.chapters.some((chapter) => /volume two/i.test(chapter.title))).toBe(true);
    const outlineRaw = new TextDecoder().decode(mem.objects.get("pdfs/u/outline.json")!);
    expect(outlineRaw).toContain("pdf-outline");
    expect(outlineRaw).toContain("blockOutline");
  });
});

describe("bookmarkless PDF layout headings", () => {
  it("ignores CIP and printed TOC rows and keeps body chapters", async () => {
    const pages: PdfLineSpec[][] = [
      [
        { text: "TOCQUEVILLE, ALEXIS DE", size: 12 },
        { text: "INCLUDES BIBLIOGRAPHICAL REFERENCES AND INDEX.", size: 12 },
        { text: "LIBRARY OF CONGRESS CATALOGING IN PUBLICATION DATA", size: 12 },
        { text: "ISBN 978-0-000-00000-0", size: 12 },
        { text: prose("Copyright page filler so the extract is long enough to keep.") },
      ],
      [
        { text: "CONTENTS", size: 14 },
        { text: "Chapter One ..... 3", size: 12 },
        { text: "Chapter Two ..... 8", size: 12 },
        { text: "Chapter Three ..... 14", size: 12 },
        { text: "Chapter Four ..... 20", size: 12 },
        { text: "Chapter Five ..... 26", size: 12 },
      ],
      [
        { text: "Chapter One", size: 18, x: 230, gap: 36 },
        { text: prose("The lamps were lit along the quay and the tide was turning."), gap: 28 },
      ],
      [
        { text: "Chapter Two", size: 18, x: 230, gap: 36 },
        { text: prose("Night settled over the harbour and the boats were still."), gap: 28 },
      ],
      [
        { text: "Chapter Three", size: 18, x: 230, gap: 36 },
        { text: prose("The return brought the boat back into the harbour at dawn."), gap: 28 },
      ],
    ];
    const pdf = buildLayoutPdf(pages);
    const extracted = await extractDocument(pdf, "layout.pdf", "application/pdf");
    expect(extracted.hint.source).toBe("pdf-layout");
    const spoken = toSpeakableText(extracted.text, { normalizeTitles: false });
    const doc = resolveChapters(spoken, chapterHintFromExtracted(extracted, spoken));
    expect(doc.source === "pdf-layout" || doc.source === "heading-lines").toBe(true);
    const titles = allTitles(doc.chapters).map((title) => title.toLowerCase());
    expect(titles.some((title) => title.includes("tocqueville"))).toBe(false);
    expect(titles.some((title) => title.includes("bibliographical"))).toBe(false);
    expect(titles.some((title) => title.includes("library of congress"))).toBe(false);
    expect(titles.some((title) => title.includes("isbn"))).toBe(false);
    expect(titles.filter((title) => title.includes("chapter one")).length).toBe(1);
    expect(titles.some((title) => title.includes("chapter two"))).toBe(true);
    expect(titles.some((title) => title.includes("chapter three"))).toBe(true);
    const one = doc.chapters.find((chapter) => /chapter one/i.test(chapter.title));
    expect(one).toBeTruthy();
    expect(spoken.slice(one!.charStart).toLowerCase()).toMatch(/chapter\s+one/);
    expect(one!.charStart).toBeGreaterThan(spoken.toLowerCase().indexOf("contents"));
  });
});

describe("TXT front matter and printed contents", () => {
  it("does not turn copyright lines or TOC rows into chapters", () => {
    const text = [
      "TOCQUEVILLE, ALEXIS DE",
      "INCLUDES BIBLIOGRAPHICAL REFERENCES AND INDEX.",
      "ALL RIGHTS RESERVED",
      "ISBN 978-0-000-00000-0",
      "CONTENTS",
      "Chapter 1 The Harbour",
      "Chapter 2 The Tide",
      "Chapter 3 The Return",
      "Chapter 4 The Ledger",
      "Chapter 5 The Quay",
      "Chapter 1 The Harbour",
      prose("The lamps were lit along the quay and the tide was turning before midnight."),
      "Chapter 2 The Tide",
      prose("Night settled over the harbour and the boats were still for a long while."),
      "Chapter 3 The Return",
      prose("The return brought the boat back into the harbour before the morning came."),
    ].join("\n\n");
    const doc = resolveChapters(text, { source: "heading-lines", titles: [] });
    expect(allTitles(doc.chapters)).toEqual([
      "Chapter 1 The Harbour",
      "Chapter 2 The Tide",
      "Chapter 3 The Return",
    ]);
  });

  it("keeps ordinary titles that only mention catalog words", () => {
    const text = [
      "COPYRIGHT AND THE PUBLIC DOMAIN",
      prose("The statute books filled the lower shelves and the clerk copied the year."),
      "THE ISBN SYSTEM",
      prose("Every ledger in the shop carried a number, and the clerk checked each one."),
      "THE LIBRARY OF CONGRESS",
      prose("The reading room opened at nine and the lamps were already lit."),
    ].join("\n\n");
    const doc = resolveChapters(text, { source: "heading-lines", titles: [] });
    expect(allTitles(doc.chapters)).toEqual([
      "Copyright And The Public Domain",
      "The ISBN System",
      "The Library Of Congress",
    ]);
    expect(isCatalogingLine("Copyright and the Public Domain")).toBe(false);
    expect(isCatalogingLine("The ISBN System")).toBe(false);
    expect(isCatalogingLine("The Library of Congress")).toBe(false);
    expect(isCatalogingLine("ISBN 978-0-000-00000-0")).toBe(true);
    expect(isCatalogingLine("Copyright © 2020")).toBe(true);
    expect(isCatalogingLine("LIBRARY OF CONGRESS CATALOGING IN PUBLICATION DATA")).toBe(true);
  });

  it("keeps catalog-word chapter titles on a trusted PDF outline", () => {
    const spoken = [
      "The Library of Congress",
      prose("The reading room opened at nine and the lamps were already lit."),
      "Copyright and the Public Domain",
      prose("The statute books filled the lower shelves and the clerk copied the year."),
    ].join("\n\n");
    const second = spoken.indexOf("Copyright and the Public Domain");
    const doc = resolveChapters(spoken, {
      source: "pdf-outline",
      titles: [
        { title: "The Library of Congress", charStart: 0 },
        { title: "Copyright and the Public Domain", charStart: second },
      ],
    });
    expect(doc.source).toBe("pdf-outline");
    expect(allTitles(doc.chapters)).toEqual([
      "The Library of Congress",
      "Copyright and the Public Domain",
    ]);
  });
});

describe("degenerate heuristic guardrail", () => {
  it("degrades a front-bunched junk outline to labelled length parts", () => {
    const body = prose("The river ran past the mill and the miller said nothing at all.", 80);
    const text = [
      "INCLUDES BIBLIOGRAPHICAL REFERENCES AND INDEX.",
      "PRINTED LIBRARY MATERIALS",
      "ALL RIGHTS RESERVED",
      "Introduction",
      body,
      "Notes",
      "Index",
      "Colophon",
    ].join("\n\n");
    expect(text.length).toBeGreaterThan(2000);
    const junk = [
      { index: 0, title: "Includes Bibliographical References And Index.", level: 1, charStart: 0, charEnd: 4 },
      { index: 1, title: "Printed Library Materials", level: 1, charStart: 5, charEnd: 8 },
      { index: 2, title: "All Rights Reserved", level: 1, charStart: 9, charEnd: 12 },
      { index: 3, title: "Introduction", level: 1, charStart: 13, charEnd: text.length },
    ];
    expect(outlineLooksDegenerate(text, junk)).toBe(true);

    const swallowed = [
      "Introduction",
      prose("The river ran past the mill and the miller said nothing at all.", 120),
      "Chapter 1 The Mill Race",
      "A short note about the mill race and the stones.",
      "Chapter 2 The Last Cart",
      "The last cart left before dawn.",
      "Chapter 3 The Empty Yard",
      "The yard was empty.",
    ].join("\n\n");
    expect(swallowed.length).toBeGreaterThan(2000);
    const swallowedDoc = resolveChapters(swallowed, { source: "heading-lines", titles: [] });
    expect(swallowedDoc.source).toBe("heading-lines");
    expect(allTitles(swallowedDoc.chapters)).toEqual([
      "Introduction",
      "Chapter 1 The Mill Race",
      "Chapter 2 The Last Cart",
      "Chapter 3 The Empty Yard",
    ]);

    const junkTail = [
      "Introduction",
      prose("The river ran past the mill and the miller said nothing at all.", 120),
      "Notes",
      "A short note about the mill.",
      "Bibliography",
      "A short list of sources.",
      "Index",
      "Mill, 12.",
    ].join("\n\n");
    expect(outlineLooksDegenerate(junkTail, [
      { index: 0, title: "Introduction", level: 1, charStart: 0, charEnd: junkTail.length },
      { index: 1, title: "Notes", level: 1, charStart: Math.floor(junkTail.length * 0.92), charEnd: junkTail.length },
      { index: 2, title: "Bibliography", level: 1, charStart: Math.floor(junkTail.length * 0.95), charEnd: junkTail.length },
      { index: 3, title: "Index", level: 1, charStart: Math.floor(junkTail.length * 0.98), charEnd: junkTail.length },
    ])).toBe(true);

    const doc = resolveChapters(text, { source: "heading-lines", titles: [] });
    expect(doc.chapters.every((chapter) => !/bibliographical/i.test(chapter.title))).toBe(true);
  });
});

describe("native Kindle extraction", () => {
  const quayChapters = [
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

  async function openKindleToc(bytes: Uint8Array): Promise<{ label: string; href: string }[]> {
    installKindleDom();
    const book = (await new MOBI({
      unzlib: async (data) => {
        const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate"));
        return new Uint8Array(await new Response(stream).arrayBuffer());
      },
    }).open(new Blob([bytes as BlobPart]))) as {
      toc?: { label: string; href: string }[];
      destroy?: () => void;
    };
    const toc = (book.toc ?? []).map((entry) => ({ label: entry.label, href: entry.href }));
    book.destroy?.();
    return toc;
  }

  it("reads a MOBI6 filepos TOC into mobi-toc chapters", async () => {
    const warnings: string[] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      const bytes = buildMobi6Fixture({ title: "Quay", chapters: quayChapters });
      const toc = await openKindleToc(bytes);
      expect(toc.map((entry) => entry.label)).toEqual(["Chapter One", "Chapter Two", "Chapter Three"]);
      expect(toc.every((entry) => /^filepos:\d+$/.test(entry.href))).toBe(true);
      expect(warnings.some((line) => line.includes("createDocument"))).toBe(false);

      const extracted = await extractDocument(bytes, "quay.mobi", "application/x-mobipocket-ebook");
      expect(extracted.hint.source).toBe("mobi-toc");
      expect(extracted.blocks?.some((block) => /^filepos\d+$/.test(block.source?.id ?? ""))).toBe(true);
      const spoken = toSpeakableText(extracted.text, { normalizeTitles: false });
      const doc = safeResolveChapters(spoken, chapterHintFromExtracted(extracted, spoken));
      expect(doc.source).toBe("mobi-toc");
      expect(allTitles(doc.chapters)).toEqual(["Chapter One", "Chapter Two", "Chapter Three"]);
    } finally {
      console.warn = warn;
    }
  });

  it("maps MOBI6 filepos targets that sit in the middle of one section", async () => {
    const bytes = buildMobi6Fixture({
      title: "Quay",
      pageBreaks: false,
      chapters: quayChapters,
    });
    const toc = await openKindleToc(bytes);
    expect(toc.map((entry) => entry.label)).toEqual(["Chapter One", "Chapter Two", "Chapter Three"]);

    const extracted = await extractDocument(bytes, "quay.mobi", "application/x-mobipocket-ebook");
    expect(extracted.hint.source).toBe("mobi-toc");
    const chapterTwo = extracted.blocks?.find((block) => block.text === "Chapter Two" && block.source?.id);
    const sectionStart = extracted.blocks?.find((block) => block.source?.spine === chapterTwo?.source?.spine);
    expect(chapterTwo?.source?.id).toMatch(/^filepos\d+$/);
    expect(chapterTwo).not.toBe(sectionStart);

    const spoken = toSpeakableText(extracted.text, { normalizeTitles: false });
    const doc = safeResolveChapters(spoken, chapterHintFromExtracted(extracted, spoken));
    expect(allTitles(doc.chapters)).toEqual(["Chapter One", "Chapter Two", "Chapter Three"]);
    const two = doc.chapters.find((chapter) => chapter.title === "Chapter Two");
    expect(spoken.slice(two!.charStart).startsWith("Chapter Two")).toBe(true);
  });

  it("maps KF8 NCX entries that share one skeleton section", async () => {
    const bytes = buildKf8Fixture({ title: "Quay", chapters: quayChapters });
    const toc = await openKindleToc(bytes);
    expect(toc.map((entry) => entry.label)).toEqual(["Chapter One", "Chapter Two", "Chapter Three"]);
    expect(toc.every((entry) => entry.href.startsWith("kindle:pos:"))).toBe(true);

    const extracted = await extractDocument(bytes, "quay.azw3", "application/x-mobipocket-ebook");
    expect(extracted.hint.source).toBe("mobi-toc");
    expect(new Set(extracted.blocks?.map((block) => block.source?.spine))).toEqual(new Set([0]));
    expect(extracted.outline?.map((entry) => [entry.title, entry.blockIndex])).toEqual([
      ["Chapter One", 0],
      ["Chapter Two", 2],
      ["Chapter Three", 4],
    ]);
    const spoken = toSpeakableText(extracted.text, { normalizeTitles: false });
    const doc = safeResolveChapters(spoken, chapterHintFromExtracted(extracted, spoken));
    expect(allTitles(doc.chapters)).toEqual(["Chapter One", "Chapter Two", "Chapter Three"]);
    const two = doc.chapters.find((chapter) => chapter.title === "Chapter Two");
    expect(spoken.slice(two!.charStart).startsWith("Chapter Two")).toBe(true);
  });

  it("falls back to heading lines without labelling the book title as a chapter", async () => {
    const bytes = buildMobi6Fixture({ title: "Quay", toc: false, chapters: quayChapters });
    const extracted = await extractDocument(bytes, "quay.mobi", "application/x-mobipocket-ebook");
    expect(extracted.hint.source).toBe("heading-lines");
    const spoken = toSpeakableText(extracted.text, { normalizeTitles: false });
    const doc = safeResolveChapters(spoken, chapterHintFromExtracted(extracted, spoken));
    expect(allTitles(doc.chapters)).toEqual(["Chapter One", "Chapter Two", "Chapter Three"]);
  });

  it("keeps a nested Kindle outline whose only top-level node is the book title", () => {
    const blocks = [
      { kind: "heading" as const, level: 1, text: "Frankenstein" },
      { kind: "heading" as const, level: 2, text: "Letter 1" },
      { kind: "para" as const, text: prose("You will rejoice to hear that no disaster has accompanied the commencement.") },
      { kind: "heading" as const, level: 2, text: "Letter 2" },
      { kind: "para" as const, text: prose("How slowly the time passes here encompassed as I am by frost and snow.") },
      { kind: "heading" as const, level: 2, text: "Letter 3" },
      { kind: "para" as const, text: prose("I am already far north of London and as I walk in the streets of Petersburg.") },
      { kind: "heading" as const, level: 2, text: "Chapter 1" },
      { kind: "para" as const, text: prose("I am by birth a Genevese and my family is one of the most distinguished.") },
    ];
    const spoken = blocks.map((block) => block.text).join("\n\n");
    const blockStart = blocks.map((_, i) => spoken.indexOf(blocks[i]!.text));
    const doc = resolveChapters(spoken, {
      source: "mobi-toc",
      titles: [
        { title: "Frankenstein", level: 1 },
        { title: "Letter 1", level: 2 },
        { title: "Letter 2", level: 2 },
        { title: "Letter 3", level: 2 },
        { title: "Chapter 1", level: 2 },
      ],
      blocks,
      blockStart,
      blockOutline: [
        { title: "Frankenstein", level: 1, blockIndex: 0 },
        { title: "Letter 1", level: 2, blockIndex: 1 },
        { title: "Letter 2", level: 2, blockIndex: 3 },
        { title: "Letter 3", level: 2, blockIndex: 5 },
        { title: "Chapter 1", level: 2, blockIndex: 7 },
      ],
    });
    expect(doc.source).toBe("mobi-toc");
    expect(allTitles(doc.chapters)).toEqual(["Letter 1", "Letter 2", "Letter 3", "Chapter 1"]);
  });

  it("keeps bare roman headings that are followed by prose", () => {
    const spoken = toSpeakableText(
      [
        "The Monkey's Paw",
        "I.",
        prose("Without, the night was cold and wet, but in the small parlour the blinds were drawn."),
        "II.",
        prose("In the huge new house the night was cold and wet, and the blinds were drawn."),
        "III.",
        prose("The knocking came again, and the old man turned toward the door."),
      ].join("\n\n")
    );
    const doc = resolveChapters(spoken, {});
    expect(doc.chapters.map((chapter) => chapter.title)).toEqual(["I.", "II.", "III."]);
    expect(outlineLooksDegenerate(spoken, doc.chapters)).toBe(false);
  });

  it("keeps titled Sherlock stories and nests in-story roman marks", () => {
    const spoken = toSpeakableText(
      [
        "I. A SCANDAL IN BOHEMIA",
        prose("To Sherlock Holmes she is always the woman."),
        "I.",
        prose("The section opens on the night Holmes came home late."),
        "II.",
        prose("The second section follows the woman to the church."),
        "III.",
        prose("The third section ends with the photograph still missing."),
        "II. THE RED-HEADED LEAGUE",
        prose("I had called upon my friend Sherlock Holmes upon the second morning."),
      ].join("\n\n"),
      { normalizeTitles: false }
    );
    const doc = resolveChapters(spoken, {});
    expect(doc.chapters.map((chapter) => chapter.title)).toEqual([
      "I. A Scandal In Bohemia",
      "II. The Red-headed League",
    ]);
    expect(doc.chapters[0]?.children?.map((chapter) => chapter.title)).toEqual(["I.", "II.", "III."]);
  });

  it("keeps a leading bare ordinal before later titled chapters", () => {
    const spoken = toSpeakableText(
      [
        "I",
        prose("As Gregor Samsa awoke one morning from uneasy dreams he found himself transformed."),
        "Chapter II",
        prose("It was not until it was getting dark that evening that Gregor awoke."),
        "Chapter III",
        prose("Gregor's serious wound, from which he suffered for over a month, remained a hard blow."),
      ].join("\n\n")
    );
    const doc = resolveChapters(spoken, {});
    expect(doc.chapters.map((chapter) => chapter.title)).toEqual(["I", "Chapter II", "Chapter III"]);
  });

  it("does not treat a lone roman fragment as a chapter", () => {
    const spoken = toSpeakableText(
      [
        "Chapter 1",
        prose("The king held court through the winter and the city waited on his word."),
        "Louis",
        "XIV.",
        prose("His court filled the palace and the messengers rode out before dawn."),
        "Chapter 2",
        prose("The next spring the river rose and the barges came up from the coast."),
      ].join("\n\n")
    );
    const doc = resolveChapters(spoken, {});
    expect(doc.chapters.map((chapter) => chapter.title)).toEqual(["Chapter 1", "Chapter 2"]);
  });

  it("installs a Kindle DOM that can create XML documents", () => {
    installKindleDom();
    installKindleDom();
    expect(typeof document.implementation.createDocument).toBe("function");
    const xml = document.implementation.createDocument(null, "ncx");
    expect(xml.documentElement?.tagName.toLowerCase()).toBe("ncx");
    const parsed = new DOMParser().parseFromString("<ncx><navMap/></ncx>", "application/xml");
    expect(parsed.documentElement?.tagName.toLowerCase()).toBe("ncx");
    const blocks = htmlRegionToBlocks(
      `<body><a name="letter2"></a><p>Letter 2. How slowly the time passes here.</p></body>`
    );
    expect(blocks[0]?.source?.id).toBe("letter2");
  });

  it("refuses a DRM-encrypted Kindle file with a clear error", async () => {
    const bytes = buildMobi6Fixture({
      chapters: [
        { title: "Chapter One", body: prose("The lamps were lit along the quay.") },
        { title: "Chapter Two", body: prose("Night settled over the harbour.") },
      ],
      encryption: 2,
    });
    await expect(extractDocument(bytes, "locked.azw3")).rejects.toThrow(KINDLE_DRM_MESSAGE);
  });
});
