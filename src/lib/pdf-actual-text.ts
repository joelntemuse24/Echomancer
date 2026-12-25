/**
 * pdf.js ignores `/ActualText` and, for a ligature glyph whose ToUnicode map
 * is U+0000, emits a NUL. The replacement text lives on the marked-content
 * span (`/Span << /ActualText (ff) >> BDC`). This reader walks each page's
 * content in paint order and returns one entry per BMC/BDC, with the
 * ActualText string when the span has one.
 *
 * A parse failure returns null. Extraction then keeps the pdf.js text rather
 * than failing the book. Encrypted files are left to pdf.js.
 */

export type MarkedActualText = string | null;

type PdfValue =
  | { kind: "null" }
  | { kind: "bool"; value: boolean }
  | { kind: "num"; value: number }
  | { kind: "name"; value: string }
  | { kind: "str"; value: Uint8Array }
  | { kind: "arr"; value: PdfValue[] }
  | { kind: "dict"; value: Map<string, PdfValue> }
  | { kind: "ref"; num: number; gen: number }
  | { kind: "op"; value: string };

type XrefEntry =
  | { kind: "offset"; offset: number }
  | { kind: "compressed"; stream: number; index: number };

const PDF_DOC_ENCODING_80: Record<number, number> = {
  0x80: 0x2022,
  0x81: 0x2020,
  0x82: 0x2021,
  0x83: 0x2026,
  0x84: 0x2014,
  0x85: 0x2013,
  0x86: 0x0192,
  0x87: 0x2044,
  0x88: 0x2039,
  0x89: 0x203a,
  0x8a: 0x2212,
  0x8b: 0x2030,
  0x8c: 0x201e,
  0x8d: 0x201c,
  0x8e: 0x201d,
  0x8f: 0x2018,
  0x90: 0x2019,
  0x91: 0x201a,
  0x92: 0x2122,
  0x93: 0xfb01,
  0x94: 0xfb02,
  0x95: 0x0141,
  0x96: 0x0152,
  0x97: 0x0160,
  0x98: 0x0178,
  0x99: 0x017d,
  0x9a: 0x0131,
  0x9b: 0x0142,
  0x9c: 0x0153,
  0x9d: 0x0161,
  0x9e: 0x017e,
  0xa0: 0x20ac,
};

/**
 * Replace each marked-content span with its ActualText. `spans` is one entry
 * per BMC/BDC, in the same order pdf.js emits them. A count mismatch leaves
 * the text items unchanged so a partial parse cannot assign the wrong letters.
 * Empty items and whitespace-only items stay in place, including an empty
 * item whose `hasEOL` is the line break in front of a ligature.
 */
export function applyMarkedActualText(
  items: unknown[],
  spans: MarkedActualText[] | null | undefined
): unknown[] {
  if (!spans) return items;
  let begins = 0;
  for (const item of items) {
    if (markedKind(item) === "begin") begins++;
  }
  if (begins !== spans.length) return items;

  const stack: Array<{ actual: string | null; held: unknown[] }> = [];
  let spanAt = 0;
  const out: unknown[] = [];
  const flush = (frame: { actual: string | null; held: unknown[] }) => {
    if (frame.actual == null || frame.held.length === 0) {
      out.push(...frame.held);
      frame.held = [];
      return;
    }
    const glyphs = frame.held.filter((held) => !isSpacerItem(held));
    if (glyphs.length === 0) {
      out.push(...frame.held);
      frame.held = [];
      return;
    }
    const original = glyphs
      .map((held) =>
        held && typeof held === "object" && "str" in held && typeof held.str === "string"
          ? held.str
          : ""
      )
      .join("");
    const lead = original.match(/^\s+/)?.[0] ?? "";
    const trail = original.match(/\s+$/)?.[0] ?? "";
    let text = frame.actual;
    if (lead && !/^\s/.test(text)) text = lead + text;
    if (trail && !/\s$/.test(text)) text += trail;
    const anchor = glyphs[0];
    const eol = glyphs.some(
      (held) => held && typeof held === "object" && "hasEOL" in held && Boolean(held.hasEOL)
    );
    const replacement =
      anchor && typeof anchor === "object" ? { ...anchor, str: text, hasEOL: eol } : { str: text };
    let placed = false;
    for (const held of frame.held) {
      if (isSpacerItem(held)) {
        out.push(held);
        continue;
      }
      if (!placed) {
        out.push(replacement);
        placed = true;
      }
    }
    frame.held = [];
  };
  for (const item of items) {
    const kind = markedKind(item);
    if (kind === "begin") {
      stack.push({ actual: spans[spanAt++] ?? null, held: [] });
      out.push(item);
      continue;
    }
    if (kind === "end") {
      const frame = stack.pop();
      if (frame) flush(frame);
      out.push(item);
      continue;
    }
    if (!item || typeof item !== "object" || !("str" in item) || typeof item.str !== "string") {
      out.push(item);
      continue;
    }
    const frame = replacementFrame(stack);
    if (!frame) {
      out.push(item);
      continue;
    }
    frame.held.push(item);
  }
  for (const frame of stack) flush(frame);
  return out;
}

