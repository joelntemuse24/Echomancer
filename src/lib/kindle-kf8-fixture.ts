/**
 * Minimal uncompressed KF8 fixture for tests.
 *
 * One skeleton holds every chapter fragment, so NCX `kindle:pos` offsets have
 * to land on the fragment inside that section rather than on the section start.
 */

import type { MobiFixtureChapter } from "@/lib/kindle-mobi-fixture";

function pdbName(name: string): Buffer {
  const buf = Buffer.alloc(32);
  buf.write(name.slice(0, 31), "ascii");
  return buf;
}

function varlen(value: number): Buffer {
  if (value < 0) throw new Error("varlen expects a non-negative integer");
  const bytes = [((value & 0x7f) | 0x80)];
  let rest = value >> 7;
  while (rest > 0) {
    bytes.unshift(rest & 0x7f);
    rest >>= 7;
  }
  return Buffer.from(bytes);
}

function cncxRecord(strings: string[]): Buffer {
  const parts: Buffer[] = [];
  for (const value of strings) {
    const bytes = Buffer.from(value, "utf8");
    parts.push(varlen(bytes.length), bytes);
  }
  return Buffer.concat(parts);
}

function indxHeader(opts: {
  idxt: number;
  numRecords: number;
  total: number;
  numCncx: number;
}): Buffer {
  const header = Buffer.alloc(192);
  header.write("INDX", 0, "ascii");
  header.writeUInt32BE(192, 4);
  header.writeUInt32BE(opts.idxt, 20);
  header.writeUInt32BE(opts.numRecords, 24);
  header.writeUInt32BE(65001, 28);
  header.writeUInt32BE(opts.total, 36);
  header.writeUInt32BE(opts.numCncx, 52);
  return header;
}

function tagx(tags: number[][]): Buffer {
  const body = Buffer.alloc(12 + tags.length * 4);
  body.write("TAGX", 0, "ascii");
  body.writeUInt32BE(body.length, 4);
  body.writeUInt32BE(1, 8);
  tags.forEach((tag, i) => {
    body[12 + i * 4] = tag[0]!;
    body[13 + i * 4] = tag[1]!;
    body[14 + i * 4] = tag[2]!;
    body[15 + i * 4] = tag[3]!;
  });
  return body;
}

function indexRecord(entries: Buffer[]): Buffer {
  const header = indxHeader({
    idxt: 0,
    numRecords: entries.length,
    total: entries.length,
    numCncx: 0,
  });
  const payload = Buffer.concat(entries);
  const idxt = Buffer.alloc(4 + entries.length * 2);
  idxt.write("IDXT", 0, "ascii");
  let offset = 192;
  entries.forEach((entry, i) => {
    idxt.writeUInt16BE(offset, 4 + i * 2);
    offset += entry.length;
  });
  header.writeUInt32BE(192 + payload.length, 20);
  return Buffer.concat([header, payload, idxt]);
}

function masterIndex(opts: { total: number; numCncx: number; tags: number[][] }): Buffer {
  const header = indxHeader({
    idxt: 0,
    numRecords: 1,
    total: opts.total,
    numCncx: opts.numCncx,
  });
  return Buffer.concat([header, tagx(opts.tags)]);
}

