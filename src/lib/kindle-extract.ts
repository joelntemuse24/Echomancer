/**
 * Native Kindle (MOBI / AZW / AZW3 / KF8) extraction.
 *
 * The vendored foliate-js parser reads MOBI6 `a[filepos]` TOCs and KF8 NCX
 * trees and returns HTML sections. Those sections go through the same block
 * walk as an EPUB spine, so chapter markers stay block indexes.
 *
 * DRM-encrypted files are refused with a clear error. There is no Calibre
 * fallback and no substitute outline.
 */

import { headingBlocks, type BookBlock } from "@/lib/blocks";
import { chooseOutline, type BlockOutlineEntry } from "@/lib/block-chapters";
import { speakableFromBlocks } from "@/lib/block-projection";
import type { ChapterHint } from "@/lib/book-chapters";
import type { EpubTocEntry } from "@/lib/epub-blocks";
import { htmlRegionToBlocks } from "@/lib/html-blocks";
import { installKindleDom } from "@/lib/kindle-dom";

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

type KindleBook = {
  toc?: KindleTocNode[];
  sections: KindleSection[];
  destroy?: () => void;
  mobi?: { headers?: { palmdoc?: { encryption?: number } } };
  splitTOCHref?: (href: string) => [number, unknown];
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
  return root?.outerHTML || doc.body?.innerHTML || "";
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

function resolveHref(
  href: string,
  book: KindleBook,
  blocks: BookBlock[]
): number {
  const filepos = /filepos:(\d+)/i.exec(href)?.[1];
  if (filepos) {
    const id = `filepos${filepos}`;
    const hit = blocks.findIndex((block) => block.source?.id === id);
    if (hit >= 0) return hit;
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

  const blocks: BookBlock[] = [];
  try {
    for (let i = 0; i < book.sections.length; i++) {
      const section = book.sections[i]!;
      if (section.linear === "no") continue;
      try {
        const doc = await section.createDocument();
        const html = sectionHtml(doc);
        if (!html.trim()) continue;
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

    const toc: EpubTocEntry[] = [];
    flattenToc(book.toc, 1, toc);

    const outline: BlockOutlineEntry[] = [];
    const claimed = new Set<number>();
    for (const entry of toc) {
      let blockIndex = resolveHref(entry.href, book, blocks);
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

    const chosen = chooseOutline(outline, headingBlocks(blocks), projection.blockStart);
    return {
      text: projection.text,
      blocks,
      outline: chosen,
      blockStart: projection.blockStart,
      hint: {
        source: "mobi-toc",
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