/** Put ActualText into a fallback page string that still holds the NUL glyphs. */
export function replaceNulGlyphsWithActualText(
  pageText: string,
  spans: MarkedActualText[] | null | undefined
): string {
  if (!spans || !pageText.includes("\u0000")) return pageText;
  const letters = spans.filter((span): span is string => span != null);
  let nuls = 0;
  for (const ch of pageText) if (ch === "\u0000") nuls++;
  if (nuls !== letters.length) return pageText;
  let i = 0;
  return pageText.replace(/\u0000/g, () => letters[i++] ?? "");
}

/** Empty items and whitespace-only items carry line breaks and word spaces. */
function isSpacerItem(item: unknown): boolean {
  if (!item || typeof item !== "object" || !("str" in item) || typeof item.str !== "string") {
    return false;
  }
  return item.str.trim() === "";
}

function markedKind(item: unknown): "begin" | "end" | null {
  if (!item || typeof item !== "object" || !("type" in item)) return null;
  const type = item.type;
  if (type === "beginMarkedContent" || type === "beginMarkedContentProps") return "begin";
  if (type === "endMarkedContent") return "end";
  return null;
}

function replacementFrame(
  stack: Array<{ actual: string | null; held: unknown[] }>
): { actual: string; held: unknown[] } | null {
  for (const frame of stack) {
    if (frame.actual != null) return frame as { actual: string; held: unknown[] };
  }
  return null;
}

export async function pdfMarkedActualTextByPage(
  bytes: Uint8Array
): Promise<MarkedActualText[][] | null> {
  try {
    const doc = await PdfFile.open(bytes);
    if (!doc || doc.encrypted) return null;
    const pages = await doc.pageDicts();
    if (pages.length === 0) return null;
    const out: MarkedActualText[][] = [];
    for (const page of pages) {
      out.push(await doc.markedTextOnPage(page));
    }
    return out;
  } catch {
    return null;
  }
}

class PdfFile {
  private readonly bytes: Uint8Array;
  private readonly xref = new Map<number, XrefEntry>();
  private readonly cache = new Map<number, PdfValue>();
  private readonly streams = new Map<number, Uint8Array>();
  encrypted = false;
  private root: PdfValue | null = null;

  private constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  static async open(bytes: Uint8Array): Promise<PdfFile | null> {
    const file = new PdfFile(bytes);
    const start = findStartXref(bytes);
    if (start == null) return null;
    await file.readXrefChain(start);
    const trailer = file.trailer;
    if (!trailer) return null;
    if (trailer.get("Encrypt")) file.encrypted = true;
    const root = trailer.get("Root");
    if (!root) return null;
    file.root = await file.resolve(root);
    return file;
  }

  private trailer: Map<string, PdfValue> | null = null;

  async pageDicts(): Promise<Map<string, PdfValue>[]> {
    if (!this.root || this.root.kind !== "dict") return [];
    const pagesRef = this.root.value.get("Pages");
    if (!pagesRef) return [];
    const pages = await this.resolve(pagesRef);
    const out: Map<string, PdfValue>[] = [];
    await this.walkPages(pages, out, new Set());
    return out;
  }

  async markedTextOnPage(page: Map<string, PdfValue>): Promise<MarkedActualText[]> {
    const resources = await this.inherited(page, "Resources");
    const content = await this.pageContent(page);
    const spans: MarkedActualText[] = [];
    await this.walkContent(content, resources, spans, 0);
    return spans;
  }

