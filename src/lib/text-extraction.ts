/**
 * Universal text extraction — converts any supported document into plain text
 * for the TTS pipeline. Format detection lives in `document-formats.ts` so the
 * browser can share it without pulling the Node-only parsers into its bundle.
 *
 * Supported formats:
 *   - PDF  (via unpdf)
 *   - EPUB (via JSZip — buffer-only, Worker-safe)
 *   - DOCX (via mammoth)
 *   - TXT  (raw UTF-8 read)
 *   - RTF  (stripped via regex — no external dep needed)
 *   - MOBI / AZW / AZW3 / KF8 — native parser (vendored foliate-js, MIT)
 */

import type { ChapterHint } from "@/lib/book-chapters";
import { chooseOutline, type BlockOutlineEntry } from "@/lib/block-chapters";
import { headingBlocks, stripGutenbergFurniture, type BookBlock } from "@/lib/blocks";
import { assembleEpub } from "@/lib/epub-blocks";
import {
  blocksToSourceText,
  locateBlockStarts,
  placeOutlineTitles,
  speakableFromBlocks,
} from "@/lib/block-projection";
import { htmlRegionToBlocks } from "@/lib/html-blocks";
import { relocatePageStarts } from "@/lib/page-offsets";
import {
  GOOGLE_DOCS_UPLOAD_MESSAGE,
  isGoogleAppsDocumentEntry,
  sniffDocumentFormat,
} from "@/lib/document-formats";
import {
  pdfMarkedActualTextByPage,
  replaceNulGlyphsWithActualText,
} from "@/lib/pdf-actual-text";
import { bodyTextByPage, extractPdfPages, markFurniture } from "@/lib/pdf-furniture";
import {
  contentsLinesFromPages,
  unwrapPdfPages,
  unwrapPdfPagesDetailed,
} from "@/lib/pdf-line-unwrap";
import { normalizeSourceText } from "@/lib/source-text";
import { blockForPdfPage, pdfBlocksFromPages } from "@/lib/pdf-blocks";
import { extractKindle, KINDLE_DRM_MESSAGE, KINDLE_EMPTY_MESSAGE } from "@/lib/kindle-extract";

export { MIN_EXTRACTED_CHARS } from "@/lib/document-formats";

export interface ExtractedDocument {
  text: string;
  hint: ChapterHint;
  /**
   * Ordered blocks, for a structured source. Chapter markers point at these by
   * index, so no offset has to be re-found in the prose. Plain text has none.
   */
  blocks?: BookBlock[];
  /** Chapter markers already resolved to block indexes, when the source has a TOC. */
  outline?: BlockOutlineEntry[];
  /** Char offset of each block in the speakable text, or -1 when it had no words. */
  blockStart?: number[];
}

export {
  detectFormat,
  SUPPORTED_DOCUMENT_ACCEPT,
  SUPPORTED_DOCUMENT_EXTENSIONS,
  type DocumentFormat,
} from "@/lib/document-formats";

/**
 * unpdf/pdf.js reject Node `Buffer` (a Uint8Array subclass) and may read
 * `.buffer` without `byteOffset`. Always copy into a standalone Uint8Array
 * whose backing store starts at the PDF/DOCX bytes.
 */
export function asUint8Array(input: Uint8Array | Buffer): Uint8Array {
  const view =
    typeof Buffer !== "undefined" && Buffer.isBuffer(input)
      ? input
      : input instanceof Uint8Array
        ? input
        : new Uint8Array(input);
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return copy;
}

/**
 * Normalize extracted document text for TTS.
 *
 * Runs the same paragraph pass every other source gets (`normalizeSourceText`),
 * so a .txt upload, a paste, and a fetched page of the same words produce the
 * same speakable string.
 */
export function normalizeExtractedText(raw: string): string {
  return normalizeSourceText(raw);
}

function headingLinesHint(): ChapterHint {
  return { source: "heading-lines", titles: [] };
}

/** Extract plain text from any supported document buffer. */
export async function extractTextFromDocument(
  input: Uint8Array | Buffer,
  fileName: string,
  mimeType?: string,
): Promise<string> {
  const extracted = await extractDocument(input, fileName, mimeType);
  return extracted.text;
}