function entry(name: string, control: number, values: number[]): Buffer {
  const nameBytes = Buffer.from(name, "utf8");
  return Buffer.concat([
    Buffer.from([nameBytes.length]),
    nameBytes,
    Buffer.from([control]),
    ...values.map((value) => varlen(value)),
  ]);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function buildKf8Fixture(opts: {
  title?: string;
  chapters: MobiFixtureChapter[];
}): Uint8Array {
  const title = opts.title ?? "Quay";
  const skeleton = Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?>` +
      `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>${escapeHtml(title)}</title></head>` +
      `<body></body></html>`,
    "utf8"
  );
  const insertAt = skeleton.indexOf("</body>");
  const fragments = opts.chapters.map((chapter, index) =>
    Buffer.from(
      `<h1 id="ch${index + 1}">${escapeHtml(chapter.title)}</h1><p>${escapeHtml(chapter.body)}</p>`,
      "utf8"
    )
  );

  const fragOffsets: number[] = [];
  let fragCursor = 0;
  for (const fragment of fragments) {
    fragOffsets.push(fragCursor);
    fragCursor += fragment.length;
  }
  const raw = Buffer.concat([skeleton, ...fragments]);

  const skelTags = [
    [1, 1, 1, 0],
    [6, 2, 2, 0],
    [0, 0, 0, 1],
  ];
  const fragTags = [
    [2, 1, 1, 0],
    [4, 1, 2, 0],
    [6, 2, 4, 0],
    [0, 0, 0, 1],
  ];
  const ncxTags = [
    [3, 1, 1, 0],
    [4, 1, 2, 0],
    [6, 2, 4, 0],
    [0, 0, 0, 1],
  ];

  const skelMaster = masterIndex({ total: 1, numCncx: 0, tags: skelTags });
  const skelData = indexRecord([
    entry("SKEL0000000000", 0x03, [fragments.length, 0, skeleton.length]),
  ]);

  const fragSelectors = fragments.map((_, index) => `P-//*[@id='ch${index + 1}']`);
  let cncxAt = 0;
  const fragEntries = fragments.map((fragment, index) => {
    const selectorAt = cncxAt;
    cncxAt += varlen(Buffer.byteLength(fragSelectors[index]!)).length + Buffer.byteLength(fragSelectors[index]!);
    const insertOffset = insertAt + fragOffsets[index]!;
    return entry(String(insertOffset), 0x07, [
      selectorAt,
      index,
      fragOffsets[index]!,
      fragment.length,
    ]);
  });
  const fragMaster = masterIndex({
    total: fragments.length,
    numCncx: 1,
    tags: fragTags,
  });
  const fragData = indexRecord(fragEntries);
  const fragCncx = cncxRecord(fragSelectors);

  let labelAt = 0;
  const ncxEntries = opts.chapters.map((chapter, index) => {
    const at = labelAt;
    const labelBytes = Buffer.byteLength(chapter.title);
    labelAt += varlen(labelBytes).length + labelBytes;
    return entry(String(index).padStart(2, "0"), 0x07, [at, 0, index, 0]);
  });
  const ncxMaster = masterIndex({
    total: opts.chapters.length,
    numCncx: 1,
    tags: ncxTags,
  });
  const ncxData = indexRecord(ncxEntries);
  const ncxCncx = cncxRecord(opts.chapters.map((chapter) => chapter.title));

  const fdst = Buffer.alloc(20);
  fdst.write("FDST", 0, "ascii");
  fdst.writeUInt32BE(12, 4);
  fdst.writeUInt32BE(1, 8);
  fdst.writeUInt32BE(0, 12);
  fdst.writeUInt32BE(raw.length, 16);

  const titleBytes = Buffer.from(title, "utf8");
  const headerLength = 264;
  const exth = Buffer.alloc(12 + 8 + titleBytes.length);
  exth.write("EXTH", 0, "ascii");
  exth.writeUInt32BE(exth.length, 4);
  exth.writeUInt32BE(1, 8);
  exth.writeUInt32BE(503, 12);
  exth.writeUInt32BE(8 + titleBytes.length, 16);
  titleBytes.copy(exth, 20);
  const titleOffset = 16 + headerLength + exth.length;
  const record0 = Buffer.alloc(titleOffset + titleBytes.length);
  record0.writeUInt16BE(1, 0);
  record0.writeUInt32BE(raw.length, 4);
  record0.writeUInt16BE(1, 8);
  record0.writeUInt16BE(4096, 10);
  record0.writeUInt16BE(0, 12);
  record0.write("MOBI", 16, "ascii");
  record0.writeUInt32BE(headerLength, 20);
  record0.writeUInt32BE(2, 24);
  record0.writeUInt32BE(65001, 28);
  record0.writeUInt32BE(1, 32);
  record0.writeUInt32BE(8, 36);
  record0.writeUInt32BE(titleOffset, 84);
  record0.writeUInt32BE(titleBytes.length, 88);
  record0.writeUInt32BE(0xffffffff, 108);
  record0.writeUInt32BE(0xffffffff, 112);
  record0.writeUInt32BE(0, 116);
  record0.writeUInt32BE(0b100_0000, 128);
  record0.writeUInt32BE(0, 240);
  exth.copy(record0, 16 + headerLength);
  titleBytes.copy(record0, titleOffset);

  const records = [
    record0,
    raw,
    fdst,
    skelMaster,
    skelData,
    fragMaster,
    fragData,
    fragCncx,
    ncxMaster,
    ncxData,
    ncxCncx,
  ];

  // Record indexes: 3 skel, 5 frag, 2 fdst, 8 ncx.
  record0.writeUInt32BE(2, 192);
  record0.writeUInt32BE(1, 196);
  record0.writeUInt32BE(8, 244);
  record0.writeUInt32BE(5, 248);
  record0.writeUInt32BE(3, 252);
  record0.writeUInt32BE(0xffffffff, 260);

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