  private async walkPages(
    node: PdfValue,
    out: Map<string, PdfValue>[],
    seen: Set<number>
  ): Promise<void> {
    if (node.kind !== "dict") return;
    const type = nameOf(node.value.get("Type"));
    const kids = node.value.get("Kids");
    if (type === "Pages" || kids) {
      const resolvedKids = kids ? await this.resolve(kids) : null;
      if (!resolvedKids || resolvedKids.kind !== "arr") return;
      for (const kid of resolvedKids.value) {
        if (kid.kind === "ref") {
          if (seen.has(kid.num)) continue;
          seen.add(kid.num);
        }
        await this.walkPages(await this.resolve(kid), out, seen);
      }
      return;
    }
    out.push(node.value);
  }

  private async inherited(
    dict: Map<string, PdfValue>,
    key: string
  ): Promise<Map<string, PdfValue> | null> {
    let current: Map<string, PdfValue> | null = dict;
    const seen = new Set<Map<string, PdfValue>>();
    while (current && !seen.has(current)) {
      seen.add(current);
      const value = current.get(key);
      if (value) {
        const resolved = await this.resolve(value);
        return resolved.kind === "dict" ? resolved.value : null;
      }
      const parent = current.get("Parent");
      if (!parent) return null;
      const resolved = await this.resolve(parent);
      current = resolved.kind === "dict" ? resolved.value : null;
    }
    return null;
  }

  private async pageContent(page: Map<string, PdfValue>): Promise<Uint8Array> {
    const contents = page.get("Contents");
    if (!contents) return new Uint8Array();
    const resolved = await this.resolve(contents);
    if (resolved.kind === "arr") {
      const parts: Uint8Array[] = [];
      for (const item of resolved.value) {
        parts.push(await this.streamBytes(item));
        parts.push(Uint8Array.of(0x0a));
      }
      return concatBytes(parts);
    }
    return this.streamBytes(contents);
  }

  private async walkContent(
    content: Uint8Array,
    resources: Map<string, PdfValue> | null,
    spans: MarkedActualText[],
    depth: number
  ): Promise<void> {
    if (depth > 8) return;
    const lexer = new PdfLexer(content);
    const stack: PdfValue[] = [];
    while (true) {
      const token = lexer.next();
      if (!token) break;
      if (token.kind !== "op") {
        stack.push(token);
        continue;
      }
      const op = token.value;
      if (op === "BMC") {
        spans.push(null);
        stack.length = 0;
        continue;
      }
      if (op === "BDC") {
        const props = stack.pop();
        stack.pop();
        spans.push(await this.actualTextOf(props, resources));
        stack.length = 0;
        continue;
      }
      if (op === "Do") {
        const name = stack.pop();
        stack.length = 0;
        if (name?.kind === "name") {
          await this.walkForm(name.value, resources, spans, depth + 1);
        }
        continue;
      }
      stack.length = 0;
    }
  }

  private async walkForm(
    name: string,
    resources: Map<string, PdfValue> | null,
    spans: MarkedActualText[],
    depth: number
  ): Promise<void> {
    if (!resources) return;
    const xobjects = resources.get("XObject");
    if (!xobjects) return;
    const resolved = await this.resolve(xobjects);
    if (resolved.kind !== "dict") return;
    const formRef = resolved.value.get(name);
    if (!formRef) return;
    // Image XObjects are often DCTDecode. Read the subtype from the dictionary
    // and leave the stream undecoded unless this Do target is a Form.
    const formDict = await this.peekObjectDict(formRef);
    if (!formDict) return;
    if (nameOf(formDict.get("Subtype")) !== "Form") return;
    const formResources =
      (await this.dictOf(formDict.get("Resources"))) ?? resources;
    const bytes = await this.streamBytes(formRef);
    await this.walkContent(bytes, formResources, spans, depth);
  }

