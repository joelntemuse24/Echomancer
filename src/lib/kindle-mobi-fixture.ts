/**
 * Minimal uncompressed MOBI6 fixture for tests.
 *
 * The file is a PalmDOC database with a MOBI header, one HTML text record,
 * a guide reference to the contents page, and `a[filepos]` TOC links.
 * It is not a Calibre export and it is not DRM-wrapped unless asked.
 */

function pdbName(name: string): Buffer {
  const buf = Buffer.alloc(32);
  buf.write(name.slice(0, 31), 0, "ascii");
  return buf;
}

export type MobiFixtureChapter = { title: string; body: string };

const OFFSET_WIDTH = 10;

function padOffset(n: number): string {
  return String(Math.max(0, n)).padStart(OFFSET_WIDTH, "0");
}

export function buildMobi6Fixture(opts: {
  title?: string;
  chapters: MobiFixtureChapter[];
  encryption?: number;
  /** When false, chapters share one section so TOC offsets must land mid-file. */
  pageBreaks?: boolean;
  /** When false, omit the guide TOC so extract falls back to heading blocks. */
  toc?: boolean;
}): Uint8Array {
  const title = opts.title ?? "Quay";
  const encryption = opts.encryption ?? 0;
  const pageBreaks = opts.pageBreaks ?? true;
  const includeToc = opts.toc ?? true;
  const zero = "0".repeat(OFFSET_WIDTH);

  const tocLinks = opts.chapters
    .map((chapter) => `<p><a filepos="${zero}">${escapeHtml(chapter.title)}</a></p>`)
    .join("");
  const chapterHtml = opts.chapters
    .map((chapter, index) => {
      const br = pageBreaks || index === 0 ? "<mbp:pagebreak/>" : "";
      return `${br}<h1>${escapeHtml(chapter.title)}</h1><p>${escapeHtml(chapter.body)}</p>`;
    })
    .join("");

  const html =
    `<html><head>` +
    (includeToc
      ? `<guide><reference type="toc" title="Table of Contents" filepos="${zero}"/></guide>`
      : "") +
    `</head><body>` +
    `<h1>${escapeHtml(title)}</h1><p>Title page of the fixture book.</p>` +
    (includeToc
      ? `<mbp:pagebreak/><a id="toc"></a><h1>Table of Contents</h1>${tocLinks}`
      : "") +
    chapterHtml +
    `</body></html>`;

  const encoder = new TextEncoder();
  const find = (source: string, needle: string, from = 0): number => {
    const bytes = encoder.encode(source);
    const n = encoder.encode(needle);
    outer: for (let i = from; i <= bytes.length - n.length; i++) {
      for (let j = 0; j < n.length; j++) {
        if (bytes[i + j] !== n[j]) continue outer;
      }
      return i;
    }
    return -1;
  };

  const tocAt = find(html, `<a id="toc"></a>`);
  const chapterAt = opts.chapters.map((chapter) => {
    const needle = `<h1>${escapeHtml(chapter.title)}</h1>`;
    const inToc = find(html, needle, 0);
    const inBody = find(html, needle, Math.max(tocAt, inToc) + 1);
    return inBody >= 0 ? inBody : inToc;
  });

  let patched = html;
  if (includeToc) {
    patched = patched.replace(`filepos="${zero}"`, `filepos="${padOffset(tocAt)}"`);
    for (const at of chapterAt) {
      patched = patched.replace(`filepos="${zero}"`, `filepos="${padOffset(at)}"`);
    }
  }

  const text = encoder.encode(patched);
  const titleBytes = encoder.encode(title);

  const headerLength = 248;
  const titleOffset = 16 + headerLength;
  const record0 = Buffer.alloc(titleOffset + titleBytes.length);
  record0.writeUInt16BE(1, 0);
  record0.writeUInt32BE(text.length, 4);
  record0.writeUInt16BE(1, 8);
  record0.writeUInt16BE(4096, 10);
  record0.writeUInt16BE(encryption, 12);
  record0.write("MOBI", 16, "ascii");
  record0.writeUInt32BE(headerLength, 20);
  record0.writeUInt32BE(2, 24);
  record0.writeUInt32BE(65001, 28);
  record0.writeUInt32BE(1, 32);
  record0.writeUInt32BE(6, 36);
  record0.writeUInt32BE(titleOffset, 84);
  record0.writeUInt32BE(titleBytes.length, 88);
  record0.writeUInt32BE(0xffffffff, 108);
  record0.writeUInt32BE(0xffffffff, 112);
  record0.writeUInt32BE(0, 116);
  record0.writeUInt32BE(0, 128);
  record0.writeUInt32BE(0, 240);
  record0.writeUInt32BE(0xffffffff, 244);
  Buffer.from(titleBytes).copy(record0, titleOffset);

  const records = [record0, Buffer.from(text)];
  const headerSize = 78 + records.length * 8;
  let offset = headerSize;
  const offsets = records.map((record) => {
    const at = offset;
    offset += record.length;
    return at;
  });

  const out = Buffer.alloc(offset);
  pdbName(title).copy(out, 0);
  out.write("BOOK", 60, "ascii");
  out.write("MOBI", 64, "ascii");
  out.writeUInt16BE(records.length, 76);
  records.forEach((record, i) => {
    out.writeUInt32BE(offsets[i]!, 78 + i * 8);
    record.copy(out, offsets[i]!);
  });
  return new Uint8Array(out);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
