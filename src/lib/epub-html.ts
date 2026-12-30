/**
 * EPUB HTML helpers: hrefs, `epub:type` filtering, and furniture removal.
 *
 * Split out of `text-extraction.ts` so the block-based EPUB path can use them
 * without importing the whole extractor (which would be a cycle).
 */

import { parseHTML } from "linkedom";

function attr(tag: string, name: string): string | null {
  const match = tag.match(new RegExp(`\\b${name}="([^"]+)"`, "i"));
  return match?.[1] ?? null;
}

export const EPUB_DROP_TYPES = new Set([
  "copyright-page",
  "toc",
  "index",
  "colophon",
  "loi",
  "lot",
  "imprint",
]);

export function epubTypes(tag: string): string[] {
  const raw = attr(tag, "epub:type") || attr(tag, "type") || "";
  return raw.toLowerCase().split(/\s+/).filter(Boolean);
}

export function dropsEpubType(types: string[]): boolean {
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

export type StripPrintedTocOptions = {
  /**
   * Normalised paths of every spine document in the book, in the same form as
   * `currentPath` (container-relative, e.g. `OEBPS/ch1.xhtml`). When given, an
   * internal link is one that resolves to one of these documents.
   */
  spinePaths?: ReadonlySet<string> | readonly string[];
  /** Normalised path of the document being cleaned, same form as `spinePaths`. */
  currentPath?: string;
  /**
   * Chapter titles the book itself declares (EPUB nav/NCX labels, a Kindle
   * filepos/NCX TOC). When known, a bare run of three or more linked entries
   * with no Contents heading and no toc-marked container only drops when at
   * least half its entries name one of these titles — an untyped bibliography
   * or index of internal links does not. Heading titles in the same document
   * are used for the same check alongside any titles supplied here.
   */
  knownTocTitles?: readonly string[];
};

/** Remove PG boilerplate and typed copyright/toc/index sections, including nested tails. */
export function stripEpubFurniture(html: string, opts?: StripPrintedTocOptions): string {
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
  let stripped: string;
  if (dropping) stripped = out + withoutPg.slice(dropStart);
  else stripped = out + withoutPg.slice(last);
  return stripPrintedToc(stripped, opts);
}

// ── Printed table of contents ───────────────────────────────────────────
//
// A printed contents page is not always a separate nav document. Gutenberg
// EPUBs print it inside the first content file: a `<blockquote>` of
// `<p class="toc"><a class="pginternal">` entries (2701), or an `<h2>Contents</h2>`
// over a `<table>` of linked titles (1661). The file-level drops (nav/guide/
// landmark hrefs, `epub:type="toc"` sections) miss both, so the narrator read
// the whole list aloud. The signal that works for every book is the link
// structure itself, the same one a spine item made of chapter-title links
// shows (and the one foliate-js collects for a Kindle TOC in
// `vendor/foliate-js/mobi.js`): a run of short block elements whose text is
// essentially one internal link — to another spine document, or to a fragment
// of one. Ordinary prose that merely contains a link is not link-dominant, is
// usually longer than a chapter title, and does not arrive in such a run.

type Elementish = {
  nodeType: number;
  nodeName?: string;
  textContent?: string | null;
  childNodes?: ArrayLike<Elementish>;
  parentNode?: Elementish | null;
  innerHTML?: string;
  getAttribute?: (name: string) => string | null;
  querySelectorAll?: (selector: string) => ArrayLike<Elementish>;
  remove?: () => void;
};

/** Same bound `assembleEpub` applies to a chapter title (longer is dropped). */
const MAX_TOC_ENTRY_CHARS = 160;
/** Same label `front-matter.ts` masks for detection; here it also removes. */
const CONTENTS_HEADING_RE = /^(?:table of )?contents\.?$/i;

/** Subtrees the block walker never narrates, so they hold no TOC entries. */
const SKIP_TAGS = new Set([
  "script", "style", "head", "noscript", "svg", "template", "nav", "footer",
  "aside", "form", "button", "iframe", "object", "embed", "link", "meta",
  "input", "title", "figure", "sup",
]);
const LEAF_TAGS = new Set(["p", "li", "tr", "td", "th", "h1", "h2", "h3", "h4", "h5", "h6"]);
const BLOCK_TAGS = new Set([
  "div", "section", "article", "main", "header", "footer", "figure",
  "figcaption", "blockquote", "table", "ul", "ol", "dl", "pre", "p", "li",
  "tr", "h1", "h2", "h3", "h4", "h5", "h6",
]);

function tagOf(node: Elementish): string {
  return (node.nodeName ?? "").toLowerCase();
}

function normalizeWs(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function textOf(node: Elementish): string {
  return normalizeWs(node.textContent ?? "");
}

function elementChildren(node: Elementish): Elementish[] {
  return Array.from(node.childNodes ?? []).filter((child) => child.nodeType === 1);
}

function descendants(node: Elementish): Elementish[] {
  return Array.from(node.querySelectorAll?.("*") ?? []);
}

function hasDescendantTag(node: Elementish, tags: ReadonlySet<string>): boolean {
  for (const desc of descendants(node)) {
    if (tags.has(tagOf(desc))) return true;
  }
  return false;
}

/** Text outside every `<a>`: the label/page-number residue around the link. */
function textOutsideLinks(node: Elementish): string {
  if (node.nodeType === 3) return node.textContent ?? "";
  if (node.nodeType !== 1) return "";
  if (tagOf(node) === "a") return "";
  return elementChildrenAll(node).map(textOutsideLinks).join(" ");
}

function elementChildrenAll(node: Elementish): Elementish[] {
  return Array.from(node.childNodes ?? []);
}

function hrefDir(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash >= 0 ? path.slice(0, slash + 1) : "";
}

/**
 * An internal link points elsewhere in the book. In an EPUB package every
 * relative href does; a scheme (`https:`, `mailto:`) or a protocol-relative
 * `//` href leaves it. When the spine paths are known, the target must also
 * resolve to a spine document — the same set the nav/NCX entries point into.
 */
function isInternalHref(href: string, spinePaths: ReadonlySet<string> | null, currentPath?: string): boolean {
  const h = href.trim();
  if (!h || h.startsWith("//")) return false;
  // Kindle targets stay inside the book: MOBI6 `filepos:` offsets and KF8
  // `kindle:pos:`/`kindle:fragment:` positions (foliate-js `isExternal`
  // excludes exactly these schemes). They never resolve to a spine path.
  if (/^(?:filepos|kindle):/i.test(h)) return true;
  if (/^[a-z][a-z0-9+.-]*:/i.test(h)) return false;
  if (!spinePaths) return true;
  const pathPart = h.split("#")[0] ?? "";
  if (!pathPart) return !currentPath || spinePaths.has(currentPath);
  const resolved = normalizeEpubHref(currentPath ? hrefDir(currentPath) : "", pathPart);
  return resolved != null && spinePaths.has(resolved);
}

function internalLinks(el: Elementish, spinePaths: ReadonlySet<string> | null, currentPath?: string): Elementish[] {
  return descendants(el).filter((node) => {
    if (tagOf(node) !== "a") return false;
    if (textOf(node).length === 0) return false;
    // MOBI6 sections reach us through foliate-js `createDocument`, which —
    // unlike `loadSection` — never rewrites `<a filepos="…">` into an href.
    // The attribute itself is the in-book target.
    if ((node.getAttribute?.("filepos") ?? "").trim()) return true;
    const href = node.getAttribute?.("href") ?? "";
    return isInternalHref(href, spinePaths, currentPath);
  });
}

function sentenceBreak(text: string): boolean {
  return /[.!?]["”’)\]]?\s+\p{Lu}/u.test(text);
}

/** Outside-link text that is only a label: an ordinal, a page number, punctuation. */
function isLabelLike(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  const words = t.split(/\s+/).filter(Boolean);
  return words.length <= 4 && !sentenceBreak(t);
}

function isTocContext(el: Elementish, root: Elementish): boolean {
  let cur: Elementish | null = el;
  while (cur) {
    const tag = tagOf(cur);
    if (tag === "nav") return true;
    const types = (cur.getAttribute?.("epub:type") ?? "").toLowerCase().split(/\s+/);
    if (types.includes("toc")) return true;
    const ident = `${cur.getAttribute?.("class") ?? ""} ${cur.getAttribute?.("id") ?? ""}`.toLowerCase();
    if (/(?:^|[^a-z])toc(?:[^a-z]|$)/.test(ident) || /(?:^|[^a-z])contents(?:[^a-z]|$)/.test(ident)) {
      return true;
    }
    if (cur === root) break;
    cur = cur.parentNode ?? null;
  }
  return false;
}

/**
 * Containers that hold references, not a chapter list: a run of short linked
 * items under one of these is a bibliography/index the reader may want read,
 * however link-dominant its items are. (`epub:type="index"` sections are
 * already dropped whole by `stripEpubFurniture`; this guards the untyped
 * `class`/`id` shapes that reach the printed-TOC pass.)
 */
const PROTECTED_CONTEXT_RE =
  /(?:^|[^a-z])(?:bibliograph\w*|references?|endnotes?|works[- ]cited|index)(?:[^a-z]|$)/;
const PROTECTED_HEADING_RE = /^(?:bibliograph\w*|references?|works cited|endnotes?|index)\b/i;

function isProtectedContext(el: Elementish, root: Elementish): boolean {
  let cur: Elementish | null = el;
  while (cur) {
    const types = (cur.getAttribute?.("epub:type") ?? "").toLowerCase().split(/\s+/);
    if (types.some((type) => PROTECTED_CONTEXT_RE.test(` ${type} `))) return true;
    const ident = `${cur.getAttribute?.("class") ?? ""} ${cur.getAttribute?.("id") ?? ""}`.toLowerCase();
    if (PROTECTED_CONTEXT_RE.test(ident)) return true;
    if (cur === root) break;
    cur = cur.parentNode ?? null;
  }
  return false;
}

function isTocEntry(el: Elementish, text: string, spinePaths: ReadonlySet<string> | null, currentPath?: string): boolean {
  if (text.length > MAX_TOC_ENTRY_CHARS) return false;
  const links = internalLinks(el, spinePaths, currentPath);
  if (links.length === 0) return false;
  const linkText = normalizeWs(links.map((link) => link.textContent ?? "").join(" "));
  if (!linkText) return false;
  const tag = tagOf(el);

  if (tag === "tr") {
    const cells = elementChildren(el).filter((cell) => ["td", "th"].includes(tagOf(cell)));
    if (cells.length >= 2) {
      if (linkText.length * 2 < text.length) return false;
      // A linked title cell plus label cells (ordinal, page number). A data
      // row's prose cell is none of those, so the table stays.
      return cells.every((cell) => {
        const cellText = textOf(cell);
        if (!cellText) return true;
        const cellLinks = internalLinks(cell, spinePaths, currentPath);
        if (cellLinks.length === 0) return isLabelLike(cellText);
        const cellLinkText = normalizeWs(cellLinks.map((link) => link.textContent ?? "").join(" "));
        const outside = normalizeWs(textOutsideLinks(cell));
        return cellLinkText.length * 2 >= cellText.length || (isLabelLike(outside) && cellLinkText.length >= outside.length);
      });
    }
  }

  const outside = normalizeWs(textOutsideLinks(el));
  if (linkText.length * 2 >= text.length && isLabelLike(outside)) return true;
  // "<p>Chapter One: <a>Loomings</a></p>" — only a short chapter label
  // precedes the link, with no sentence of its own.
  const outsideWords = outside ? outside.split(/\s+/).filter(Boolean) : [];
  return outsideWords.length <= 2 && !sentenceBreak(outside);
}

type TocCandidate = {
  el: Elementish;
  kind: "entry" | "contents-heading" | "empty" | "other";
  tocContext: boolean;
  text: string;
  isHeading: boolean;
  protectedContext: boolean;
};

/** A leaf block: a candidate element holding no further candidate inside it. */
function isLeafCandidate(el: Elementish): boolean {
  const tag = tagOf(el);
  if (LEAF_TAGS.has(tag)) {
    // A row/list item holding its own blocks is a container for them (the
    // `<td><p><a>` and `<li><p><a>` shapes); its cells are not candidates.
    const inner = new Set(BLOCK_TAGS);
    if (tag === "tr") {
      inner.delete("td");
      inner.delete("th");
      for (const cellTag of ["td", "th"]) inner.delete(cellTag);
      // The row itself is the entry; only block descendants disqualify it.
      return !descendants(el).some((desc) => inner.has(tagOf(desc)) && tagOf(desc) !== "tr");
    }
    return !hasDescendantTag(el, inner);
  }
  if (tag === "div") return !hasDescendantTag(el, BLOCK_TAGS);
  return false;
}

function classify(el: Elementish, root: Elementish, spinePaths: ReadonlySet<string> | null, currentPath?: string): TocCandidate {
  const text = textOf(el);
  const isHeading = /^h[1-6]$/.test(tagOf(el));
  if (!text) {
    return { el, kind: "empty", tocContext: false, text, isHeading, protectedContext: false };
  }
  if (CONTENTS_HEADING_RE.test(text)) {
    return { el, kind: "contents-heading", tocContext: true, text, isHeading, protectedContext: false };
  }
  if (isTocEntry(el, text, spinePaths, currentPath)) {
    return {
      el,
      kind: "entry",
      tocContext: isTocContext(el, root),
      text,
      isHeading,
      protectedContext: isProtectedContext(el, root),
    };
  }
  return {
    el,
    kind: "other",
    tocContext: false,
    text,
    isHeading,
    protectedContext: isProtectedContext(el, root),
  };
}

function collectCandidates(
  node: Elementish,
  root: Elementish,
  out: TocCandidate[],
  spinePaths: ReadonlySet<string> | null,
  currentPath?: string
): void {
  for (const child of elementChildrenAll(node)) {
    if (child.nodeType !== 1) continue;
    const tag = tagOf(child);
    if (SKIP_TAGS.has(tag)) continue;
    if (isLeafCandidate(child)) {
      out.push(classify(child, root, spinePaths, currentPath));
      continue;
    }
    collectCandidates(child, root, out, spinePaths, currentPath);
  }
}

/** Lower-cased, punctuation-free form of a title or entry, page number dropped. */
function tocTitleKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+\d{1,4}$/, "")
    .trim();
}

function entryMatchesKnownTitle(entryText: string, knownKeys: readonly string[]): boolean {
  const key = tocTitleKey(entryText);
  if (key.length < 2) return false;
  // Exact, or one side carries the other's label: an entry "Loomings" against
  // a nav title "Chapter 1. Loomings.", or "I. A Scandal in Bohemia" in the
  // nav against the entry "A Scandal in Bohemia".
  return knownKeys.some(
    (known) => known === key || known.endsWith(` ${key}`) || key.endsWith(` ${known}`)
  );
}

/** The nearest non-empty candidate above `index` is a bibliography-style heading. */
function precededByProtectedHeading(candidates: TocCandidate[], index: number): boolean {
  for (let k = index - 1; k >= 0; k -= 1) {
    const cand = candidates[k]!;
    if (cand.kind === "empty") continue;
    return cand.isHeading && PROTECTED_HEADING_RE.test(cand.text);
  }
  return false;
}

/**
 * Remove a printed contents region from one spine document's HTML, before
 * blocks are built, so block indexes and the outline resolved from them stay
 * consistent. A region is a run of link-dominant entries (see above) under a
 * Contents heading, inside a toc-marked container, or three or more long —
 * with blank spacers allowed inside the run. The bare three-or-more shape is
 * the weak signal: when chapter titles are known (nav/NCX/Kindle TOC labels
 * passed in, or heading blocks in this document) it must also match
 * those titles, and a run under a bibliography/index heading or container is
 * never dropped. Pages with no such run are returned byte-for-byte unchanged.
 */
export function stripPrintedToc(html: string, opts?: StripPrintedTocOptions): string {
  let root: Elementish | null = null;
  try {
    const { document } = parseHTML(
      `<!doctype html><html><body><div id="ec-article">${html}</div></body></html>`
    ) as unknown as { document: { documentElement: Elementish } };
    root = document.documentElement.querySelectorAll?.("#ec-article")?.[0] ?? null;
  } catch {
    root = null;
  }
  if (!root) return html;
  const spinePaths = opts?.spinePaths ? new Set(opts.spinePaths) : null;

  const candidates: TocCandidate[] = [];
  collectCandidates(root, root, candidates, spinePaths, opts?.currentPath);

  // Titles a bare run can be checked against: the caller's declared TOC
  // labels, plus this document's own heading blocks.
  const knownKeys = [
    ...new Set([
      ...(opts?.knownTocTitles ?? []),
      ...candidates
        .filter((cand) => cand.kind === "other" && cand.isHeading)
        .map((cand) => cand.text),
    ]),
  ]
    .map(tocTitleKey)
    .filter((key) => key.length >= 2);

  const doomed = new Set<Elementish>();
  let i = 0;
  while (i < candidates.length) {
    const first = candidates[i]!;
    if (first.kind !== "entry" && first.kind !== "contents-heading") {
      i += 1;
      continue;
    }
    let heading: TocCandidate | null = first.kind === "contents-heading" ? first : null;
    const entries: TocCandidate[] = [];
    // A heading-led run starts collecting after its heading, not on it.
    let j = heading ? i + 1 : i;
    while (j < candidates.length) {
      const cand = candidates[j]!;
      if (cand.kind === "empty") {
        j += 1;
        continue;
      }
      if (cand.kind === "entry") {
        entries.push(cand);
        j += 1;
        continue;
      }
      if (cand.kind === "contents-heading" && entries.length === 0 && !heading) {
        heading = cand;
        j += 1;
        continue;
      }
      break;
    }
    // Strong signals drop unconditionally: a Contents heading over the run,
    // or a toc-marked container (`<p class="toc">` and friends). Those are
    // the Gutenberg shapes, where nav titles need not match verbatim.
    const strong =
      heading != null || entries.some((entry) => entry.tocContext);
    let qualifies = strong || entries.length >= 3;
    if (qualifies && !heading) {
      if (
        entries.some((entry) => entry.protectedContext) ||
        precededByProtectedHeading(candidates, i)
      ) {
        // An untyped bibliography/index of internal links is prose, not a
        // contents list that happens to lack its heading.
        qualifies = false;
      } else if (!strong && knownKeys.length > 0) {
        const matched = entries.filter((entry) =>
          entryMatchesKnownTitle(entry.text, knownKeys)
        ).length;
        if (matched * 2 < entries.length) qualifies = false;
      }
    }
    if (qualifies) {
      if (heading) doomed.add(heading.el);
      for (const entry of entries) doomed.add(entry.el);
    }
    i = Math.max(j, i + 1);
  }

  if (doomed.size === 0) return html;
  for (const el of doomed) {
    if (el !== root) el.remove?.();
  }
  return typeof root.innerHTML === "string" ? root.innerHTML : html;
}

/** A nav, contents, or cover file is not a chapter. */