  private async actualTextOf(
    props: PdfValue | undefined,
    resources: Map<string, PdfValue> | null
  ): Promise<MarkedActualText> {
    if (!props) return null;
    let dict: Map<string, PdfValue> | null = null;
    if (props.kind === "dict") dict = props.value;
    else if (props.kind === "name" && resources) {
      const properties = await this.dictOf(resources.get("Properties"));
      const named = properties?.get(props.value);
      dict = named ? await this.dictOf(named) : null;
    }
    if (!dict) return null;
    const actual = dict.get("ActualText");
    if (!actual) return null;
    const resolved = await this.resolve(actual);
    if (resolved.kind !== "str") return null;
    return decodePdfText(resolved.value);
  }

  private async dictOf(
    value: PdfValue | undefined
  ): Promise<Map<string, PdfValue> | null> {
    if (!value) return null;
    const resolved = await this.resolve(value);
    return resolved.kind === "dict" ? resolved.value : null;
  }

  /** Dictionary of an indirect object, without decoding its stream. */
  private async peekObjectDict(
    value: PdfValue
  ): Promise<Map<string, PdfValue> | null> {
    if (value.kind === "dict") return value.value;
    if (value.kind !== "ref") return null;
    const cached = this.cache.get(value.num);
    if (cached) return cached.kind === "dict" ? cached.value : null;
    const entry = this.xref.get(value.num);
    if (!entry) return null;
    if (entry.kind === "compressed") {
      await this.loadObjectStream(entry.stream);
      const loaded = this.cache.get(value.num);
      return loaded?.kind === "dict" ? loaded.value : null;
    }
    return this.parseIndirectDict(entry.offset);
  }

  private async parseIndirectDict(
    offset: number
  ): Promise<Map<string, PdfValue> | null> {
    const lexer = new PdfLexer(this.bytes, offset);
    const num = lexer.next();
    const gen = lexer.next();
    const obj = lexer.next();
    if (num?.kind !== "num" || gen?.kind !== "num" || obj?.kind !== "op" || obj.value !== "obj") {
      return null;
    }
    const value = lexer.nextValue();
    return value?.kind === "dict" ? value.value : null;
  }

  private async streamBytes(value: PdfValue): Promise<Uint8Array> {
    if (value.kind === "ref") {
      const cached = this.streams.get(value.num);
      if (cached) return cached;
      const loaded = await this.loadObject(value.num);
      const bytes = this.streams.get(value.num);
      if (bytes) return bytes;
      if (loaded.kind === "dict") return new Uint8Array();
      return new Uint8Array();
    }
    return new Uint8Array();
  }

  private async resolve(value: PdfValue): Promise<PdfValue> {
    if (value.kind !== "ref") return value;
    return this.loadObject(value.num);
  }

  private async loadObject(num: number): Promise<PdfValue> {
    const cached = this.cache.get(num);
    if (cached) return cached;
    const entry = this.xref.get(num);
    if (!entry) {
      const missing: PdfValue = { kind: "null" };
      this.cache.set(num, missing);
      return missing;
    }
    if (entry.kind === "compressed") {
      await this.loadObjectStream(entry.stream);
      return this.cache.get(num) ?? { kind: "null" };
    }
    const parsed = await this.parseIndirect(entry.offset);
    this.cache.set(num, parsed.value);
    if (parsed.stream) this.streams.set(num, parsed.stream);
    return parsed.value;
  }

  private async loadObjectStream(streamNum: number): Promise<void> {
    const streamObj = await this.loadObject(streamNum);
    const bytes = this.streams.get(streamNum);
    if (!bytes || streamObj.kind !== "dict") return;
    const n = numberOf(streamObj.value.get("N")) ?? 0;
    const first = numberOf(streamObj.value.get("First")) ?? 0;
    const lexer = new PdfLexer(bytes);
    const pairs: Array<{ num: number; offset: number }> = [];
    for (let i = 0; i < n; i++) {
      const num = lexer.next();
      const offset = lexer.next();
      if (num?.kind !== "num" || offset?.kind !== "num") break;
      pairs.push({ num: num.value, offset: offset.value });
    }
    for (const pair of pairs) {
      if (this.cache.has(pair.num)) continue;
      const inner = new PdfLexer(bytes.subarray(first + pair.offset));
      const value = inner.nextValue();
      if (value) this.cache.set(pair.num, value);
    }
  }

