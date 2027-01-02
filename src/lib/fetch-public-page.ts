/**
 * Read a public web page into plain text for the paste intake.
 *
 * DNS is resolved first. Every address has to be public, and the connection
 * uses that address, so a later DNS answer cannot steer the request onto a
 * private host. Redirects are checked the same way.
 */

import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { Readable, Writable, type Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";
import {
  decodeHtmlEntities,
  htmlToArticleBlocks,
  normalizePageText,
} from "@/lib/html-article";
import type { BookBlock } from "@/lib/blocks";
import { locateBlockStarts } from "@/lib/block-projection";
import { URL_MAX_BYTES, URL_MAX_CHARS } from "@/lib/paste-limits";
import {
  PublicUrlError,
  checkPublicHttpUrl,
  isBlockedAddress,
  stripUrlHost,
} from "@/lib/public-url";
import type { ChapterHint } from "@/lib/book-chapters";
import { MIN_EXTRACTED_CHARS } from "@/lib/document-formats";
import { extractDocument } from "@/lib/text-extraction";
import { chapterHintFromExtracted } from "@/lib/extract-hint";
import { normalizeSourceText } from "@/lib/source-text";
import {
  findFullTextLink,
  isFrontendChrome,
  prepareFetchedBook,
  shouldFollowFullText,
  withoutSourceCode,
} from "@/lib/url-reading";

const REQUEST_TIMEOUT_MS = 12_000;
const MAX_REDIRECTS = 5;

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";

const EMPTY_MESSAGE = "Not enough text. Paste it instead.";
const CHROME_MESSAGE = "Not a page to read. Paste the text.";
const CHALLENGE_INSTRUCTION = /^(?:enable javascript and cookies to continue|checking your browser before accessing|please verify (?:that )?you are human to continue)[.!]?$/i;
const CHALLENGE_DECORATION = /^(?:just a moment[.!…]*|performance (?:&|and) security by cloudflare|(?:cloudflare )?ray id:\s*[a-f0-9]+)$/i;
const READER_NAV_LABEL = /^(?:log in|sign up|sign in|my books|subjects|trending|main menu|skip to content|subscribe)$/i;

function isReaderInterstitial(text: string): boolean {
  const lines = text.trim().split(/\n+/).map((line) => line.trim()).filter(Boolean);
  if (lines.some((line) => CHALLENGE_INSTRUCTION.test(line)) &&
      lines.every((line) => CHALLENGE_INSTRUCTION.test(line) || CHALLENGE_DECORATION.test(line))) return true;
  const navigation = lines.filter((line) => READER_NAV_LABEL.test(line));
  return navigation.length >= 4 && lines.every((line) => READER_NAV_LABEL.test(line) || /^verification failed\.?(?: please try again\.?)?$/i.test(line));
}
const TOO_LARGE_MESSAGE = "That page is too long. Paste the text.";
const UNREACHABLE_MESSAGE = "Couldn't reach that page. Check the link.";
const UNREADABLE_MESSAGE = "Couldn't read that page. Paste the text.";
const UNSUPPORTED_MESSAGE = "Couldn't read that page. Paste the text.";

export type ResolvedAddress = {
  address: string;
  family: 4 | 6;
};

export type PageRequest = {
  url: URL;
  ip: string;
  family: 4 | 6;
  signal?: AbortSignal;
};

export type PageResponse = {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
};

export type PageDeps = {
  lookup: (hostname: string) => Promise<ResolvedAddress[]>;
  request: (input: PageRequest) => Promise<PageResponse>;
};

export type PublicPageText = {
  text: string;
  title: string | null;
  /**
   * Set when the URL itself was a PDF, EPUB, or other document. The paste
   * route then uses this outline the same way an upload does, instead of
   * treating the file as a web page.
   */
  chapterHint?: ChapterHint;
};

function headerValue(
  headers: http.IncomingHttpHeaders,
  name: string
): string {
  const raw = headers[name.toLowerCase()];
  if (Array.isArray(raw)) return raw[0] ?? "";
  return raw ?? "";
}

function unreachable(error?: unknown): PublicUrlError {
  if (error instanceof PublicUrlError) return error;
  return new PublicUrlError("URL_UNREACHABLE", UNREACHABLE_MESSAGE);
}

async function defaultLookup(hostname: string): Promise<ResolvedAddress[]> {
  const host = stripUrlHost(hostname);
  const kind = isIP(host);
  if (kind === 4 || kind === 6) return [{ address: host, family: kind }];
  try {
    const records = await lookup(host, { all: true, verbatim: true });
    return records.map((record) => ({
      address: record.address,
      family: record.family === 6 ? 6 : 4,
    }));
  } catch (error) {
    throw unreachable(error);
  }
}

export function requestPublic(input: PageRequest): Promise<PageResponse> {
  const target = input.url;
  const isHttps = target.protocol === "https:";
  const lib = isHttps ? https : http;

  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(
        error instanceof PublicUrlError
          ? error
          : new PublicUrlError("URL_UNREACHABLE", UNREACHABLE_MESSAGE)
      );
    };
    const succeed = (value: PageResponse) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const req = lib.request(
      {
        signal: input.signal,
        host: input.ip,
        port: target.port
          ? Number(target.port)
          : isHttps
            ? 443
            : 80,
        method: "GET",
        path: `${target.pathname || "/"}${target.search}`,
        servername: isHttps ? stripUrlHost(target.hostname) : undefined,
        headers: {
          Host: target.host,
          "User-Agent": USER_AGENT,
          Accept:
            "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1",
          "Accept-Language": "en",
        },
      },
      (res) => {
        const length = Number(res.headers["content-length"] || "");
        if (Number.isFinite(length) && length > URL_MAX_BYTES) {
          res.resume();
          fail(new PublicUrlError("URL_TOO_LARGE", TOO_LARGE_MESSAGE));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          if (settled) return;
          total += chunk.length;
          if (total > URL_MAX_BYTES) {
            fail(new PublicUrlError("URL_TOO_LARGE", TOO_LARGE_MESSAGE));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          succeed({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
        res.on("error", fail);
      }
    );

    req.setTimeout(REQUEST_TIMEOUT_MS, () => fail(unreachable()));
    req.on("error", fail);
    req.end();
  });
}

const defaultPageDeps: PageDeps = {
  lookup: defaultLookup,
  request: requestPublic,
};

let pageDeps: PageDeps = defaultPageDeps;

/** Tests swap the DNS and HTTP steps. Production always uses the defaults. */
export function setPageDepsForTests(next: PageDeps | null): void {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("Page fetch overrides are only available in tests.");
  }
  pageDeps = next ?? defaultPageDeps;
}

async function decodeCompressed(body: Buffer, decoder: Transform, signal?: AbortSignal): Promise<Buffer> {
  const output: Buffer[] = [];
  let bytes = 0;
  await pipeline(Readable.from([body]), decoder, new Writable({
    write(chunk: Buffer, _encoding, done) {
      bytes += chunk.length;
      if (bytes > URL_MAX_BYTES) {
        done(new PublicUrlError("URL_TOO_LARGE", TOO_LARGE_MESSAGE));
        return;
      }
      output.push(chunk);
      done();
    },
  }), { signal });
  return Buffer.concat(output, bytes);
}

async function inflate(body: Buffer, encoding: string, signal?: AbortSignal): Promise<Buffer> {
  signal?.throwIfAborted();
  const enc = encoding.toLowerCase().trim();
  if (!enc || enc === "identity") return body;
  if (enc === "gzip" || enc === "x-gzip") return decodeCompressed(body, zlib.createGunzip(), signal);
  if (enc === "br") return decodeCompressed(body, zlib.createBrotliDecompress(), signal);
  if (enc === "deflate") {
    try {
      return await decodeCompressed(body, zlib.createInflate(), signal);
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "Z_DATA_ERROR") throw error;
      signal?.throwIfAborted();
      return decodeCompressed(body, zlib.createInflateRaw(), signal);
    }
  }
  throw new PublicUrlError("URL_UNSUPPORTED", UNSUPPORTED_MESSAGE);
}

