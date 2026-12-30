import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

const { mammothCalls } = vi.hoisted(() => ({
  mammothCalls: [] as unknown[],
}));

vi.mock("mammoth", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("mammoth");
  const api = (actual.default ?? actual) as typeof import("mammoth");
  const record = (input: unknown) => {
    mammothCalls.push(input);
  };
  const wrapped = {
    ...api,
    convertToHtml: (
      input: Parameters<typeof api.convertToHtml>[0],
      options?: Parameters<typeof api.convertToHtml>[1]
    ) => {
      record(input);
      return api.convertToHtml(input, options);
    },
    extractRawText: (input: Parameters<typeof api.extractRawText>[0]) => {
      record(input);
      return api.extractRawText(input);
    },
  };
  return { ...wrapped, default: wrapped };
});

import { safeResolveChapters } from "./book-chapters";
import { toSpeakableText } from "./tts/speakable-text";
import {
  asUint8Array,
  detectFormat,
  extractDocument,
  extractTextFromDocument,
  mammothInput,
  normalizeExtractedText,
  pdfOutlineTitles,
  stripEpubFurniture,
} from "./text-extraction";

const require = createRequire(import.meta.url);

describe("detectFormat", () => {
  it("detects epub by extension", () => {
    expect(detectFormat("book.epub")).toBe("epub");
  });

  it("detects epub by mime when extension is missing", () => {
    expect(detectFormat("download", "application/epub+zip")).toBe("epub");
  });
});

describe("normalizeExtractedText", () => {
  it("preserves paragraph breaks", () => {
    const input = "First paragraph line one.\nStill first paragraph.\n\nSecond paragraph.";
    expect(normalizeExtractedText(input)).toBe(
      "First paragraph line one. Still first paragraph.\n\nSecond paragraph."
    );
  });

  it("fixes hyphenation across line breaks", () => {
    const input = "The com-\nputer was fast.";
    expect(normalizeExtractedText(input)).toBe("The computer was fast.");
  });

  it("strips standalone page numbers", () => {
    const input = "Chapter start.\n\nPage 12 of 200\n\nNext paragraph.";
    expect(normalizeExtractedText(input)).toBe(
      "Chapter start.\n\nNext paragraph."
    );
  });

  it("strips centered page markers", () => {
    const input = "End of section.\n\n— 42 —\n\nNew section.";
    expect(normalizeExtractedText(input)).toBe(
      "End of section.\n\nNew section."
    );
  });

  it("collapses excess blank lines", () => {
    const input = "One.\n\n\n\nTwo.";
    expect(normalizeExtractedText(input)).toBe("One.\n\nTwo.");
  });

  it("expands typographic ligatures instead of dropping them", () => {
    const input = "The ﬁrst diﬀerent ﬂag and the ﬃnal ﬄoor.";
    expect(normalizeExtractedText(input)).toBe(
      "The first different flag and the ffinal ffloor."
    );
  });
});

describe("unpdf pin", () => {
  it("resolves unpdf 1.8.1 or newer so merged text cannot eat newlines", () => {
    const unpdfDir = dirname(dirname(require.resolve("unpdf")));
    const version = (
      JSON.parse(readFileSync(`${unpdfDir}/package.json`, "utf8")) as {
        version: string;
      }
    ).version;
    const [major = 0, minor = 0, patch = 0] = version.split(".").map(Number);
    const ok =
      major > 1 ||
      (major === 1 && minor > 8) ||
      (major === 1 && minor === 8 && patch >= 1);
    expect(ok, `unpdf@${version}`).toBe(true);
  });
});