  private async parseIndirect(
    offset: number
  ): Promise<{ value: PdfValue; stream: Uint8Array | null }> {
    const lexer = new PdfLexer(this.bytes, offset);
    const num = lexer.next();
    const gen = lexer.next();
    const obj = lexer.next();
    if (num?.kind !== "num" || gen?.kind !== "num" || obj?.kind !== "op" || obj.value !== "obj") {
      return { value: { kind: "null" }, stream: null };
    }
    const value = lexer.nextValue() ?? { kind: "null" };
    const maybeStream = lexer.next();
    if (!maybeStream || maybeStream.kind !== "op" || maybeStream.value !== "stream") {
      return { value, stream: null };
    }
    const start = lexer.streamStart();
    const length = await this.streamLength(value);
    const raw = this.bytes.subarray(start, start + length);
    const decoded = await this.decodeStream(value, raw);
    return { value, stream: decoded };
  }

  private async streamLength(value: PdfValue): Promise<number> {
    if (value.kind !== "dict") return 0;
    const length = value.value.get("Length");
    if (!length) return 0;
    const resolved = await this.resolve(length);
    return resolved.kind === "num" ? resolved.value : 0;
  }

  private async decodeStream(value: PdfValue, raw: Uint8Array): Promise<Uint8Array> {
    if (value.kind !== "dict") return raw;
    const filters = await this.filterNames(value.value.get("Filter"));
    let data = raw;
    for (const filter of filters) {
      if (filter === "FlateDecode" || filter === "Fl") data = await inflatePdf(data);
      else throw new Error(`unsupported filter ${filter}`);
    }
    const parms = value.value.get("DecodeParms") ?? value.value.get("DP");
    if (parms) data = await this.applyPredictor(data, parms);
    return data;
  }

  private async filterNames(value: PdfValue | undefined): Promise<string[]> {
    if (!value) return [];
    const resolved = await this.resolve(value);
    if (resolved.kind === "name") return [resolved.value];
    if (resolved.kind !== "arr") return [];
    const names: string[] = [];
    for (const item of resolved.value) {
      const name = await this.resolve(item);
      if (name.kind === "name") names.push(name.value);
    }
    return names;
  }

  private async applyPredictor(data: Uint8Array, parmsValue: PdfValue): Promise<Uint8Array> {
    const resolved = await this.resolve(parmsValue);
    const parms =
      resolved.kind === "arr"
        ? await this.dictOf(resolved.value[0])
        : resolved.kind === "dict"
          ? resolved.value
          : null;
    if (!parms) return data;
    const predictor = numberOf(await this.resolve(parms.get("Predictor") ?? { kind: "num", value: 1 })) ?? 1;
    if (predictor <= 1) return data;
    const colors = numberOf(await this.resolve(parms.get("Colors") ?? { kind: "num", value: 1 })) ?? 1;
    const bpc =
      numberOf(await this.resolve(parms.get("BitsPerComponent") ?? { kind: "num", value: 8 })) ?? 8;
    const columns = numberOf(await this.resolve(parms.get("Columns") ?? { kind: "num", value: 1 })) ?? 1;
    if (predictor === 2) return undoTiffPredictor(data, colors, bpc, columns);
    if (predictor >= 10) return undoPngPredictor(data, colors, bpc, columns);
    return data;
  }

  private async readXrefChain(start: number): Promise<void> {
    const seen = new Set<number>();
    let offset: number | null = start;
    while (offset != null && !seen.has(offset)) {
      seen.add(offset);
      offset = await this.readXref(offset);
    }
  }

  private async readXref(offset: number): Promise<number | null> {
    const lexer = new PdfLexer(this.bytes, offset);
    const first = lexer.next();
    if (first?.kind === "op" && first.value === "xref") {
      return this.readClassicXref(lexer);
    }
    if (first?.kind === "num") {
      lexer.seek(offset);
      const parsed = await this.parseIndirect(offset);
      if (parsed.value.kind !== "dict" || !parsed.stream) return null;
      this.readXrefStream(parsed.value.value, parsed.stream);
      if (!this.trailer) this.trailer = parsed.value.value;
      const prev = parsed.value.value.get("Prev");
      return prev?.kind === "num" ? prev.value : null;
    }
    return null;
  }