/** Text plus a chapter hint. Outline failure must not throw from here. */
export async function extractDocument(
  input: Uint8Array | Buffer,
  fileName: string,
  mimeType?: string,
): Promise<ExtractedDocument> {
  // A .gdoc / .gsheet shortcut (or a Drive-native MIME) is a link, not a
  // book; the plain-text sniff would otherwise read its little JSON payload.
  if (isGoogleAppsDocumentEntry(fileName, mimeType)) {
    throw new Error(GOOGLE_DOCS_UPLOAD_MESSAGE);
  }
  const bytes = asUint8Array(input);
  const format = sniffDocumentFormat(bytes, fileName, mimeType);

  switch (format) {
    case "pdf":
      return extractPDF(bytes);
    case "epub":
      return extractEPUB(bytes);
    case "docx":
      return extractDOCX(bytes);
    case "txt":
      return extractTXT(bytes);
    case "rtf":
      return extractRTF(bytes);
    case "mobi":
      return extractMOBI(bytes, fileName);
    default:
      throw new Error(
        `Unsupported document format: .${fileName.split(".").pop()}. ` +
        `Supported formats: PDF, EPUB, DOCX, TXT, RTF, MOBI`
      );
  }
}

// ── PDF ────────────────────────────────────────────────────────────────

type PdfOutlineProxy = {
  getOutline(): Promise<unknown>;
  getDestination?: (dest: string) => Promise<unknown>;
  getPageIndex?: (ref: { num: number; gen: number }) => Promise<number>;
};

const MAX_OUTLINE_TITLES = 400;

async function outlineDestPage(pdf: PdfOutlineProxy, dest: unknown): Promise<number | null> {
  if (!pdf.getPageIndex || dest == null) return null;
  let explicit: unknown = dest;
  if (typeof dest === "string" && pdf.getDestination) {
    explicit = await pdf.getDestination(dest).catch(() => null);
  }
  if (!Array.isArray(explicit) || explicit[0] == null) return null;
  const index = await pdf.getPageIndex(explicit[0] as { num: number; gen: number }).catch(() => null);
  return typeof index === "number" && index >= 0 ? index : null;
}

/**
 * Titles from the PDF outline (bookmarks), in reading order with nesting
 * level. When the document can resolve a destination and `pageStarts` is
 * the char offset of each PDF page, `charStart` is that page's offset.
 */
export async function pdfOutlineTitles(
  pdf: PdfOutlineProxy
): Promise<{ title: string; level: number; pageIndex?: number }[]> {
  const outline = await pdf.getOutline().catch(() => null);
  if (!Array.isArray(outline)) return [];
  const out: { title: string; level: number; pageIndex?: number }[] = [];
  const walk = async (items: unknown[], level: number): Promise<void> => {
    for (const item of items) {
      if (out.length >= MAX_OUTLINE_TITLES) return;
      if (!item || typeof item !== "object") continue;
      const node = item as { title?: unknown; items?: unknown; dest?: unknown };
      const title =
        typeof node.title === "string"
          ? node.title.replace(/\s+/g, " ").trim()
          : "";
      if (title && title.length <= 160) {
        const page = await outlineDestPage(pdf, node.dest);
        out.push(page == null ? { title, level } : { title, level, pageIndex: page });
      }
      if (Array.isArray(node.items)) await walk(node.items, level + 1);
    }
  };
  await walk(outline, 1);
  return out;
}