describe("extractTextFromDocument", () => {
  it("reads a buffer EPUB without writing a temp file", async () => {
    const JSZip = (await import("jszip")).default;
    const zip = new JSZip();
    zip.file(
      "META-INF/container.xml",
      `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`
    );
    zip.file(
      "OEBPS/content.opf",
      `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" unique-identifier="bookid" version="2.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Quay</dc:title></metadata><manifest><item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch1"/></spine></package>`
    );
    zip.file(
      "OEBPS/ch1.xhtml",
      `<html xmlns="http://www.w3.org/1999/xhtml"><body><p>The lamps were lit along the quay and the tide was turning.</p></body></html>`
    );
    const bytes = await zip.generateAsync({ type: "uint8array" });
    const text = await extractTextFromDocument(
      Buffer.from(bytes),
      "quay.epub",
      "application/epub+zip"
    );
    expect(text).toMatch(/lamps were lit along the quay/i);
  });

  it("keeps ActualText ligatures that pdf.js maps to a NUL", async () => {
    const pdf = buildActualTextLigaturePdf();
    const extracted = await extractDocument(pdf, "notes.pdf", "application/pdf");
    const spoken = toSpeakableText(extracted.text, { normalizeTitles: false });
    for (const word of [
      "different",
      "first",
      "flag",
      "office",
      "waffle",
    ]) {
      expect(extracted.text).toContain(word);
      expect(spoken).toContain(word);
    }
    expect(extracted.text).toMatch(/\bfirst\b/);
    expect(extracted.text).not.toMatch(/diXerent|Yrst|Zag|oQce|waWe|Thefirst/);
    expect(spoken).not.toMatch(/diXerent|Yrst|Zag|oQce|waWe|Thefirst/);
    expect(extracted.text).not.toContain("\u0000");
  });

  it("extracts a tiny two-chapter PDF via getDocumentProxy even without a .pdf name", async () => {
    const body =
      "Chapter One. The lamps were lit along the quay and the tide was turning. " +
      "Chapter Two. Night settled over the harbour and the boats were still.";
    const pdf = buildMinimalPdf(body);
    const text = await extractTextFromDocument(
      pdf,
      "download",
      "application/octet-stream"
    );
    expect(text).toMatch(/lamps were lit along the quay/i);
    expect(text.length).toBeGreaterThan(50);
  });

  it("copies a sliced Node Buffer so unpdf never sees Buffer or a pooled offset", async () => {
    const body =
      "Chapter One. The lamps were lit along the quay and the tide was turning. " +
      "Chapter Two. Night settled over the harbour and the boats were still.";
    const pdf = buildMinimalPdf(body);
    const padded = Buffer.concat([
      Buffer.alloc(48, 0xff),
      pdf,
      Buffer.alloc(16, 0x00),
    ]);
    const sliced = padded.subarray(48, 48 + pdf.length);
    expect(Buffer.isBuffer(sliced)).toBe(true);
    expect(sliced.byteOffset).toBeGreaterThan(0);
    expect(sliced.equals(pdf)).toBe(true);

    const copied = asUint8Array(sliced);
    expect(copied).not.toBeInstanceOf(Buffer);
    expect(copied.byteOffset).toBe(0);
    expect(copied.buffer.byteLength).toBe(copied.byteLength);
    expect(copied[0]).toBe(0x25); // %
    expect(copied[1]).toBe(0x50); // P

    const text = await extractTextFromDocument(
      sliced,
      "download",
      "application/octet-stream"
    );
    expect(text).toMatch(/lamps were lit along the quay/i);
  });

  it("keeps PDF headings and joins a sentence that crosses a page", async () => {
    const pdf = buildLinedPdf([
      ["Chapter One", "The lamps were lit along the quay and the tide was"],
      [
        "turning slowly.",
        "Chapter Two",
        "Night settled over the harbour and the boats were still.",
      ],
    ]);
    const text = await extractTextFromDocument(pdf, "quay.pdf", "application/pdf");
    expect(text).toMatch(/^Chapter One\n\n/);
    expect(text).toContain(
      "The lamps were lit along the quay and the tide was turning slowly."
    );
    expect(text).toMatch(/Chapter Two\n\nNight settled/);
    expect(text).not.toMatch(/Chapter One The lamps/);
    expect(text).not.toMatch(/was\n\nturning/);
    expect(text).not.toMatch(/slowly\. Chapter Two/);
  });

  it("uses EPUB spine headings as the chapter outline", async () => {
    const extracted = await extractDocument(
      await buildChapterEpub(),
      "quay.epub",
      "application/epub+zip"
    );
    expect(extracted.hint.source).toBe("epub-spine");
    expect(extracted.hint.titles.map((title) => title.title)).toEqual([
      "Foreword",
      "Chapter One",
    ]);
    expect(extracted.text).not.toMatch(/contents filler/i);
    const spoken = toSpeakableText(extracted.text, { normalizeTitles: false });
    const chapters = safeResolveChapters(spoken, extracted.hint);
    expect(chapters.source).toBe("epub-spine");
    expect(chapters.chapters.map((chapter) => chapter.title)).toEqual([
      "Foreword",
      "Chapter One",
    ]);
    expect(spoken.slice(chapters.chapters[0]!.charStart)).toMatch(/^Foreword/);
  });

  it("drops typed EPUB front matter and keeps a dedication", async () => {
    const JSZip = (await import("jszip")).default;
    const zip = new JSZip();
    zip.file(
      "META-INF/container.xml",
      `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`
    );
    zip.file(
      "OEBPS/content.opf",
      `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" unique-identifier="bookid" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Quay</dc:title></metadata><manifest><item id="copy" href="copy.xhtml" media-type="application/xhtml+xml"/><item id="ded" href="ded.xhtml" media-type="application/xhtml+xml"/><item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="copy"/><itemref idref="ded"/><itemref idref="ch1"/></spine></package>`
    );
    zip.file(
      "OEBPS/copy.xhtml",
      `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body epub:type="copyright-page"><p>Copyright 1903 Example Press. All rights reserved.</p></body></html>`
    );
    zip.file(
      "OEBPS/ded.xhtml",
      `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body epub:type="dedication"><p>For the harbor master, who kept the lamp.</p><section id="pg-header"><p>Project Gutenberg header boilerplate.</p></section><section epub:type="epigraph"><p>The tide remembers.</p></section></body></html>`
    );
    zip.file(
      "OEBPS/ch1.xhtml",
      `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Chapter One</h1><p>The lamps were lit along the quay.</p><section id="pg-footer"><p>End of the Project Gutenberg footer.</p></section></body></html>`
    );
    const text = await extractTextFromDocument(
      Buffer.from(await zip.generateAsync({ type: "uint8array" })),
      "quay.epub",
      "application/epub+zip"
    );
    expect(text).not.toMatch(/All rights reserved/i);
    expect(text).not.toMatch(/Gutenberg header/i);
    expect(text).not.toMatch(/Gutenberg footer/i);
    expect(text).toMatch(/harbor master/i);
    expect(text).toMatch(/tide remembers/i);
    expect(text).toMatch(/lamps were lit/i);
    expect(stripEpubFurniture(`<section epub:type="colophon"><p>Set in type.</p></section><p>Kept.</p>`)).not.toMatch(/Set in type/);
    expect(
      stripEpubFurniture(
        `<section epub:type="toc"><p>Contents</p><section><p>leaked tail</p></section></section><p>Kept chapter.</p>`
      )
    ).toBe("<p>Kept chapter.</p>");
    expect(
      stripEpubFurniture(
        `<div><section epub:type="loi"><p>List of illustrations</p></section><p>Kept.</p></div>`
      )
    ).not.toMatch(/illustrations/);
    expect(stripEpubFurniture(`<section epub:type="imprint"><p>Standard Ebooks imprint.</p></section><p>Kept.</p>`)).not.toMatch(/imprint/i);
    expect(
      stripEpubFurniture(
        `<section epub:type="toc"><p>Contents</p><div class="pagebreak"/></section><h1>Chapter 1</h1><p>One lamp.</p><h1>Chapter 2</h1><p>Two lamps.</p><h1>Chapter 3</h1><p>Three lamps.</p>`
      )
    ).toMatch(/Three lamps/);
    expect(
      stripEpubFurniture(
        `<section epub:type="toc"><p>Contents</p><div class="pagebreak"/></section><h1>Chapter 1</h1><p>One lamp.</p>`
      )
    ).not.toMatch(/Contents/);
    expect(stripEpubFurniture(`<section epub:type="toc"><p>Contents</p><p>Chapter one still here.`)).toMatch(/still here/);
  });

  it("matches EPUB guide hrefs exactly and ignores an empty fragment", async () => {
    const JSZip = (await import("jszip")).default;
    const zip = new JSZip();
    zip.file(
      "META-INF/container.xml",
      `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`
    );
    zip.file(
      "OEBPS/content.opf",
      `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" unique-identifier="bookid" version="2.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Quay</dc:title></metadata><manifest><item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml"/><item id="c1" href="text/1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="text/2.xhtml" media-type="application/xhtml+xml"/><item id="idx" href="text/11.xhtml" media-type="application/xhtml+xml"/><item id="toc" href="text/toc2.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="cover"/><itemref idref="nav"/><itemref idref="c1"/><itemref idref="c2"/><itemref idref="idx"/><itemref idref="toc"/></spine><guide><reference type="toc" title="Contents" href="text/toc2.xhtml"/><reference type="toc" title="Here" href="#toc"/><reference type="index" title="Index" href="text/11.xhtml"/></guide></package>`
    );
    zip.file("OEBPS/cover.xhtml", `<html><body><p>COVERTEXT</p></body></html>`);
    zip.file("OEBPS/nav.xhtml", `<html><body><nav epub:type="toc"><p>Nav contents</p></nav></body></html>`);
    zip.file("OEBPS/text/1.xhtml", `<html><body><p>Chapter one lamps.</p></body></html>`);
    zip.file("OEBPS/text/2.xhtml", `<html><body><p>Chapter two tide.</p></body></html>`);
    zip.file("OEBPS/text/11.xhtml", `<html><body><p>Index of names.</p></body></html>`);
    zip.file("OEBPS/text/toc2.xhtml", `<html><body><p>Table of contents filler.</p></body></html>`);
    const text = await extractTextFromDocument(
      Buffer.from(await zip.generateAsync({ type: "uint8array" })),
      "guide.epub",
      "application/epub+zip"
    );
    expect(text).toMatch(/Chapter one lamps/);
    expect(text).toMatch(/Chapter two tide/);
    expect(text).not.toMatch(/Index of names/);
    expect(text).not.toMatch(/contents filler/);
    expect(text).not.toMatch(/COVERTEXT/);
    expect(text).not.toMatch(/Nav contents/);
  });

  it("keeps chapters when a typed toc contains a self-closing tag", async () => {
    const JSZip = (await import("jszip")).default;
    const zip = new JSZip();
    const xhtml = `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Self Close</title></head><body><section epub:type="toc"><p>Contents</p><div class="pagebreak"/></section><h1>Chapter 1</h1><p>First chapter body.</p><h1>Chapter 2</h1><p>Second chapter body.</p><h1>Chapter 3</h1><p>Third chapter body.</p></body></html>`;
    zip.file(
      "META-INF/container.xml",
      `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`
    );
    zip.file(
      "OEBPS/content.opf",
      `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" unique-identifier="bookid" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Self Close</dc:title></metadata><manifest><item id="ch" href="book.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch"/></spine></package>`
    );
    zip.file("OEBPS/book.xhtml", xhtml);
    const text = await extractTextFromDocument(
      Buffer.from(await zip.generateAsync({ type: "uint8array" })),
      "selfclose.epub",
      "application/epub+zip"
    );
    expect(text).toMatch(/First chapter body/);
    expect(text).toMatch(/Second chapter body/);
    expect(text).toMatch(/Third chapter body/);
    expect(text).not.toMatch(/Contents/);
  });

  it("removes printed contents regions in paragraphs, lists, and tables", () => {
    // Gutenberg 2701 shape: a blockquote of linked `<p class="toc">` entries.
    const blockquote = stripEpubFurniture(
      `<h1>MOBY-DICK;</h1><p>By Herman Melville</p><blockquote><div><p class="toc"><b>CONTENTS</b></p><p class="toc"><a href="b.xhtml#e" class="pginternal">ETYMOLOGY.</a></p><p class="toc"><a href="b.xhtml#c1" class="pginternal">CHAPTER 1. Loomings.</a></p><p class="toc"><a href="b.xhtml#c2" class="pginternal">CHAPTER 2. The Carpet-Bag.</a></p></div></blockquote><p>Original notes prose stays.</p>`
    );
    expect(blockquote).not.toMatch(/CONTENTS/);
    expect(blockquote).not.toMatch(/Loomings/);
    expect(blockquote).toMatch(/By Herman Melville/);
    expect(blockquote).toMatch(/Original notes prose stays/);

    // A list under a Contents heading, with a preface before it.
    const list = stripEpubFurniture(
      `<h2>Preface</h2><p>The lamps were lit along the quay before midnight.</p><h2>Table of Contents</h2><ul><li><a href="c1.xhtml">Chapter One 12</a></li><li><a href="c2.xhtml">Chapter Two 30</a></li></ul><h2>Chapter One</h2><p>Body prose follows.</p>`
    );
    expect(list).not.toMatch(/Table of Contents/);
    expect(list).not.toMatch(/Chapter One 12/);
    expect(list).not.toMatch(/Chapter Two 30/);
    expect(list).toMatch(/lamps were lit along the quay/);
    expect(list).toMatch(/Body prose follows/);

    // Gutenberg 1661 shape: ordinal cell plus linked title cell per row.
    const table = stripEpubFurniture(
      `<h2>Contents</h2><table><tbody><tr><td>I.</td><td><a href="c1.xhtml#chap01" class="pginternal">A Scandal in Bohemia</a></td></tr><tr><td>II.</td><td><a href="c2.xhtml#chap02" class="pginternal">The Red-Headed League</a></td></tr><tr><td>III.</td><td><a href="c3.xhtml#chap03" class="pginternal">A Case of Identity</a></td></tr></tbody></table><p>First chapter prose.</p>`
    );
    expect(table).not.toMatch(/Contents/);
    expect(table).not.toMatch(/Scandal in Bohemia/);
    expect(table).not.toMatch(/Red-Headed League/);
    expect(table).toMatch(/First chapter prose/);
  });

  it("keeps ordinary prose paragraphs that merely contain a link", () => {
    const prose = `<p>This preface explains the lamps, and <a href="c1.xhtml#start">Chapter One</a> tells the first night in full at <a href="https://example.com/quay">the harbour office</a> before midnight.</p><p><a href="c1.xhtml">Chapter One</a></p><p>Night settled over the harbour and the boats were still.</p>`;
    expect(stripEpubFurniture(prose)).toBe(prose);
    const external = `<ul><li><a href="https://example.com/one">One</a></li><li><a href="https://example.com/two">Two</a></li><li><a href="https://example.com/three">Three</a></li></ul><p>Kept prose.</p>`;
    expect(stripEpubFurniture(external)).toBe(external);
  });

  it("does not drop an untyped bibliography or index run of internal links", () => {
    // Three link-dominant items would drop on length alone; the Bibliography
    // heading above them (and the nav titles naming none of them) protects it.
    const underHeading = `<h2>Chapter One</h2><p>The lamps were lit along the quay and the tide was turning.</p><h2>Bibliography</h2><ul><li><a href="notes.xhtml#smith">Smith, The Quay</a></li><li><a href="notes.xhtml#jones">Jones, Night Harbour</a></li><li><a href="notes.xhtml#lee">Lee, Returning Boats</a></li></ul>`;
    const kept = stripEpubFurniture(underHeading, {
      knownTocTitles: ["Chapter One", "Chapter Two"],
    });
    expect(kept).toMatch(/Bibliography/);
    expect(kept).toMatch(/Smith, The Quay/);
    expect(kept).toMatch(/Jones, Night Harbour/);
    expect(kept).toMatch(/Lee, Returning Boats/);

    // The same run inside a bibliography-marked container, with no heading.
    const inContainer = `<p>Closing prose stays.</p><section class="bibliography"><p><a href="notes.xhtml#smith">Smith, The Quay</a></p><p><a href="notes.xhtml#jones">Jones, Night Harbour</a></p><p><a href="notes.xhtml#lee">Lee, Returning Boats</a></p></section>`;
    expect(stripEpubFurniture(inContainer)).toBe(inContainer);

    // Bare run, no heading or container: the known chapter titles are the
    // only signal, and these entries match none of them.
    const bare = `<ul><li><a href="notes.xhtml#smith">Smith, The Quay</a></li><li><a href="notes.xhtml#jones">Jones, Night Harbour</a></li><li><a href="notes.xhtml#lee">Lee, Returning Boats</a></li></ul><p>Kept prose.</p>`;
    expect(
      stripEpubFurniture(bare, { knownTocTitles: ["Chapter One", "Chapter Two"] })
    ).toBe(bare);
  });

  it("drops a bare Kindle-style contents run whose entries match known titles", () => {
    // MOBI6 links carry a `filepos` attribute instead of an href; KF8 links
    // use `kindle:pos:` hrefs. Neither resolves to a spine path.
    const fileposRun = `<p><a filepos="120">Chapter One</a></p><p><a filepos="240">Chapter Two</a></p><p><a filepos="360">Chapter Three</a></p><p>First chapter prose follows the lamps.</p>`;
    const strippedFilepos = stripEpubFurniture(fileposRun, {
      knownTocTitles: ["Chapter One", "Chapter Two", "Chapter Three"],
    });
    expect(strippedFilepos).not.toMatch(/filepos/);
    expect(strippedFilepos).toMatch(/First chapter prose/);

    const kindlePosRun = `<p><a href="kindle:pos:fid:0001:off:0000000000">Chapter One</a></p><p><a href="kindle:pos:fid:0001:off:0000000100">Chapter Two</a></p><p><a href="kindle:pos:fid:0001:off:0000000200">Chapter Three</a></p><p>First chapter prose follows the lamps.</p>`;
    const strippedPos = stripEpubFurniture(kindlePosRun, {
      knownTocTitles: ["Chapter One", "Chapter Two", "Chapter Three"],
    });
    expect(strippedPos).not.toMatch(/kindle:pos/);
    expect(strippedPos).toMatch(/First chapter prose/);
  });

  it("does not narrate a printed contents page inside the first spine file", async () => {
    const extracted = await extractDocument(
      await buildPrintedTocEpub(),
      "quay.epub",
      "application/epub+zip"
    );
    // Title, author, preface (with its in-prose link), and both chapters stay.
    expect(extracted.text).toMatch(/The Quay/);
    expect(extracted.text).toMatch(/by A\. Writer/);
    expect(extracted.text).toMatch(/This preface tells how the lamps were lit/);
    expect(extracted.text).toMatch(/Chapter One/);
    expect(extracted.text).toMatch(/first night on the quay/);
    expect(extracted.text).toMatch(/second night on the quay/);
    expect(extracted.text).toMatch(/first, then the rest of the book/);
    // The printed list (page numbers make its copies distinct) is gone.
    expect(extracted.text).not.toMatch(/^Contents$/m);
    expect(extracted.text).not.toContain("Preface 5");
    expect(extracted.text).not.toContain("Chapter One 12");
    expect(extracted.text).not.toContain("Chapter Two 30");
    // The NCX outline still resolves, and its Contents entry (which pointed
    // at the removed heading) no longer claims a block.
    expect(extracted.outline?.map((entry) => entry.title)).toEqual([
      "Preface",
      "Chapter One",
      "Chapter Two",
    ]);
    for (const entry of extracted.outline ?? []) {
      expect(extracted.blocks?.[entry.blockIndex]?.text).toContain(entry.title);
    }
    const spoken = toSpeakableText(extracted.text, { normalizeTitles: false });
    const chapters = safeResolveChapters(spoken, extracted.hint);
    expect(chapters.chapters.map((chapter) => chapter.title)).toEqual([
      "Preface",
      "Chapter One",
      "Chapter Two",
    ]);
    expect(spoken.slice(chapters.chapters[1]!.charStart)).toMatch(/^Chapter One/);
  });

  it.skipIf(!epubFixturePath("2701.epub"))(
    "does not narrate the printed contents of Gutenberg 2701 (Moby-Dick)",
    async () => {
      const extracted = await extractDocument(
        readFileSync(epubFixturePath("2701.epub") as string),
        "2701.epub",
        "application/epub+zip"
      );
      expect(extracted.text.startsWith("MOBY-DICK;")).toBe(true);
      expect(extracted.text).toContain("By Herman Melville");
      // The contents heading and its copies of the headings are gone; the
      // body headings themselves remain, exactly once each.
      expect(extracted.text).not.toContain("CONTENTS");
      expect(countOccurrences(extracted.text, "CHAPTER 1. Loomings.")).toBe(1);
      expect(countOccurrences(extracted.text, "CHAPTER 135. The Chase")).toBe(1);
      expect(countOccurrences(extracted.text, "ETYMOLOGY.")).toBe(1);
      // Front matter around the list is prose, not furniture: it stays.
      expect(extracted.text).toContain("Original Transcriber’s Notes:");
      expect(extracted.text).toContain("The pale Usher—threadbare in coat");
      expect(extracted.text).toContain("mere painstaking burrower");
      expect(extracted.text.indexOf("ETYMOLOGY.")).toBeLessThan(
        extracted.text.indexOf("Call me Ishmael")
      );
      expect(extracted.text).toContain("Call me Ishmael");
      // The NCX outline resolves onto the kept heading blocks.
      expect(extracted.outline?.length).toBeGreaterThan(100);
      expect(extracted.outline?.some((entry) => entry.title === "CONTENTS")).toBe(false);
      for (const title of ["ETYMOLOGY.", "CHAPTER 1. Loomings.", "CHAPTER 135. The Chase.—Third Day."]) {
        const entry = extracted.outline?.find((candidate) => candidate.title === title);
        expect(entry, title).toBeDefined();
        expect(extracted.blocks?.[entry!.blockIndex]?.text).toContain(title);
      }
    }
  );

  it.skipIf(!epubFixturePath("1661.epub"))(
    "does not narrate the printed contents table of Gutenberg 1661 (Sherlock Holmes)",
    async () => {
      const extracted = await extractDocument(
        readFileSync(epubFixturePath("1661.epub") as string),
        "1661.epub",
        "application/epub+zip"
      );
      // Title-case rows exist only in the printed table; the body headings
      // are upper case and stay.
      expect(extracted.text).not.toContain("Contents");
      expect(extracted.text).not.toContain("A Scandal in Bohemia");
      expect(extracted.text).not.toContain("The Red-Headed League");
      expect(extracted.text).not.toContain("The Adventure of the Blue Carbuncle");
      expect(extracted.text).toContain("The Adventures of Sherlock Holmes");
      expect(extracted.text).toContain("by Arthur Conan Doyle");
      expect(extracted.text).toContain("To Sherlock Holmes she is always the woman");
      expect(extracted.text).toContain("A SCANDAL IN BOHEMIA");
      // The NCX outline resolves without a Contents chapter.
      expect(extracted.outline?.some((entry) => entry.title === "Contents")).toBe(false);
      for (const title of ["I. A SCANDAL IN BOHEMIA", "II. THE RED-HEADED LEAGUE"]) {
        const entry = extracted.outline?.find((candidate) => candidate.title === title);
        expect(entry, title).toBeDefined();
        expect(extracted.blocks?.[entry!.blockIndex]?.text).toContain(
          title.split(". ").pop() as string
        );
      }
    }
  );

  it("uses DOCX heading styles as the chapter outline", async () => {
    const extracted = await extractDocument(
      await buildHeadingDocx(),
      "quay.docx",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    );
    expect(extracted.hint.source).toBe("docx-heading");
    expect(extracted.hint.titles.map((title) => title.title)).toEqual([
      "Foreword",
      "Chapter One",
    ]);
    const spoken = toSpeakableText(extracted.text, { normalizeTitles: false });
    const chapters = safeResolveChapters(spoken, extracted.hint);
    expect(chapters.source).toBe("docx-heading");
    expect(chapters.chapters.map((chapter) => chapter.title)).toEqual([
      "Foreword",
      "Chapter One",
    ]);
    expect(
      spoken.slice(
        chapters.chapters[1]!.charStart,
        chapters.chapters[1]!.charEnd
      )
    ).toMatch(/^Chapter One/);
  });

  it("reads the EPUB 2 NCX when headings are class-based spans", async () => {
    const extracted = await extractDocument(
      await buildNcxEpub(),
      "battling.epub",
      "application/epub+zip"
    );
    expect(extracted.hint.source).toBe("epub-spine");
    expect(extracted.hint.titles.map((title) => title.title)).toEqual([
      "Chapter 1: The Escalation to Extremes",
      "Chapter 2: Clausewitz and Hegel",
      "Chapter 3: Duel and Reciprocity",
    ]);
    const spoken = toSpeakableText(extracted.text, { normalizeTitles: false });
    const chapters = safeResolveChapters(spoken, extracted.hint);
    expect(chapters.source).toBe("epub-spine");
    expect(chapters.chapters.map((chapter) => chapter.title)).toEqual([
      "Chapter 1: The Escalation to Extremes",
      "Chapter 2: Clausewitz and Hegel",
      "Chapter 3: Duel and Reciprocity",
    ]);
    expect(spoken.slice(chapters.chapters[0]!.charStart)).toMatch(/^1\n/);
    expect(spoken.slice(chapters.chapters[1]!.charStart)).toMatch(/^2\n/);
  });

  it("reads the EPUB 3 nav document and resolves href fragments", async () => {
    const extracted = await extractDocument(
      await buildNavEpub(),
      "nav.epub",
      "application/epub+zip"
    );
    expect(extracted.hint.source).toBe("epub-spine");
    expect(extracted.hint.titles.map((title) => title.title)).toEqual([
      "Part One",
      "Chapter One",
      "Chapter Two",
    ]);
    const spoken = toSpeakableText(extracted.text, { normalizeTitles: false });
    const chapters = safeResolveChapters(spoken, extracted.hint);
    expect(chapters.chapters.map((chapter) => chapter.title)).toEqual(["Part One"]);
    expect(chapters.chapters[0]!.level).toBe(1);
    expect(chapters.chapters[0]!.children?.map((chapter) => chapter.title)).toEqual([
      "Chapter One",
      "Chapter Two",
    ]);
    expect(chapters.chapters[0]!.children?.[0]?.level).toBe(2);
  });

  it("reads titles and nesting from a PDF outline", async () => {
    const pdf = {
      getOutline: async () => [
        { title: "Part One", items: [{ title: "Chapter 1", items: [] }] },
        { title: "  ", items: [] },
        { title: `Long ${"x".repeat(200)}`, items: [] },
        { title: "Part Two", items: [] },
      ],
    };
    await expect(pdfOutlineTitles(pdf)).resolves.toEqual([
      { title: "Part One", level: 1 },
      { title: "Chapter 1", level: 2 },
      { title: "Part Two", level: 1 },
    ]);
    await expect(
      pdfOutlineTitles({ getOutline: async () => null })
    ).resolves.toEqual([]);
    await expect(
      pdfOutlineTitles({ getOutline: async () => Promise.reject(new Error("no outline")) })
    ).resolves.toEqual([]);
  });

  it("uses DOCX Title style and fully bold short lines as the outline", async () => {
    const titled = await extractDocument(await buildTitleDocx(), "title.docx", DOCX_MIME);
    expect(titled.hint.source).toBe("docx-heading");
    expect(titled.hint.titles.map((title) => title.title)).toEqual([
      "The Harbour at Dawn",
      "A Preface",
    ]);

    const bold = await extractDocument(await buildBoldDocx(), "bold.docx", DOCX_MIME);
    expect(bold.hint.source).toBe("docx-heading");
    expect(bold.hint.titles.map((title) => title.title)).toEqual([
      "Chapter One",
      "Chapter Two",
      "Chapter Three",
    ]);
    const spoken = toSpeakableText(bold.text, { normalizeTitles: false });
    const chapters = safeResolveChapters(spoken, bold.hint);
    expect(chapters.chapters.map((chapter) => chapter.title)).toEqual([
      "Chapter One",
      "Chapter Two",
      "Chapter Three",
    ]);
  });
});

