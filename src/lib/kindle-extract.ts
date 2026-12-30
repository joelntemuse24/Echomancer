/**
 * Native Kindle (MOBI / AZW / AZW3 / KF8) extraction.
 *
 * The vendored foliate-js parser reads MOBI6 `a[filepos]` TOCs and KF8 NCX
 * trees and returns HTML sections. Those sections go through the same block
 * walk as an EPUB spine, so chapter markers stay block indexes.
 *
 * DRM-encrypted files are refused with a clear error. A Node host may fall
 * back to Calibre text when the native parser cannot read the file.
 */

import { headingBlocks, isFurnitureHeading, type BookBlock } from "@/lib/blocks";
import type { BlockOutlineEntry } from "@/lib/block-chapters";
import { speakableFromBlocks } from "@/lib/block-projection";
import type { ChapterHint } from "@/lib/book-chapters";
import type { EpubTocEntry } from "@/lib/epub-blocks";
import { stripEpubFurniture } from "@/lib/epub-html";
import { htmlRegionToBlocks } from "@/lib/html-blocks";
import { installKindleDom } from "@/lib/kindle-dom";

/** Keep a resolved TOC and add in-text headings it omitted, in block order. */
function mergeCoarserToc(
  toc: BlockOutlineEntry[],
  headings: BlockOutlineEntry[]
): BlockOutlineEntry[] {
  if (headings.length <= toc.length) return toc;
  const seen = new Set(toc.map((entry) => entry.blockIndex));
  const merged = [...toc];
  for (const heading of headings) {
    if (seen.has(heading.blockIndex)) continue;
    merged.push(heading);
    seen.add(heading.blockIndex);
  }
  merged.sort((a, b) => a.blockIndex - b.blockIndex);
  return merged;
}

export const KINDLE_DRM_MESSAGE =
  "This Kindle file is DRM-protected. Remove the DRM or upload an EPUB or PDF instead.";

export const KINDLE_EMPTY_MESSAGE =
  "Could not extract text from this Kindle file. The file may be empty, DRM-protected, or use an unsupported encoding.";

type KindleTocNode = {
  label?: string;
  href?: string;
  subitems?: KindleTocNode[];
};

type KindleSection = {
  linear?: string;
  createDocument: () => Promise<Document>;
};

type KindleHrefTarget = {
  index: number;
  anchor?: (doc: Document) => Element | null;
};

type KindleBook = {
  toc?: KindleTocNode[];
  sections: KindleSection[];
  destroy?: () => void;
  mobi?: {
    headers?: { palmdoc?: { encryption?: number } };
    getMetadata?: () => { title?: string };
  };
  splitTOCHref?: (href: string) => [number, unknown];
  resolveHref?: (href: string) => KindleHrefTarget | Promise<KindleHrefTarget | undefined> | undefined;
};

function asBlob(bytes: Uint8Array): Blob {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Blob([copy]);
}