  private readClassicXref(lexer: PdfLexer): number | null {
    while (true) {
      const start = lexer.next();
      if (!start) return null;
      if (start.kind === "op" && start.value === "trailer") {
        const trailer = lexer.nextValue();
        if (trailer?.kind === "dict" && !this.trailer) this.trailer = trailer.value;
        const prev = trailer?.kind === "dict" ? trailer.value.get("Prev") : undefined;
        return prev?.kind === "num" ? prev.value : null;
      }
      const count = lexer.next();
      if (start.kind !== "num" || count?.kind !== "num") return null;
      for (let i = 0; i < count.value; i++) {
        const off = lexer.next();
        const gen = lexer.next();
        const flag = lexer.next();
        const obj = start.value + i;
        if (off?.kind !== "num" || gen?.kind !== "num" || flag?.kind !== "op") return null;
        if (flag.value === "n" && !this.xref.has(obj)) {
          this.xref.set(obj, { kind: "offset", offset: off.value });
        }
      }
    }
  }

  private readXrefStream(dict: Map<string, PdfValue>, data: Uint8Array): void {
    const w = dict.get("W");
    if (!w || w.kind !== "arr" || w.value.length < 3) return;
    const widths = w.value.map((item) => (item.kind === "num" ? item.value : 0));
    const size = numberOf(dict.get("Size")) ?? 0;
    const indexValue = dict.get("Index");
    const index =
      indexValue?.kind === "arr"
        ? indexValue.value.map((item) => (item.kind === "num" ? item.value : 0))
        : [0, size];
    let cursor = 0;
    const readField = (width: number): number => {
      let value = 0;
      for (let i = 0; i < width; i++) value = (value << 8) | (data[cursor++] ?? 0);
      return value;
    };
    for (let i = 0; i + 1 < index.length; i += 2) {
      const start = index[i] ?? 0;
      const count = index[i + 1] ?? 0;
      for (let n = 0; n < count; n++) {
        const type = widths[0] === 0 ? 1 : readField(widths[0] ?? 0);
        const field2 = readField(widths[1] ?? 0);
        const field3 = readField(widths[2] ?? 0);
        const obj = start + n;
        if (this.xref.has(obj)) continue;
        if (type === 1) this.xref.set(obj, { kind: "offset", offset: field2 });
        else if (type === 2) this.xref.set(obj, { kind: "compressed", stream: field2, index: field3 });
      }
    }
  }
}

class PdfLexer {
  private readonly bytes: Uint8Array;
  private i: number;

  constructor(bytes: Uint8Array, offset = 0) {
    this.bytes = bytes;
    this.i = offset;
  }

  seek(offset: number): void {
    this.i = offset;
  }

  streamStart(): number {
    if (this.bytes[this.i] === 0x0d) this.i++;
    if (this.bytes[this.i] === 0x0a) this.i++;
    return this.i;
  }

  next(): PdfValue | null {
    this.skip();
    if (this.i >= this.bytes.length) return null;
    const c = this.bytes[this.i]!;
    if (c === 0x2f) return this.readName();
    if (c === 0x28) return this.readLiteral();
    if (c === 0x3c) {
      if (this.bytes[this.i + 1] === 0x3c) return this.readDict();
      return this.readHex();
    }
    if (c === 0x5b) return this.readArray();
    if (c === 0x5d || c === 0x3e || c === 0x29 || c === 0x7b || c === 0x7d) {
      this.i++;
      return this.next();
    }
    if (c === 0x2b || c === 0x2d || c === 0x2e || (c >= 0x30 && c <= 0x39)) {
      return this.readNumberOrRef();
    }
    return this.readKeyword();
  }

  nextValue(): PdfValue | null {
    const token = this.next();
    if (!token || token.kind === "op") return null;
    return token;
  }

  private skip(): void {
    while (this.i < this.bytes.length) {
      const c = this.bytes[this.i]!;
      if (c === 0x00 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d || c === 0x20) {
        this.i++;
        continue;
      }
      if (c === 0x25) {
        while (this.i < this.bytes.length && this.bytes[this.i] !== 0x0a && this.bytes[this.i] !== 0x0d) {
          this.i++;
        }
        continue;
      }
      break;
    }
  }