const DOCX_MIME =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

type MammothZip = {
  read: (name: string, encoding?: string) => Promise<string | Uint8Array>;
};

describe("docx mammoth input", () => {
  it("fails on wrong options and reads text from arrayBuffer", async () => {
    const mammoth = await import("mammoth");
    const docx = await buildHeadingDocx();
    const bytes = asUint8Array(docx);
    const arrayBuffer = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength
    );

    await expect(mammoth.extractRawText({} as never)).rejects.toThrow(
      /Could not find file in options/
    );
    await expect(
      mammoth.convertToHtml({ ArrayBuffer: arrayBuffer } as never)
    ).rejects.toThrow(/Could not find file in options/);
    await expect(
      (
        mammoth as unknown as {
          convertToMarkdown: (input: unknown) => Promise<unknown>;
        }
      ).convertToMarkdown({ blob: bytes })
    ).rejects.toThrow(/Could not find file in options/);
    // Node unzip ignores arrayBuffer. The Worker browser build requires it.
    await expect(
      mammoth.extractRawText({ arrayBuffer } as never)
    ).rejects.toThrow(/Could not find file in options/);

    const browserUnzip = require("mammoth/browser/unzip.js") as {
      openZip: (options: Record<string, unknown>) => Promise<MammothZip>;
    };
    await expect(browserUnzip.openZip({})).rejects.toThrow(
      /Could not find file in options/
    );
    await expect(
      browserUnzip.openZip({ buffer: Buffer.from(bytes) })
    ).rejects.toThrow(/Could not find file in options/);
    await expect(browserUnzip.openZip({ path: "quay.docx" })).rejects.toThrow(
      /Could not find file in options/
    );

    const opened = await browserUnzip.openZip({ arrayBuffer });
    const xml = String(await opened.read("word/document.xml", "utf-8"));
    expect(xml).toMatch(/Foreword/);
    expect(xml).toMatch(/Chapter One/);

    const padded = Buffer.concat([
      Buffer.alloc(24, 0xab),
      docx,
      Buffer.alloc(8, 0xcd),
    ]);
    const view = padded.subarray(24, 24 + docx.length);
    const input = mammothInput(view);
    expect(input).not.toHaveProperty("path");
    expect(input.arrayBuffer).toBeInstanceOf(ArrayBuffer);
    expect(input.arrayBuffer.byteLength).toBe(docx.length);
    expect(Buffer.from(input.arrayBuffer).equals(docx)).toBe(true);
    expect(Buffer.isBuffer(input.buffer)).toBe(true);

    const fromBrowser = await browserUnzip.openZip(input);
    expect(String(await fromBrowser.read("word/document.xml", "utf-8"))).toMatch(
      /lamps were lit along the quay/
    );
    const raw = await mammoth.extractRawText(input);
    expect(raw.value).toMatch(/Foreword/);
    expect(raw.value).toMatch(/lamps were lit along the quay/);
    const html = await mammoth.convertToHtml(input);
    expect(html.value).toMatch(/Chapter One/);
  });

  it("passes arrayBuffer and buffer into extractDocument", async () => {
    const docx = await buildHeadingDocx();
    const padded = Buffer.concat([
      Buffer.alloc(32, 0x11),
      docx,
      Buffer.alloc(16, 0x22),
    ]);
    const view = padded.subarray(32, 32 + docx.length);
    mammothCalls.length = 0;
    const extracted = await extractDocument(view, "quay.docx", DOCX_MIME);
    expect(extracted.hint.source).toBe("docx-heading");
    expect(extracted.text).toMatch(/lamps were lit along the quay/i);
    const input = mammothCalls[0] as {
      arrayBuffer?: ArrayBuffer;
      buffer?: Buffer;
      path?: string;
    };
    expect(input?.arrayBuffer).toBeInstanceOf(ArrayBuffer);
    expect(input.arrayBuffer?.byteLength).toBe(docx.length);
    expect(Buffer.from(input.arrayBuffer!).equals(docx)).toBe(true);
    expect(Buffer.isBuffer(input.buffer)).toBe(true);
    expect(input.path).toBeUndefined();

    const browserUnzip = require("mammoth/browser/unzip.js") as {
      openZip: (options: unknown) => Promise<MammothZip>;
    };
    const zip = await browserUnzip.openZip(input);
    expect(String(await zip.read("word/document.xml", "utf-8"))).toMatch(
      /Chapter One/
    );
  });

  it("passes arrayBuffer when a Buffer polyfill fails isBuffer", async () => {
    const docx = await buildHeadingDocx();
    const padded = Buffer.concat([
      Buffer.alloc(24, 0xab),
      docx,
      Buffer.alloc(8, 0xcd),
    ]);
    const view = padded.subarray(24, 24 + docx.length);
    const fakeBuffer = { fake: true, byteLength: view.byteLength };
    const fakeFrom = vi.fn(() => fakeBuffer);
    const fakeIsBuffer = vi.fn(() => false);
    let input: ReturnType<typeof mammothInput> | undefined;
    vi.stubGlobal("Buffer", { from: fakeFrom, isBuffer: fakeIsBuffer });
    try {
      expect(Buffer.isBuffer(Buffer.from(view))).toBe(false);
      input = mammothInput(view);
      expect(fakeFrom).toHaveBeenCalled();
      expect(fakeIsBuffer).toHaveBeenCalledWith(fakeBuffer);
      expect(input.arrayBuffer).toBeInstanceOf(ArrayBuffer);
      expect(input.arrayBuffer.byteLength).toBe(docx.length);
      expect(Array.from(new Uint8Array(input.arrayBuffer))).toEqual(
        Array.from(docx)
      );
      expect(input).not.toHaveProperty("buffer");
      expect(input).not.toHaveProperty("path");
    } finally {
      vi.unstubAllGlobals();
    }

    const browserUnzip = require("mammoth/browser/unzip.js") as {
      openZip: (options: Record<string, unknown>) => Promise<MammothZip>;
    };
    await expect(browserUnzip.openZip({ buffer: fakeBuffer })).rejects.toThrow(
      /Could not find file in options/
    );
    const zip = await browserUnzip.openZip({
      arrayBuffer: input!.arrayBuffer,
    });
    const xml = String(await zip.read("word/document.xml", "utf-8"));
    expect(xml).toMatch(/Foreword/);
    expect(xml).toMatch(/lamps were lit along the quay/);
  });
});