function u16(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

function u32(bytes: Uint8Array, offset: number): number {
  return (
    (((bytes[offset] ?? 0) << 24) |
      ((bytes[offset + 1] ?? 0) << 16) |
      ((bytes[offset + 2] ?? 0) << 8) |
      (bytes[offset + 3] ?? 0)) >>>
    0
  );
}

/** PalmDOC encryption field. 0 is clear; 1 and 2 are DRM. */
export function mobiEncryption(bytes: Uint8Array): number {
  if (bytes.length < 86) return 0;
  const records = u16(bytes, 76);
  if (records < 1) return 0;
  const rec0 = u32(bytes, 78);
  if (rec0 + 14 > bytes.length) return 0;
  return u16(bytes, rec0 + 12);
}

export function isKindleDrm(bytes: Uint8Array): boolean {
  return mobiEncryption(bytes) !== 0;
}

function flattenToc(nodes: KindleTocNode[] | undefined, level: number, out: EpubTocEntry[]): void {
  if (!nodes) return;
  for (const node of nodes) {
    const label = (node.label ?? "").replace(/\s+/g, " ").trim();
    const href = (node.href ?? "").trim();
    if (label && href) out.push({ label, href, level });
    if (node.subitems?.length) flattenToc(node.subitems, level + 1, out);
  }
}

function sectionHtml(doc: Document): string {
  const root = doc.documentElement;
  if (root?.tagName?.toLowerCase() === "html") {
    return root.outerHTML || doc.body?.innerHTML || "";
  }
  const nodes = Array.from(doc.childNodes ?? []);
  const html = nodes
    .map((node) => {
      const el = node as ChildNode & { outerHTML?: string };
      return el.outerHTML ?? node.textContent ?? "";
    })
    .join("");
  return html || root?.outerHTML || doc.body?.innerHTML || "";
}

async function unzlib(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function openKindle(bytes: Uint8Array): Promise<KindleBook> {
  installKindleDom();
  const { MOBI } = (await import("@/lib/vendor/foliate-js/mobi.js")) as {
    MOBI: new (opts: { unzlib: (data: Uint8Array) => Promise<Uint8Array> }) => {
      open(file: Blob): Promise<KindleBook>;
    };
  };
  const parser = new MOBI({ unzlib });
  return parser.open(asBlob(bytes));
}

function elementAnchorId(el: Element | null | undefined): string | null {
  if (!el) return null;
  return el.getAttribute("id") || el.getAttribute("name") || el.getAttribute("aid");
}

function normBlockText(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

function blockForAnchor(
  blocks: BookBlock[],
  spine: number,
  id: string | null,
  text: string,
  label: string
): number {
  // Ids such as Calibre's `calibre_pb_1` repeat across sections. Match inside
  // the resolved spine only, then fall back to the heading the TOC named.
  if (id) {
    const byId = blocks.findIndex(
      (block) => block.source?.spine === spine && block.source?.id === id
    );
    if (byId >= 0) return byId;
  }
  const wanted = normBlockText(text);
  if (wanted) {
    const byText = blocks.findIndex(
      (block) => block.source?.spine === spine && normBlockText(block.text) === wanted
    );
    if (byText >= 0) return byText;
  }
  const named = normBlockText(label);
  if (named) {
    const byLabel = blocks.findIndex(
      (block) =>
        block.source?.spine === spine &&
        block.kind === "heading" &&
        normBlockText(block.text) === named
    );
    if (byLabel >= 0) return byLabel;
    const byLabelText = blocks.findIndex(
      (block) => block.source?.spine === spine && normBlockText(block.text) === named
    );
    if (byLabelText >= 0) return byLabelText;
  }
  if (wanted) {
    const contained = blocks.findIndex(
      (block) =>
        block.source?.spine === spine &&
        block.kind === "heading" &&
        wanted.startsWith(normBlockText(block.text))
    );
    if (contained >= 0) return contained;
  }
  return -1;
}

async function resolveHref(
  href: string,
  book: KindleBook,
  blocks: BookBlock[],
  label: string
): Promise<number> {
  const filepos = /filepos:(\d+)/i.exec(href)?.[1];
  if (filepos) {
    const id = `filepos${filepos}`;
    const hit = blocks.findIndex((block) => block.source?.id === id);
    if (hit >= 0) return hit;
  }
  if (typeof book.resolveHref === "function") {
    try {
      const resolved = await book.resolveHref(href);
      if (resolved && typeof resolved.index === "number" && resolved.index >= 0) {
        const section = book.sections[resolved.index];
        if (section?.createDocument) {
          const doc = await section.createDocument();
          const el = resolved.anchor?.(doc) ?? null;
          const hit = blockForAnchor(
            blocks,
            resolved.index,
            elementAnchorId(el),
            el?.textContent ?? "",
            label
          );
          if (hit >= 0) return hit;
        }
      }
    } catch {
      // Fall through to the section opening, then a heading-text match.
    }
  }
  if (typeof book.splitTOCHref === "function") {
    try {
      const [index] = book.splitTOCHref(href);
      if (typeof index === "number" && index >= 0) {
        const hit = blocks.findIndex((block) => block.source?.spine === index);
        if (hit >= 0) return hit;
      }
    } catch {
      // Fall through to a heading-text match.
    }
  }
  return -1;
}

export type KindleExtract = {
  text: string;
  hint: ChapterHint;
  blocks: BookBlock[];
  outline: BlockOutlineEntry[];
  blockStart: number[];
};

export async function extractKindle(bytes: Uint8Array): Promise<KindleExtract> {
  if (isKindleDrm(bytes)) {
    throw new Error(KINDLE_DRM_MESSAGE);
  }

  let book: KindleBook;
  try {
    book = await openKindle(bytes);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/drm|encrypt/i.test(message)) throw new Error(KINDLE_DRM_MESSAGE);
    throw new Error(KINDLE_EMPTY_MESSAGE);
  }

  const encryption = book.mobi?.headers?.palmdoc?.encryption ?? 0;
  if (encryption !== 0) {
    book.destroy?.();
    throw new Error(KINDLE_DRM_MESSAGE);
  }

  // The book's own TOC labels, known before any section is read. They let
  // the printed-TOC pass tell a contents list from a bibliography.
  const toc: EpubTocEntry[] = [];
  flattenToc(book.toc, 1, toc);
  const knownTocTitles = toc.map((entry) => entry.label);

  const blocks: BookBlock[] = [];
  try {
    for (let i = 0; i < book.sections.length; i++) {
      const section = book.sections[i]!;
      if (section.linear === "no") continue;
      try {
        const doc = await section.createDocument();
        const rawHtml = sectionHtml(doc);
        if (!rawHtml.trim()) continue;
        // Same printed-contents stripping as an EPUB spine document, before
        // blocks are built so outline resolution below never sees the list.
        // Kindle link targets are not hrefs a spine-path check can resolve —
        // MOBI6 `<a filepos="…">`, `filepos:`/`kindle:pos:` hrefs — so no
        // spinePaths are passed; `epub-html` treats those as internal.
        const html = stripEpubFurniture(rawHtml, { knownTocTitles });
        for (const block of htmlRegionToBlocks(html)) {
          blocks.push({
            ...block,
            source: { ...(block.source ?? {}), spine: i },
          });
        }
      } catch {
        // Skip a section the parser could not rebuild.
      }
    }

    if (blocks.length === 0) throw new Error(KINDLE_EMPTY_MESSAGE);

    const outline: BlockOutlineEntry[] = [];
    const claimed = new Set<number>();
    for (const entry of toc) {
      let blockIndex = await resolveHref(entry.href, book, blocks, entry.label);
      if (blockIndex < 0) {
        const wanted = entry.label.toLowerCase();
        blockIndex = blocks.findIndex(
          (block) =>
            block.kind === "heading" &&
            block.text.replace(/\s+/g, " ").trim().toLowerCase() === wanted
        );
      }
      if (blockIndex < 0 || claimed.has(blockIndex)) continue;
      claimed.add(blockIndex);
      outline.push({ title: entry.label, level: entry.level, blockIndex });
    }

    const projection = speakableFromBlocks(blocks);
    if (!projection.text.trim()) throw new Error(KINDLE_EMPTY_MESSAGE);

    let bookTitle = "";
    try {
      bookTitle = (book.mobi?.getMetadata?.().title ?? "").replace(/\s+/g, " ").trim();
    } catch {
      bookTitle = "";
    }
    const headings = headingBlocks(blocks).filter((heading) => {
      if (isFurnitureHeading(heading.title)) return false;
      if (bookTitle && heading.title.toLowerCase() === bookTitle.toLowerCase()) return false;
      return true;
    });
    // A Kindle TOC that resolved its own targets is the source of truth.
    // Heading blocks also include the title page and the contents page, so
    // chooseOutline would otherwise prefer those extra headings and drop the TOC.
    // When the TOC is coarser than a reliable run of in-text headings, keep
    // the TOC and add the headings it omitted.
    const usedToc = outline.length >= 2;
    const chosen = usedToc ? mergeCoarserToc(outline, headings) : headings;
    return {
      text: projection.text,
      blocks,
      outline: chosen,
      blockStart: projection.blockStart,
      hint: {
        source: usedToc ? "mobi-toc" : "heading-lines",
        titles: chosen.map((entry) => {
          const printed = (blocks[entry.blockIndex]?.text ?? "").replace(/\s+/g, " ").trim();
          const anchors =
            printed && printed !== entry.title ? [printed, entry.title] : [entry.title];
          return { title: entry.title, level: entry.level, anchors };
        }),
      },
    };
  } finally {
    book.destroy?.();
  }
}