  private readName(): PdfValue {
    this.i++;
    let name = "";
    while (this.i < this.bytes.length) {
      const c = this.bytes[this.i]!;
      if (isWhite(c) || isDelim(c)) break;
      if (c === 0x23 && this.i + 2 < this.bytes.length) {
        const hex = this.bytes.subarray(this.i + 1, this.i + 3);
        const code = Number.parseInt(latin1(hex), 16);
        if (!Number.isNaN(code)) {
          name += String.fromCharCode(code);
          this.i += 3;
          continue;
        }
      }
      name += String.fromCharCode(c);
      this.i++;
    }
    return { kind: "name", value: name };
  }

  private readLiteral(): PdfValue {
    this.i++;
    const out: number[] = [];
    let depth = 1;
    while (this.i < this.bytes.length && depth > 0) {
      const c = this.bytes[this.i++]!;
      if (c === 0x5c) {
        const n = this.bytes[this.i];
        if (n == null) break;
        this.i++;
        if (n === 0x6e) out.push(0x0a);
        else if (n === 0x72) out.push(0x0d);
        else if (n === 0x74) out.push(0x09);
        else if (n === 0x62) out.push(0x08);
        else if (n === 0x66) out.push(0x0c);
        else if (n === 0x28 || n === 0x29 || n === 0x5c) out.push(n);
        else if (n === 0x0d) {
          if (this.bytes[this.i] === 0x0a) this.i++;
        } else if (n === 0x0a) {
          // line continuation
        } else if (n >= 0x30 && n <= 0x37) {
          let oct = n - 0x30;
          for (let k = 0; k < 2; k++) {
            const d = this.bytes[this.i];
            if (d == null || d < 0x30 || d > 0x37) break;
            oct = oct * 8 + (d - 0x30);
            this.i++;
          }
          out.push(oct & 0xff);
        } else out.push(n);
        continue;
      }
      if (c === 0x28) depth++;
      if (c === 0x29) {
        depth--;
        if (depth === 0) break;
      }
      out.push(c);
    }
    return { kind: "str", value: Uint8Array.from(out) };
  }

  private readHex(): PdfValue {
    this.i++;
    let hex = "";
    while (this.i < this.bytes.length && this.bytes[this.i] !== 0x3e) {
      const c = this.bytes[this.i++]!;
      if (!isWhite(c)) hex += String.fromCharCode(c);
    }
    if (this.bytes[this.i] === 0x3e) this.i++;
    if (hex.length % 2 === 1) hex += "0";
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) {
      out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16) || 0;
    }
    return { kind: "str", value: out };
  }

  private readArray(): PdfValue {
    this.i++;
    const value: PdfValue[] = [];
    while (true) {
      this.skip();
      if (this.i >= this.bytes.length || this.bytes[this.i] === 0x5d) {
        if (this.bytes[this.i] === 0x5d) this.i++;
        break;
      }
      const item = this.next();
      if (!item) break;
      if (item.kind !== "op") value.push(item);
    }
    return { kind: "arr", value };
  }

  private readDict(): PdfValue {
    this.i += 2;
    const value = new Map<string, PdfValue>();
    while (true) {
      this.skip();
      if (this.i + 1 < this.bytes.length && this.bytes[this.i] === 0x3e && this.bytes[this.i + 1] === 0x3e) {
        this.i += 2;
        break;
      }
      const key = this.next();
      if (!key || key.kind !== "name") break;
      const item = this.next();
      if (!item || item.kind === "op") break;
      value.set(key.value, item);
    }
    return { kind: "dict", value };
  }

  private readNumberOrRef(): PdfValue {
    const start = this.i;
    if (this.bytes[this.i] === 0x2b || this.bytes[this.i] === 0x2d) this.i++;
    while (this.i < this.bytes.length) {
      const c = this.bytes[this.i]!;
      if ((c >= 0x30 && c <= 0x39) || c === 0x2e) this.i++;
      else break;
    }
    const num = Number(latin1(this.bytes.subarray(start, this.i)));
    const save = this.i;
    this.skip();
    const genStart = this.i;
    if (this.bytes[this.i] != null && this.bytes[this.i]! >= 0x30 && this.bytes[this.i]! <= 0x39) {
      while (this.i < this.bytes.length && this.bytes[this.i]! >= 0x30 && this.bytes[this.i]! <= 0x39) {
        this.i++;
      }
      const gen = Number(latin1(this.bytes.subarray(genStart, this.i)));
      this.skip();
      if (this.bytes[this.i] === 0x52 && Number.isInteger(num) && Number.isInteger(gen)) {
        this.i++;
        return { kind: "ref", num, gen };
      }
    }
    this.i = save;
    return { kind: "num", value: num };
  }

  private readKeyword(): PdfValue {
    const start = this.i;
    while (this.i < this.bytes.length) {
      const c = this.bytes[this.i]!;
      if (isWhite(c) || isDelim(c)) break;
      this.i++;
    }
    const word = latin1(this.bytes.subarray(start, this.i));
    if (word === "true") return { kind: "bool", value: true };
    if (word === "false") return { kind: "bool", value: false };
    if (word === "null") return { kind: "null" };
    return { kind: "op", value: word };
  }
}