/** Uncompressed Type1 PDF with enough prose for MIN_EXTRACTED_CHARS. */
function buildMinimalPdf(text: string): Buffer {
  const safe = text.replace(/\\/g, "\\\\").replace(/[()]/g, "\\$&");
  const stream = `BT /F1 12 Tf 72 720 Td (${safe}) Tj ET`;
  const streamBytes = Buffer.byteLength(stream, "latin1");
  const objects = [
    "1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj",
    "2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj",
    "3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>endobj",
    `4 0 obj<< /Length ${streamBytes} >>stream\n${stream}\nendstream\nendobj`,
    "5 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj",
  ];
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

/** One content stream per page, each visual line on its own `Td`. */
function buildLinedPdf(pages: string[][]): Buffer {
  const pagesId = 2;
  let next = 3;
  const pageRefs: number[] = [];
  const later: { id: number; body: string }[] = [];
  for (const lines of pages) {
    const pageId = next++;
    const contentId = next++;
    pageRefs.push(pageId);
    const cmds = ["BT /F1 12 Tf 72 720 Td"];
    lines.forEach((line, i) => {
      const safe = line.replace(/\\/g, "\\\\").replace(/[()]/g, "\\$&");
      cmds.push(i === 0 ? `(${safe}) Tj` : `0 -18 Td (${safe}) Tj`);
    });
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
  const ordered = new Array<string>(fontId);
  ordered[0] = "1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj";
  ordered[1] =
    `2 0 obj<< /Type /Pages /Kids [${pageRefs.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>endobj`;
  for (const item of later) {
    ordered[item.id - 1] = item.body.replaceAll("FONT", String(fontId));
  }
  ordered[fontId - 1] =
    `${fontId} 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj`;
  return assemblePdf(ordered);
}

/**
 * Helvetica PDF whose ligature glyphs are ordinary letters, replaced by
 * ActualText. pdf.js ignores ActualText, so without the extract fix the
 * shown letters stay and the replacement never appears. The shown letters
 * are deliberately wrong (`diXerent`) so a passing extract must have read
 * ActualText rather than the painted glyph.
 */
function buildActualTextLigaturePdf(): Buffer {
  const filler =
    " The lamps were lit along the quay and the tide was turning before midnight.";
  const stream = [
    "BT /F1 12 Tf 72 720 Td",
    "(di) Tj",
    "/Span << /ActualText (ff) >> BDC (X) Tj EMC",
    "(erent words sit on the page.) Tj",
    "0 -18 Td (The) Tj",
    "/Span << /ActualText (fi) >> BDC ( ) Tj (Y) Tj EMC",
    "(rst ) Tj",
    "/Span << /ActualText (fl) >> BDC (Z) Tj EMC",
    "(ag is raised.) Tj",
    "0 -18 Td (An o) Tj",
    "/Span << /ActualText (ffi) >> BDC (Q) Tj EMC",
    "(ce and a wa) Tj",
    "/Span << /ActualText (ffl) >> BDC (W) Tj EMC",
    "(e.) Tj",
    `0 -18 Td (${filler}) Tj`,
    "ET",
  ].join("\n");
  const streamBytes = Buffer.byteLength(stream, "latin1");
  return assemblePdf([
    "1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj",
    "2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj",
    "3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>endobj",
    `4 0 obj<< /Length ${streamBytes} >>stream\n${stream}\nendstream\nendobj`,
    "5 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj",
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

function epubFixturePath(name: string): string | null {
  const inRepo = join(dirname(fileURLToPath(import.meta.url)), "fixtures/epub", name);
  if (existsSync(inRepo)) return inRepo;
  const live = `/workspace/${name}`;
  return existsSync(live) ? live : null;
}

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

/**
 * EPUB 2 whose first file prints its contents as a linked list between the
 * preface and the chapters, with an NCX that also lists the contents page.
 */
async function buildPrintedTocEpub(): Promise<Uint8Array> {
  const JSZip = (await import("jszip")).default;
  const zip = new JSZip();
  zip.file(
    "META-INF/container.xml",
    `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`
  );
  zip.file(
    "OEBPS/content.opf",
    `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" unique-identifier="bookid" version="2.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Quay</dc:title></metadata><manifest><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/><item id="front" href="front.xhtml" media-type="application/xhtml+xml"/><item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/><item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/></manifest><spine toc="ncx"><itemref idref="front"/><itemref idref="ch1"/><itemref idref="ch2"/></spine></package>`
  );
  zip.file(
    "OEBPS/toc.ncx",
    `<?xml version="1.0"?><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><navMap><navPoint id="n1" playOrder="1"><navLabel><text>Preface</text></navLabel><content src="front.xhtml#preface"/></navPoint><navPoint id="n2" playOrder="2"><navLabel><text>Contents</text></navLabel><content src="front.xhtml#contents-heading"/></navPoint><navPoint id="n3" playOrder="3"><navLabel><text>Chapter One</text></navLabel><content src="ch1.xhtml#chapter-one"/></navPoint><navPoint id="n4" playOrder="4"><navLabel><text>Chapter Two</text></navLabel><content src="ch2.xhtml#chapter-two"/></navPoint></navMap></ncx>`
  );
  zip.file(
    "OEBPS/front.xhtml",
    `<html xmlns="http://www.w3.org/1999/xhtml"><body><p>The Quay</p><p>by A. Writer</p><h2 id="preface">Preface</h2><p>This preface tells how the lamps were lit along the quay, and <a href="ch1.xhtml#chapter-one">Chapter One</a> tells the first night in full.</p><h2 id="contents-heading">Contents</h2><ul><li><a href="front.xhtml#preface">Preface</a> 5</li><li><a href="ch1.xhtml#chapter-one">Chapter One</a> 12</li><li><a href="ch2.xhtml#chapter-two">Chapter Two</a> 30</li></ul><p>Read <a href="ch1.xhtml#chapter-one">Chapter One</a> first, then the rest of the book in order.</p></body></html>`
  );
  zip.file(
    "OEBPS/ch1.xhtml",
    `<html xmlns="http://www.w3.org/1999/xhtml"><body><h2 id="chapter-one">Chapter One</h2><p>The first night on the quay brought the lamps out one by one.</p></body></html>`
  );
  zip.file(
    "OEBPS/ch2.xhtml",
    `<html xmlns="http://www.w3.org/1999/xhtml"><body><h2 id="chapter-two">Chapter Two</h2><p>The second night on the quay was quieter than the first.</p></body></html>`
  );
  return zip.generateAsync({ type: "uint8array" });
}

async function buildChapterEpub(): Promise<Uint8Array> {
  const JSZip = (await import("jszip")).default;
  const zip = new JSZip();
  zip.file(
    "META-INF/container.xml",
    `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`
  );
  zip.file(
    "OEBPS/content.opf",
    `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" unique-identifier="bookid" version="2.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Quay</dc:title></metadata><manifest><item id="nav" href="toc.xhtml" media-type="application/xhtml+xml"/><item id="fore" href="fore.xhtml" media-type="application/xhtml+xml"/><item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="nav"/><itemref idref="fore"/><itemref idref="ch1"/></spine></package>`
  );
  zip.file(
    "OEBPS/toc.xhtml",
    `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Contents</h1><p>contents filler that must not be narrated as a chapter.</p></body></html>`
  );
  zip.file(
    "OEBPS/fore.xhtml",
    `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Foreword</h1><p>The lamps were lit along the quay and the tide was turning before midnight.</p></body></html>`
  );
  zip.file(
    "OEBPS/ch1.xhtml",
    `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Chapter One</h1><p>Night settled over the harbour and the boats were still for a long while.</p></body></html>`
  );
  return zip.generateAsync({ type: "uint8array" });
}

async function buildHeadingDocx(): Promise<Buffer> {
  const JSZip = (await import("jszip")).default;
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`
  );
  zip.file(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`
  );
  zip.file(
    "word/_rels/document.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`
  );
  zip.file(
    "word/styles.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="Heading 1"/>
  </w:style>
</w:styles>`
  );
  zip.file(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Foreword</w:t></w:r></w:p>
    <w:p><w:r><w:t>The lamps were lit along the quay and the tide was turning before midnight.</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Chapter One</w:t></w:r></w:p>
    <w:p><w:r><w:t>Night settled over the harbour and the boats were still for a long while.</w:t></w:r></w:p>
  </w:body>
</w:document>`
  );
  return zip.generateAsync({ type: "nodebuffer" });
}

/** EPUB 2 with an NCX and class-based chapter titles (no h1–h3 anywhere). */
async function buildNcxEpub(): Promise<Uint8Array> {
  const JSZip = (await import("jszip")).default;
  const zip = new JSZip();
  zip.file(
    "META-INF/container.xml",
    `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`
  );
  zip.file(
    "OEBPS/content.opf",
    `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" unique-identifier="bookid" version="2.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Battling</dc:title></metadata><manifest><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/><item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/><item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/><item id="ch3" href="ch3.xhtml" media-type="application/xhtml+xml"/></manifest><spine toc="ncx"><itemref idref="ch1"/><itemref idref="ch2"/><itemref idref="ch3"/></spine></package>`
  );
  zip.file(
    "OEBPS/toc.ncx",
    `<?xml version="1.0"?><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><navMap><navPoint id="n1" playOrder="1"><navLabel><text>Chapter 1: The Escalation to Extremes</text></navLabel><content src="ch1.xhtml"/></navPoint><navPoint id="n2" playOrder="2"><navLabel><text>Chapter 2: Clausewitz and Hegel</text></navLabel><content src="ch2.xhtml"/></navPoint><navPoint id="n3" playOrder="3"><navLabel><text>Chapter 3: Duel and Reciprocity</text></navLabel><content src="ch3.xhtml"/></navPoint></navMap></ncx>`
  );
  zip.file(
    "OEBPS/ch1.xhtml",
    `<html xmlns="http://www.w3.org/1999/xhtml"><body><p class="chapter-title">1</p><p>The escalation to extremes opens the argument of the book in full.</p></body></html>`
  );
  zip.file(
    "OEBPS/ch2.xhtml",
    `<html xmlns="http://www.w3.org/1999/xhtml"><body><p class="chapter-title">2</p><p>Clausewitz and Hegel continue the argument in a full paragraph.</p></body></html>`
  );
  zip.file(
    "OEBPS/ch3.xhtml",
    `<html xmlns="http://www.w3.org/1999/xhtml"><body><p class="chapter-title">3</p><p>Duel and reciprocity close the argument of the book in full.</p></body></html>`
  );
  return zip.generateAsync({ type: "uint8array" });
}

/** EPUB 3 with a nav document; one entry points at an in-file fragment. */
async function buildNavEpub(): Promise<Uint8Array> {
  const JSZip = (await import("jszip")).default;
  const zip = new JSZip();
  zip.file(
    "META-INF/container.xml",
    `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`
  );
  zip.file(
    "OEBPS/content.opf",
    `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" unique-identifier="bookid" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Nav</dc:title></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="p1" href="part1.xhtml" media-type="application/xhtml+xml"/><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="p1"/><itemref idref="c1"/><itemref idref="c2"/></spine></package>`
  );
  zip.file(
    "OEBPS/nav.xhtml",
    `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol><li><a href="part1.xhtml">Part One</a><ol><li><a href="ch1.xhtml#start">Chapter One</a></li><li><a href="ch2.xhtml">Chapter Two</a></li></ol></li></ol></nav></body></html>`
  );
  zip.file(
    "OEBPS/part1.xhtml",
    `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Part One</h1><p>The first part opens the book with a full paragraph of reading.</p></body></html>`
  );
  zip.file(
    "OEBPS/ch1.xhtml",
    `<html xmlns="http://www.w3.org/1999/xhtml"><body><p id="start">Chapter One begins</p><p>The lamps were lit along the quay and the tide was turning.</p></body></html>`
  );
  zip.file(
    "OEBPS/ch2.xhtml",
    `<html xmlns="http://www.w3.org/1999/xhtml"><body><h2>Chapter Two</h2><p>Night settled over the harbour and the boats were still.</p></body></html>`
  );
  return zip.generateAsync({ type: "uint8array" });
}

const DOCX_PARTS = {
  contentTypes: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`,
  rels: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`,
  docRels: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`,
};

async function buildDocx(styles: string, document: string): Promise<Buffer> {
  const JSZip = (await import("jszip")).default;
  const zip = new JSZip();
  zip.file("[Content_Types].xml", DOCX_PARTS.contentTypes);
  zip.file("_rels/.rels", DOCX_PARTS.rels);
  zip.file("word/_rels/document.xml.rels", DOCX_PARTS.docRels);
  zip.file("word/styles.xml", styles);
  zip.file("word/document.xml", document);
  return zip.generateAsync({ type: "nodebuffer" });
}

/** A DOCX whose outline is two Title-styled paragraphs. */
function buildTitleDocx(): Promise<Buffer> {
  return buildDocx(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:styleId="Title">
    <w:name w:val="Title"/>
  </w:style>
</w:styles>`,
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>The Harbour at Dawn</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>A Preface</w:t></w:r></w:p>
    <w:p><w:r><w:t>The lamps were lit along the quay and the tide was turning before midnight.</w:t></w:r></w:p>
  </w:body>
</w:document>`
  );
}

/** A DOCX whose only structure is short fully-bold paragraphs. */
function buildBoldDocx(): Promise<Buffer> {
  const bold = (text: string) =>
    `<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>${text}</w:t></w:r></w:p>`;
  const body = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
  return buildDocx(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>`,
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${bold("Chapter One")}
    ${body("The lamps were lit along the quay and the tide was turning before midnight.")}
    ${bold("Chapter Two")}
    ${body("Night settled over the harbour and the boats were still for a long while.")}
    ${bold("Chapter Three")}
    ${body("The return brought the boat back into the harbour before the morning came.")}
  </w:body>
</w:document>`
  );
}