async function extractPDF(bytes: Uint8Array): Promise<ExtractedDocument> {
  const { extractText, getDocumentProxy } = await import("unpdf");
  let unwrapped = "";
  let outline: { title: string; level: number; pageIndex?: number }[] = [];
  let parsed = false;
  let exactPageStarts: number[] | undefined;
  let pageProbes: string[] | undefined;
  let tocLines: string[] | undefined;
  let blocks: BookBlock[] | undefined;
  try {
    // pdf.js transfers the buffer it is given, so ActualText is read first.
    const marked = await pdfMarkedActualTextByPage(bytes);
    const pdf = await getDocumentProxy(bytes.slice());
    parsed = true;
    const laid = await extractPdfPages(pdf, marked);
    // Furniture is marked before blocks, so a running head or page number is
    // not classified as a heading. The body text and the chapter blocks then
    // read the same laid-out pages.
    const furniture = markFurniture(laid);
    blocks = pdfBlocksFromPages(laid);
    const pageTexts = bodyTextByPage(furniture);
    const unwrappedPages = unwrapPdfPagesDetailed(pageTexts);
    unwrapped = unwrappedPages.text;
    exactPageStarts = unwrappedPages.pageStarts;
    outline = await pdfOutlineTitles(pdf as unknown as PdfOutlineProxy).catch(() => []);
    pageProbes = pageTexts.map((page) => page.replace(/\s+/g, " ").trim());
    tocLines = contentsLinesFromPages(pageTexts);
  } catch {
    unwrapped = "";
  }
  if (!unwrapped.trim() && !parsed) {
    let text: unknown;
    try {
      const pdf = await getDocumentProxy(bytes.slice());
      ({ text } = await extractText(pdf, { mergePages: false }));
    } catch {
      ({ text } = await extractText(bytes.slice(), { mergePages: false }));
    }
    const pages = pdfPageStrings(text);
    const marked = await pdfMarkedActualTextByPage(bytes);
    unwrapped = unwrapPdfPages(
      pages.map((page, i) => replaceNulGlyphsWithActualText(page, marked?.[i]))
    );
  }

  if (!unwrapped.trim()) {
    throw new Error("Could not extract text from PDF. Is it a scanned document?");
  }
  const text = normalizeExtractedText(unwrapped);
  const hint: ChapterHint =
    outline.length >= 2
      ? { source: "pdf-outline", titles: outline }
      : headingLinesHint();
  // Page boundaries are measured exactly while unwrapping. The normalize pass
  // can move them, so relocate instead of re-searching a short probe.
  if (exactPageStarts && exactPageStarts.length > 0) {
    hint.pageProbes = pageProbes;
    hint.pageStarts = relocatePageStarts(
      text,
      pageProbes ?? [],
      exactPageStarts
    );
  }
  if (tocLines && tocLines.length > 0) hint.tocLines = tocLines;

  // A PDF's embedded outline is its own chapter list. Resolve each destination
  // to the block it starts at, so the outline does not have to be re-found in
  // the prose — which is how a destination used to land on the contents page.
  if (blocks && blocks.length > 0) {
    const blockStart = locateBlockStarts(text, blocks, hint.pageStarts);
    if (outline.length >= 2) {
      const resolved: BlockOutlineEntry[] = [];
      for (const entry of outline) {
        if (typeof entry.pageIndex !== "number") continue;
        const blockIndex = blockForPdfPage(blocks, entry.pageIndex, entry.title);
        if (blockIndex < 0) continue;
        resolved.push({ title: entry.title, level: entry.level, blockIndex });
      }
      if (resolved.length >= 2) {
        return {
          text,
          hint,
          blocks,
          outline: placeOutlineTitles(text, resolved, blocks, hint.pageStarts ?? [], blockStart),
          blockStart,
        };
      }
    }
    // No usable outline: layout headings (taller, spaced, or centered lines)
    // are the fallback. Printed TOC rows and cataloging lines were already
    // refused when the blocks were built.
    let layout = headingBlocks(blocks)
      .filter((heading) => heading.title.trim().length > 0)
      .map((heading) => ({
        title: heading.title,
        level: heading.level,
        blockIndex: heading.blockIndex,
      }));
    const abstractAt = layout.findIndex((heading) => /^abstract\.?$/i.test(heading.title.trim()));
    if (abstractAt > 0) layout = layout.slice(abstractAt);
    const numbered = layout.filter((heading) =>
      /^(?:\d{1,2}(?:\.\d{1,2}){0,3}|[A-H])\.?\s+\p{Lu}/u.test(heading.title.trim())
    );
    if (numbered.length >= 2) layout = numbered;
    if (layout.length >= 2) {
      return {
        text,
        hint: {
          ...hint,
          source: "pdf-layout",
          titles: layout.map((entry) => ({ title: entry.title, level: entry.level })),
        },
        blocks,
        outline: placeOutlineTitles(text, layout, blocks, hint.pageStarts ?? [], blockStart),
        blockStart,
      };
    }
    return { text, hint, blocks, blockStart };
  }
  return { text, hint };
}

function pdfPageStrings(text: unknown): string[] {
  if (typeof text === "string") return [text];
  if (Array.isArray(text)) {
    return text.filter((page): page is string => typeof page === "string");
  }
  return [];
}

// ── EPUB ───────────────────────────────────────────────────────────────

function attr(tag: string, name: string): string | null {
  const match = tag.match(new RegExp(`\\b${name}="([^"]+)"`, "i"));
  return match?.[1] ?? null;
}


const EPUB_DROP_TYPES = new Set([
  "copyright-page",
  "toc",
  "index",
  "colophon",
  "loi",
  "lot",
  "imprint",
]);