function findStartXref(bytes: Uint8Array): number | null {
  const window = latin1(bytes.subarray(Math.max(0, bytes.length - 2048)));
  const at = window.lastIndexOf("startxref");
  if (at < 0) return null;
  const match = window.slice(at).match(/startxref\s+(\d+)/);
  return match ? Number(match[1]) : null;
}

function decodePdfText(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = "";
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode((bytes[i]! << 8) | bytes[i + 1]!);
    }
    return out;
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    let out = "";
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode(bytes[i]! | (bytes[i + 1]! << 8));
    }
    return out;
  }
  let out = "";
  for (const b of bytes) {
    const mapped = b >= 0x80 && b <= 0xa0 ? PDF_DOC_ENCODING_80[b] : undefined;
    out += String.fromCharCode(mapped ?? b);
  }
  return out;
}

async function inflatePdf(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function undoPngPredictor(
  data: Uint8Array,
  colors: number,
  bpc: number,
  columns: number
): Uint8Array {
  const bpp = Math.max(1, Math.ceil((colors * bpc) / 8));
  const stride = Math.ceil((colors * bpc * columns) / 8);
  const rows = Math.floor(data.length / (stride + 1));
  const out = new Uint8Array(rows * stride);
  let prev = new Uint8Array(stride);
  for (let r = 0; r < rows; r++) {
    const rowStart = r * (stride + 1);
    const filter = data[rowStart] ?? 0;
    const row = data.subarray(rowStart + 1, rowStart + 1 + stride);
    const dest = out.subarray(r * stride, r * stride + stride);
    for (let i = 0; i < stride; i++) {
      const raw = row[i] ?? 0;
      const left = i >= bpp ? dest[i - bpp]! : 0;
      const up = prev[i] ?? 0;
      const upLeft = i >= bpp ? prev[i - bpp]! : 0;
      let value = raw;
      if (filter === 1) value = (raw + left) & 0xff;
      else if (filter === 2) value = (raw + up) & 0xff;
      else if (filter === 3) value = (raw + Math.floor((left + up) / 2)) & 0xff;
      else if (filter === 4) value = (raw + paeth(left, up, upLeft)) & 0xff;
      dest[i] = value;
    }
    prev = dest;
  }
  return out;
}

function undoTiffPredictor(
  data: Uint8Array,
  colors: number,
  bpc: number,
  columns: number
): Uint8Array {
  if (bpc !== 8) return data;
  const stride = colors * columns;
  const out = data.slice();
  for (let i = 0; i < out.length; i++) {
    if (i % stride >= colors) out[i] = (out[i]! + out[i - colors]!) & 0xff;
  }
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function nameOf(value: PdfValue | undefined): string | null {
  return value?.kind === "name" ? value.value : null;
}

function numberOf(value: PdfValue | undefined): number | null {
  return value?.kind === "num" ? value.value : null;
}

function latin1(bytes: Uint8Array): string {
  return new TextDecoder("latin1").decode(bytes);
}

function isWhite(c: number): boolean {
  return c === 0x00 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d || c === 0x20;
}

function isDelim(c: number): boolean {
  return (
    c === 0x28 ||
    c === 0x29 ||
    c === 0x3c ||
    c === 0x3e ||
    c === 0x5b ||
    c === 0x5d ||
    c === 0x7b ||
    c === 0x7d ||
    c === 0x2f ||
    c === 0x25
  );
}