function sniffCharset(body: Buffer, contentType: string): string {
  const header = /charset\s*=\s*"?([a-z0-9._-]+)/i.exec(contentType)?.[1];
  if (header) return header;
  const head = body.subarray(0, 4096).toString("latin1");
  return /charset\s*=\s*["']?\s*([a-z0-9._-]+)/i.exec(head)?.[1] || "utf-8";
}

function decodeBuffer(body: Buffer, contentType: string): string {
  const label = sniffCharset(body, contentType)
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "");
  try {
    return new TextDecoder(label || "utf-8", { fatal: false }).decode(body);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(body);
  }
}

function classifyBody(
  contentType: string,
  body: Buffer,
  pageUrl?: URL
): "html" | "text" | "document" | "no" {
  const mime = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  if (
    mime === "text/html" ||
    mime === "application/xhtml+xml" ||
    mime === "application/html"
  ) {
    return "html";
  }
  if (mime === "text/plain" || mime === "text/markdown") return "text";
  if (mime === "text/xml" || mime === "application/xml" || mime === "application/rss+xml") {
    return "html";
  }
  if (
    mime === "application/pdf" ||
    mime === "application/epub+zip" ||
    mime === "application/x-mobipocket-ebook" ||
    mime === "application/rtf" ||
    mime === "text/rtf" ||
    mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  ) {
    return "document";
  }
  const path = pageUrl?.pathname.toLowerCase() ?? "";
  if (/\.(pdf|epub|docx|mobi|rtf)$/.test(path)) return "document";
  if (mime.startsWith("text/")) return "text";
  if (
    mime &&
    mime !== "application/octet-stream" &&
    mime !== "binary/octet-stream"
  ) {
    return "no";
  }
  const head = body.subarray(0, 512).toString("utf8").trimStart().toLowerCase();
  if (
    head.startsWith("<!doctype html") ||
    head.startsWith("<html") ||
    head.startsWith("<head") ||
    head.startsWith("<body") ||
    head.startsWith("<article")
  ) {
    return "html";
  }
  if (body.subarray(0, 1024).includes(0)) return "no";
  return "text";
}