function epubTypes(tag: string): string[] {
  const raw = attr(tag, "epub:type") || attr(tag, "type") || "";
  return raw.toLowerCase().split(/\s+/).filter(Boolean);
}

function dropsEpubType(types: string[]): boolean {
  if (types.includes("dedication") || types.includes("epigraph")) return false;
  return types.some((type) => EPUB_DROP_TYPES.has(type));
}

/** Path of `href` relative to `baseDir`, with `.` and `..` collapsed. Empty fragments are ignored. */
export function normalizeEpubHref(baseDir: string, href: string): string | null {
  const raw = (href.split("#")[0] ?? "").trim();
  if (!raw) return null;
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }
  const joined = decoded.startsWith("/") ? decoded.slice(1) : `${baseDir}${decoded}`;
  const parts: string[] = [];
  for (const part of joined.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.length ? parts.join("/") : null;
}

function hrefDir(href: string): string {
  const slash = href.lastIndexOf("/");
  return slash >= 0 ? href.slice(0, slash + 1) : "";
}

/** Landmark and guide hrefs whose type is front matter we do not read. */
export function epubDropHrefs(xml: string, baseDir = ""): Set<string> {
  const hrefs = new Set<string>();
  const tags = xml.match(/<(?:a|reference)\b[^>]*>/gi) ?? [];
  for (const tag of tags) {
    if (!dropsEpubType(epubTypes(tag))) continue;
    const href = attr(tag, "href");
    if (!href) continue;
    const path = normalizeEpubHref(baseDir, href);
    if (path) hrefs.add(path);
  }
  return hrefs;
}

/** Remove PG boilerplate and typed copyright/toc/index sections, including nested tails. */
export function stripEpubFurniture(html: string): string {
  const withoutPg = html.replace(
    /<(section|div|header|footer)\b[^>]*\bid=["']pg-(?:header|footer)["'][^>]*>[\s\S]*?<\/\1>/gi,
    ""
  );
  const re = /<(\/?)(section|div|nav|aside)\b([^>]*)>/gi;
  let out = "";
  let last = 0;
  let depth = 0;
  let dropping = false;
  let dropDepth = 0;
  let dropStart = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(withoutPg))) {
    const closing = match[1] === "/";
    const attrs = match[3] || "";
    const selfClosing = /\/\s*$/.test(attrs);
    if (selfClosing) continue;
    if (!closing) {
      if (!dropping && dropsEpubType(epubTypes(attrs))) {
        out += withoutPg.slice(last, match.index);
        dropping = true;
        dropDepth = depth;
        dropStart = match.index;
      }
      depth += 1;
    } else {
      depth = Math.max(0, depth - 1);
      if (dropping && depth === dropDepth) {
        last = re.lastIndex;
        dropping = false;
      }
    }
  }
  if (dropping) out += withoutPg.slice(dropStart);
  else out += withoutPg.slice(last);
  return out;
}

function isBoilerplateSpineHref(href: string): boolean {
  const name = href.split("/").pop()?.toLowerCase() || href.toLowerCase();
  return /^(?:nav|toc|cover|titlepage)(?:[._-]|\.|$)/.test(name);
}

// ── EPUB table of contents (NCX / nav) ────────────────────────────────

type EpubTocEntry = { label: string; href: string; level: number };




/** EPUB 2 NCX: navPoint nesting gives the level; content src the target. */
function parseNcxToc(ncx: string): EpubTocEntry[] {
  const out: EpubTocEntry[] = [];
  const re =
    /<navPoint\b[^>]*>|<\/navPoint>|<navLabel\b[^>]*>[\s\S]*?<\/navLabel>|<content\b[^>]*>/gi;
  let depth = 0;
  let label: string | null = null;
  let match: RegExpExecArray | null;
  while ((match = re.exec(ncx))) {
    const token = match[0];
    if (/^<navPoint\b/i.test(token)) {
      depth += 1;
      label = null;
      continue;
    }
    if (/^<\/navPoint/i.test(token)) {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (/^<navLabel\b/i.test(token)) {
      const text = /<text\b[^>]*>([\s\S]*?)<\/text>/i.exec(token)?.[1] ?? "";
      label = stripHtml(text).replace(/\s+/g, " ").trim();
      continue;
    }
    if (/^<content\b/i.test(token)) {
      const src = attr(token, "src");
      if (label && src) out.push({ label, href: src, level: Math.max(1, depth) });
      label = null;
    }
  }
  return out;
}

/** EPUB 3 nav document: the `toc` nav's <ol> nesting gives the level. */
function parseNavToc(html: string): EpubTocEntry[] {
  const navTags = html.match(/<nav\b[^>]*>/gi) ?? [];
  let navStart = -1;
  let openLen = 0;
  for (const tag of navTags) {
    const types = epubTypes(tag);
    if (!types.includes("toc")) continue;
    navStart = html.indexOf(tag);
    openLen = tag.length;
    break;
  }
  if (navStart < 0) return [];
  const closeRe = /<\/?nav\b[^>]*>/gi;
  closeRe.lastIndex = navStart + openLen;
  let depth = 1;
  let navEnd = html.length;
  let match: RegExpExecArray | null;
  while ((match = closeRe.exec(html))) {
    if (/\/\s*>$/.test(match[0])) continue;
    depth += match[1] === "/" ? -1 : 1;
    if (depth === 0) {
      navEnd = match.index;
      break;
    }
  }
  const body = html.slice(navStart + openLen, navEnd);
  const out: EpubTocEntry[] = [];
  const tokenRe = /<ol\b[^>]*>|<\/ol>|<a\b[^>]*>[\s\S]*?<\/a>/gi;
  let level = 0;
  while ((match = tokenRe.exec(body))) {
    const token = match[0];
    if (/^<ol\b/i.test(token)) {
      level += 1;
      continue;
    }
    if (/^<\/ol/i.test(token)) {
      level = Math.max(0, level - 1);
      continue;
    }
    const href = attr(token, "href");
    const label = stripHtml(token.replace(/^<a\b[^>]*>/i, "").replace(/<\/a>$/i, ""))
      .replace(/\s+/g, " ")
      .trim();
    if (href && label) out.push({ label, href, level: Math.max(1, level) });
  }
  return out;
}

/** Read the book's TOC entries from the NCX or the EPUB 3 nav document. */
async function epubTocEntries(
  zip: { file(name: string): { async(type: "string"): Promise<string> } | null },
  opf: string,
  opfDir: string
): Promise<EpubTocEntry[]> {
  const readEntry = async (href: string): Promise<{ text: string; dir: string } | null> => {
    const full = opfDir + href;
    const entry = zip.file(full) || zip.file(decodeURIComponent(full));
    if (!entry) return null;
    try {
      const text = await entry.async("string");
      return text.trim() ? { text, dir: hrefDir(full) } : null;
    } catch {
      return null;
    }
  };
  const items = opf.match(/<item\b[^>]*>/gi) ?? [];
  for (const tag of items) {
    const props = (attr(tag, "properties") || "").toLowerCase().split(/\s+/);
    if (!props.includes("nav")) continue;
    const href = attr(tag, "href");
    if (!href) continue;
    const doc = await readEntry(href);
    if (!doc) continue;
    const entries = parseNavToc(doc.text);
    if (entries.length > 0) {
      return entries.map((entry) => ({ ...entry, href: doc.dir + entry.href }));
    }
  }
  for (const tag of items) {
    const mediaType = (attr(tag, "media-type") || "").toLowerCase();
    if (mediaType !== "application/x-dtbncx+xml") continue;
    const href = attr(tag, "href");
    if (!href) continue;
    const doc = await readEntry(href);
    if (!doc) continue;
    const entries = parseNcxToc(doc.text);
    if (entries.length > 0) {
      return entries.map((entry) => ({ ...entry, href: doc.dir + entry.href }));
    }
  }
  return [];
}


async function extractEPUB(bytes: Uint8Array): Promise<ExtractedDocument> {
  const JSZip = (await import("jszip")).default;
  const zip = await JSZip.loadAsync(bytes);
  const containerXml = await zip.file("META-INF/container.xml")?.async("string");
  if (!containerXml) {
    throw new Error(
      "Could not extract text from EPUB. The file may be empty, DRM-protected, or use an unsupported encoding (UTF-8 required)."
    );
  }
  const rootMatch = containerXml.match(/full-path="([^"]+)"/i);
  const opfPath = rootMatch?.[1];
  if (!opfPath) {
    throw new Error(
      "Could not extract text from EPUB. The file may be empty, DRM-protected, or use an unsupported encoding (UTF-8 required)."
    );
  }
  const opfDir = opfPath.includes("/")
    ? opfPath.slice(0, opfPath.lastIndexOf("/") + 1)
    : "";
  const opf = await zip.file(opfPath)?.async("string");
  if (!opf) {
    throw new Error(
      "Could not extract text from EPUB. The file may be empty, DRM-protected, or use an unsupported encoding (UTF-8 required)."
    );
  }

  const hrefById = new Map<string, string>();
  for (const itemTag of opf.match(/<item\b[^>]*>/gi) ?? []) {
    const id = attr(itemTag, "id");
    const href = attr(itemTag, "href");
    if (id && href) hrefById.set(id, href);
  }
  const spineIds = [
    ...opf.matchAll(/<itemref\b[^>]*\bidref="([^"]+)"/gi),
  ]
    .map((m) => m[1])
    .filter((id): id is string => Boolean(id));

  const spineDocs: { href: string; html: string }[] = [];
  for (const id of spineIds) {
    const href = hrefById.get(id);
    if (!href) continue;
    const entry = zip.file(opfDir + href) || zip.file(decodeURIComponent(opfDir + href));
    if (!entry) continue;
    try {
      const html = await entry.async("string");
      if (html.trim()) spineDocs.push({ href, html });
    } catch {
      // Skip non-text spine entries.
    }
  }

  const dropHrefs = epubDropHrefs(opf, opfDir);
  for (const doc of spineDocs) {
    for (const href of epubDropHrefs(doc.html, opfDir + hrefDir(doc.href))) dropHrefs.add(href);
  }
  const hrefDropped = (href: string) => {
    const path = normalizeEpubHref(opfDir, href);
    return path != null && dropHrefs.has(path);
  };
  const withoutBoilerplate = spineDocs.filter((doc) => {
    if (isBoilerplateSpineHref(doc.href) || hrefDropped(doc.href)) return false;
    const body = doc.html.match(/<body\b[^>]*>/i)?.[0] || "";
    return !dropsEpubType(epubTypes(body));
  });
  const chosen =
    withoutBoilerplate.length > 0
      ? withoutBoilerplate
      : spineDocs.filter((doc) => !isBoilerplateSpineHref(doc.href));

  // The spine, as blocks. A chapter title the book marked up as `<h1>`–`<h6>`
  // is a heading block here, so nothing has to re-find it in the prose.
  const spineBlockDocs = chosen.map((doc) => ({
    path: normalizeEpubHref("", opfDir + doc.href) ?? "",
    html: doc.html,
  }));
  const toc = await epubTocEntries(zip, opf, opfDir);
  const assembled = assembleEpub(spineBlockDocs, toc);
  const assembledText = blocksToSourceText(assembled.blocks);
  if (assembled.blocks.length === 0 || !assembledText.trim()) {
    throw new Error(
      "Could not extract text from EPUB. The file may be empty, DRM-protected, or use an unsupported encoding (UTF-8 required)."
    );
  }

  // The TOC is the book's own outline: 135 Moby-Dick chapters even though the
  // prose spells out only 71 in a contents page. Heading blocks are the
  // fallback when a book ships no usable TOC — and when its TOC loses chapters
  // (Project Gutenberg builds a per-paragraph NCX for some books).
  const projection = speakableFromBlocks(assembled.blocks);
  const outline = chooseOutline(
    assembled.outline,
    headingBlocks(assembled.blocks),
    projection.blockStart
  );
  return {
    text: assembledText,
    blocks: assembled.blocks,
    outline,
    blockStart: projection.blockStart,
    // `titles` stays the human-readable outline for callers that only read the
    // hint (the paste route, `outline.json`, a legacy re-align). Each entry
    // carries the text printed at its block as an anchor, so the old
    // alignment path still finds it when the block list is not available.
    // The chapter markers themselves travel as block indexes.
    hint: {
      source: "epub-spine",
      titles: outline.map((entry) => {
        const printed = (assembled.blocks[entry.blockIndex]?.text ?? "")
          .replace(/\s+/g, " ")
          .trim();
        const anchors = printed && printed !== entry.title ? [printed, entry.title] : [entry.title];
        return { title: entry.title, level: entry.level, anchors };
      }),
    },
  };
}