function fileNameFromUrl(url: URL, contentType: string): string {
  const last = decodeURIComponent(url.pathname.split("/").pop() || "");
  if (/\.[a-z0-9]{1,8}$/i.test(last)) return last;
  if (contentType.includes("pdf")) return "book.pdf";
  if (contentType.includes("epub")) return "book.epub";
  if (contentType.includes("wordprocessingml")) return "book.docx";
  return "book.bin";
}

function shapePage(
  text: string,
  title: string | null,
  blocks?: BookBlock[]
): PublicPageText {
  const prepared = prepareFetchedBook(
    normalizeSourceText(withoutSourceCode(text)),
    title
  );
  if (prepared.text.length > URL_MAX_CHARS) {
    throw new PublicUrlError("URL_TOO_LARGE", TOO_LARGE_MESSAGE);
  }
  if (!blocks || blocks.length === 0) return prepared;
  // The blocks were read from the same region, so only the title or a
  // Gutenberg peel can move their words. Keep the block outline only when the
  // narration still holds the first block; otherwise the text and its markers
  // disagree and the headings would open the wrong place.
  const head = blocks[0]?.text.slice(0, 40).replace(/\s+/g, " ");
  if (head && !prepared.text.includes(head)) return prepared;
  return {
    ...prepared,
    chapterHint: {
      source: "html-heading",
      titles: [],
      blocks,
      blockStart: locateBlockStarts(prepared.text, blocks),
    },
  };
}

function assertNarratable(page: PublicPageText): PublicPageText {
  if (isFrontendChrome(page.text)) {
    throw new PublicUrlError("URL_EMPTY", CHROME_MESSAGE);
  }
  if (page.text.length < MIN_EXTRACTED_CHARS) {
    throw new PublicUrlError("URL_EMPTY", EMPTY_MESSAGE);
  }
  return page;
}

async function textFromResponse(
  response: PageResponse,
  pageUrl: URL,
  reader = false,
  signal?: AbortSignal
): Promise<PublicPageText & { html: string | null }> {
  let body = response.body;
  if (body.length > URL_MAX_BYTES) throw new PublicUrlError("URL_TOO_LARGE", TOO_LARGE_MESSAGE);
  try {
    body = await inflate(body, headerValue(response.headers, "content-encoding"), signal);
  } catch (error) {
    if (error instanceof PublicUrlError || signal?.aborted) throw error;
    throw new PublicUrlError("URL_UNSUPPORTED", UNSUPPORTED_MESSAGE);
  }
  if (body.length > URL_MAX_BYTES) {
    throw new PublicUrlError("URL_TOO_LARGE", TOO_LARGE_MESSAGE);
  }

  const contentType = headerValue(response.headers, "content-type");
  const kind = classifyBody(contentType, body, pageUrl);
  if (kind === "no") {
    throw new PublicUrlError("URL_UNSUPPORTED", UNSUPPORTED_MESSAGE);
  }

  if (reader && kind === "document") {
    throw new PublicUrlError("URL_UNSUPPORTED", "Use the Sonalit upload screen for documents.");
  }
  if (kind === "document") {
    let extracted: Awaited<ReturnType<typeof extractDocument>>;
    try {
      extracted = await extractDocument(
        body,
        fileNameFromUrl(pageUrl, contentType),
        contentType
      );
    } catch {
      throw new PublicUrlError("URL_UNSUPPORTED", UNSUPPORTED_MESSAGE);
    }
    if (extracted.text.length > URL_MAX_CHARS) {
      throw new PublicUrlError("URL_TOO_LARGE", TOO_LARGE_MESSAGE);
    }
    // Same cleanup the paste and upload paths run. The outline hint travels
    // with it for chapter detection only; it never changes the text.
    const text = normalizeSourceText(extracted.text);
    return {
      text,
      title: null,
      chapterHint: chapterHintFromExtracted(extracted, text),
      html: null,
    };
  }

  const decoded = decodeBuffer(body, contentType).replace(/^\uFEFF/, "");
  if (kind === "html") {
    const article = htmlToArticleBlocks(decoded);
    return {
      ...(reader ? { text: article.text, title: null } : shapePage(article.text, article.title, article.blocks)),
      html: decoded,
    };
  }
  return {
    ...(reader ? { text: decoded, title: null } : shapePage(normalizePageText(decodeHtmlEntities(decoded)), null)),
    html: null,
  };
}

function isRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

async function resolvePublic(
  hostname: string,
  deps: PageDeps
): Promise<ResolvedAddress[]> {
  let records: ResolvedAddress[];
  try {
    records = await deps.lookup(stripUrlHost(hostname));
  } catch (error) {
    throw unreachable(error);
  }
  if (records.length === 0) {
    throw new PublicUrlError("URL_UNREACHABLE", UNREACHABLE_MESSAGE);
  }
  for (const record of records) {
    if (isBlockedAddress(record.address)) {
      throw new PublicUrlError("URL_BLOCKED", "That link can't be read.");
    }
  }
  return records;
}

async function fetchOnce(url: URL, deps: PageDeps, signal?: AbortSignal): Promise<PageResponse> {
  signal?.throwIfAborted();
  const records = await resolvePublic(url.hostname, deps);
  signal?.throwIfAborted();
  let lastError: PublicUrlError | null = null;
  for (const record of records.slice(0, 2)) {
    try {
      return await deps.request({
        url,
        ip: record.address,
        family: record.family,
        ...(signal && { signal }),
      });
    } catch (error) {
      if (error instanceof PublicUrlError && error.code === "URL_TOO_LARGE") {
        throw error;
      }
      signal?.throwIfAborted();
      lastError = unreachable(error);
    }
  }
  throw lastError ?? new PublicUrlError("URL_UNREACHABLE", UNREACHABLE_MESSAGE);
}

export async function readPublicUrl(
  raw: string,
  deps: PageDeps = pageDeps,
  depth = 0,
  readerSignal?: AbortSignal
): Promise<PublicPageText> {
  const first = checkPublicHttpUrl(raw);
  if (!first.ok) throw new PublicUrlError(first.code, first.message);

  let current = first.url;
  const seen = new Set<string>();

  for (let redirect = 0; ; redirect += 1) {
    if (seen.has(current.href)) {
      throw new PublicUrlError("URL_UNREACHABLE", UNREADABLE_MESSAGE);
    }
    seen.add(current.href);

    const response = await fetchOnce(current, deps, readerSignal);
    readerSignal?.throwIfAborted();
    if (!isRedirect(response.status)) {
      if (response.status < 200 || response.status >= 300) {
        throw new PublicUrlError("URL_UNREACHABLE", UNREADABLE_MESSAGE);
      }
      const page = await textFromResponse(response, current, Boolean(readerSignal), readerSignal);
      if (readerSignal) {
        if (!page.text.trim()) {
          throw new PublicUrlError("URL_EMPTY", "No readable text. Paste it instead.");
        }
        if (page.html !== null && isReaderInterstitial(page.text)) {
          throw new PublicUrlError("URL_EMPTY", CHROME_MESSAGE);
        }
        return { text: page.text, title: null };
      }
      if (depth === 0 && page.html && shouldFollowFullText(page.text)) {
        const link = findFullTextLink(page.html, current);
        if (link) {
          try {
            const followed = await readPublicUrl(link.href, deps, depth + 1);
            if (!isFrontendChrome(followed.text)) {
              return assertNarratable({
                text: followed.text,
                title: page.title || followed.title,
              });
            }
          } catch (error) {
            if (
              error instanceof PublicUrlError &&
              error.code !== "URL_EMPTY" &&
              error.code !== "URL_UNSUPPORTED"
            ) {
              throw error;
            }
          }
        }
      }
      return assertNarratable(page);
    }
    if (redirect >= MAX_REDIRECTS) {
      throw new PublicUrlError("URL_UNREACHABLE", UNREADABLE_MESSAGE);
    }
    const location = headerValue(response.headers, "location");
    if (!location) {
      throw new PublicUrlError("URL_UNREACHABLE", UNREADABLE_MESSAGE);
    }
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      throw new PublicUrlError("INVALID_URL", "Use a full http or https link.");
    }
    const checked = checkPublicHttpUrl(next.href);
    if (!checked.ok) throw new PublicUrlError(checked.code, checked.message);
    current = checked.url;
  }
}

export async function readPublicArticle(raw: string, signal: AbortSignal) {
  return (await readPublicUrl(raw, pageDeps, 0, signal)).text;
}