type BufferPolyfill = {
  from(input: Uint8Array): unknown;
  isBuffer(value: unknown): boolean;
};

/**
 * Mammoth options for one DOCX.
 *
 * Always send a standalone `arrayBuffer` (`bytes.buffer.slice`). The extract
 * Worker bundles mammoth's browser unzip, which opens that key only and
 * throws "Could not find file in options" for `buffer`, `path`, or a
 * polyfill object. A Worker `Buffer` often exists while `Buffer.isBuffer`
 * is false; that object must not be the file input. Include `buffer` only
 * when `Buffer.isBuffer(Buffer.from(bytes))` is true, so Node unzip (Vercel
 * and tests) can open the file too. Never send `path`.
 */
export function mammothInput(bytes: Uint8Array): {
  arrayBuffer: ArrayBuffer;
  buffer?: Buffer;
} {
  const arrayBuffer = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  const polyfill = (globalThis as { Buffer?: Partial<BufferPolyfill> }).Buffer;
  if (
    !polyfill ||
    typeof polyfill.from !== "function" ||
    typeof polyfill.isBuffer !== "function"
  ) {
    return { arrayBuffer };
  }
  const buffer = polyfill.from(bytes);
  if (!polyfill.isBuffer(buffer)) return { arrayBuffer };
  return { arrayBuffer, buffer: buffer as Buffer };
}

// ── DOCX ───────────────────────────────────────────────────────────────


/**
 * A DOCX whose only structure is short fully-bold paragraphs.
 *
 * Mammoth emits `<p><strong>Chapter One</strong></p>` for a chapter line typed
 * in bold with no heading style, which the HTML block walk sees as an ordinary
 * paragraph. When there are at least three of them they are the outline, so the
 * paragraphs are re-emitted as heading blocks and everything else is left alone.
 *
 * Bold lines only win when the document has fewer than three real heading
 * styles: a Title and a Subtitle alone must not hide chapter lines typed in bold.
 */
function applyBoldHeadings(html: string, blocks: BookBlock[]): BookBlock[] {
  const tokenRe = /<p\b[^>]*>\s*<strong\b[^>]*>([\s\S]*?)<\/strong>\s*<\/p>/gi;
  const bold = new Set<string>();
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(html))) {
    const title = stripHtml(match[1] ?? "").replace(/\s+/g, " ").trim();
    if (title.length < 2 || title.length > 80) continue;
    if (!/[A-Za-z\u00C0-\u024F]/.test(title)) continue;
    if (/[.!?\u2026:]$/.test(title) || title.includes("?")) continue;
    bold.add(title);
  }
  if (bold.size < 3) return blocks;
  return blocks.map((block) =>
    block.kind === "para" && bold.has(block.text.replace(/\s+/g, " ").trim())
      ? { ...block, kind: "heading" as const, level: 2 }
      : block
  );
}

async function extractDOCX(bytes: Uint8Array): Promise<ExtractedDocument> {
  const mammoth = await import("mammoth");
  const input = mammothInput(bytes);
  try {
    const htmlResult = await mammoth.convertToHtml(input, {
      styleMap: ["p[style-name='Title'] => h1:fresh", "p[style-name='Subtitle'] => h2:fresh"],
    });
    const html = htmlResult.value || "";
    if (html.trim()) {
      // Mammoth gives HTML, so a DOCX goes through the same block walk as a web
      // page: `Heading 1`-`Heading 3` (and `Title` / `Subtitle` via the style
      // map) become heading blocks, and short fully-bold paragraphs stand in
      // when a document has no heading styles at all. That means one chapter
      // path for DOCX instead of a parallel title-alignment one.
      // Heading styles come through as heading blocks. A document that typed
      // its chapters in bold with no heading style needs one more pass, and only
      // when it has fewer than three real headings.
      const blocks = htmlRegionToBlocks(html);
      const styledHeadings = blocks.filter((block) => block.kind === "heading").length;
      const boldBlocks =
        styledHeadings >= 3 ? blocks : applyBoldHeadings(html, blocks);
      const text = normalizeExtractedText(blocksToSourceText(boldBlocks));
      if (text.trim()) {
        const projection = speakableFromBlocks(boldBlocks);
        return {
          text,
          blocks: boldBlocks,
          outline: headingBlocks(boldBlocks).map((heading) => ({
            title: heading.title,
            level: heading.level,
            blockIndex: heading.blockIndex,
          })),
          blockStart: projection.blockStart,
          // `titles` stays the human-readable outline for a caller that only
          // reads the hint; the markers themselves are block indexes.
          hint: {
            source: "docx-heading",
            titles: boldBlocks
              .filter((block) => block.kind === "heading")
              .map((block) => ({ title: block.text, level: block.level ?? 1 })),
          },
        };
      }
    }
  } catch {
    // Fall through to raw text. The upload still succeeds without headings.
  }

  const result = await mammoth.extractRawText(input);
  if (!result.value?.trim()) {
    throw new Error("Could not extract text from DOCX. The file may be empty or corrupted.");
  }

  return {
    text: normalizeExtractedText(result.value),
    hint: headingLinesHint(),
  };
}

// ── TXT ────────────────────────────────────────────────────────────────

function extractTXT(bytes: Uint8Array): Promise<ExtractedDocument> {
  const text = new TextDecoder("utf-8").decode(bytes);
  if (!text.trim()) {
    throw new Error("The text file is empty.");
  }
  // Project Gutenberg's header and footer are not part of the book: the footer
  // used to be detected as five "chapters" of licence boilerplate, and the
  // header as title-page front matter. Nothing else is stripped — a .txt has no
  // markup, so the heading heuristics need the rest exactly as written.
  const body = stripGutenbergFurniture(text);
  return Promise.resolve({
    text: normalizeExtractedText(body),
    hint: headingLinesHint(),
  });
}

// ── RTF ────────────────────────────────────────────────────────────────

function extractRTF(bytes: Uint8Array): Promise<ExtractedDocument> {
  const raw = new TextDecoder("utf-8").decode(bytes);

  // Strip RTF control words and braces — crude but effective for plain text extraction
  const text = raw
    .replace(/\\par[d]?/gi, "\n")
    .replace(/\\tab/gi, "\t")
    .replace(/\\line/gi, "\n")
    .replace(/\\[a-z]+\d*\s?/gi, "")   // control words
    .replace(/[{}]/g, "")               // braces
    .replace(/\\\\/g, "\\")             // escaped backslash
    .trim();

  if (!text.trim()) {
    throw new Error("Could not extract text from RTF. The file may be empty or corrupted.");
  }

  return Promise.resolve({
    text: normalizeExtractedText(text),
    hint: headingLinesHint(),
  });
}

// ── MOBI / AZW ─────────────────────────────────────────────────────────

async function extractMobiWithCalibre(
  bytes: Uint8Array,
  fileName: string
): Promise<ExtractedDocument | null> {
  // Last resort when the native parser cannot read the file. Calibre flattens
  // the book to text, so this path has no TOC. DRM files never reach here.
  let exec: typeof import("child_process").exec;
  let promisify: typeof import("util").promisify;
  let fs: typeof import("fs");
  let path: typeof import("path");
  let os: typeof import("os");
  try {
    ({ exec } = await import("child_process"));
    ({ promisify } = await import("util"));
    fs = await import("fs");
    path = await import("path");
    os = await import("os");
  } catch {
    return null;
  }

  const execAsync = promisify(exec);
  try {
    await execAsync("ebook-convert --version", { timeout: 5_000 });
  } catch {
    return null;
  }

  const tempDir = path.join(os.tmpdir(), `echomancer_mobi_${Date.now()}`);
  fs.mkdirSync(tempDir, { recursive: true });
  try {
    const inputPath = path.join(tempDir, fileName.replace(/[^a-zA-Z0-9._-]/g, "_"));
    const outputPath = path.join(tempDir, "output.txt");
    fs.writeFileSync(inputPath, Buffer.from(bytes));
    await execAsync(`ebook-convert "${inputPath}" "${outputPath}"`, {
      timeout: 60_000,
    });
    const text = fs.readFileSync(outputPath, "utf-8");
    if (!text.trim()) return null;
    return {
      text: normalizeExtractedText(text),
      hint: headingLinesHint(),
    };
  } catch {
    return null;
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Temp cleanup is best-effort.
    }
  }
}

async function extractMOBI(bytes: Uint8Array, fileName: string): Promise<ExtractedDocument> {
  try {
    const extracted = await extractKindle(bytes);
    return {
      text: extracted.text,
      hint: extracted.hint,
      blocks: extracted.blocks,
      outline: extracted.outline,
      blockStart: extracted.blockStart,
    };
  } catch (err) {
    if (err instanceof Error && err.message === KINDLE_DRM_MESSAGE) throw err;
    const fallback = await extractMobiWithCalibre(bytes, fileName);
    if (fallback) return fallback;
    throw new Error(KINDLE_EMPTY_MESSAGE);
  }
}

// ── Helpers ────────────────────────────────────────────────────────────

function stripHtml(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<\/div>/gi, "\n")
    .replace(/<\/h[1-6]>/gi, "\n\n")
    .replace(/<\/li>/gi, "\n")
    .replace(/<[^>]+>/g, "")             // strip remaining tags
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#\d+;/g, "")              // numeric entities
    .replace(/\n{3,}/g, "\n\n")          // collapse excess newlines
    .trim();
}
