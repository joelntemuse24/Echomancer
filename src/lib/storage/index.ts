import { randomUUID } from "node:crypto";
import fs from "fs/promises";
import path from "path";
import { createReadStream } from "fs";
import { Readable } from "stream";
import { createWriteStream } from "fs";
import { pipeline } from "stream/promises";
import { isR2Configured, openObject, uploadFile as r2UploadFile, uploadFileFromPath as r2UploadFileFromPath, uploadFileWithPrefix as r2UploadFileWithPrefix, downloadFileToPath as r2DownloadFileToPath, getFile as r2GetFile, copyObject as r2CopyObject, deleteFile as r2DeleteFile, deleteFiles as r2DeleteFiles, listFiles as r2ListFiles, getDownloadUrl as r2GetDownloadUrl, getPlaybackUrl as r2GetPlaybackUrl, getFileWithEtag as r2GetFileWithEtag } from "@/lib/r2-storage";
import {
  parseByteRange,
  RangeNotSatisfiableError,
  singleByteRangeHeader,
} from "@/lib/storage/byte-range";

const STORAGE_ROOT = process.env.STORAGE_PATH || (process.env.VERCEL ? "/tmp" : "./data/storage");

/** Replace a local object without exposing a truncated file to readers. */
async function writeLocalObject(
  filePath: string,
  buffer: Buffer,
  createOnly = false
): Promise<string> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tmpPath, buffer);
    const etag = localObjectEtag(await fs.stat(tmpPath));
    if (createOnly) {
      await fs.link(tmpPath, filePath);
      await fs.unlink(tmpPath);
    } else {
      await fs.rename(tmpPath, filePath);
    }
    return etag;
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

function localObjectEtag(stats: Awaited<ReturnType<typeof fs.stat>>): string {
  return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}`;
}

const storageGlobals = globalThis as typeof globalThis & {
  __echomancerLocalConditionalLocks?: Map<string, Promise<void>>;
};
const localConditionalLocks =
  (storageGlobals.__echomancerLocalConditionalLocks ??= new Map<
    string,
    Promise<void>
  >());

async function withLocalConditionalLock<T>(
  filePath: string,
  work: () => Promise<T>
): Promise<T> {
  const prev = localConditionalLocks.get(filePath) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chain = prev.then(() => mine);
  localConditionalLocks.set(filePath, chain);
  await prev;
  try {
    return await work();
  } finally {
    release();
    if (localConditionalLocks.get(filePath) === chain) {
      localConditionalLocks.delete(filePath);
    }
  }
}

function preconditionFailedError(): Error {
  const err = new Error("Precondition failed");
  err.name = "PreconditionFailed";
  return err;
}

export function isStoragePreconditionFailed(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const named = err as {
    name?: string;
    code?: string;
    Code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  return (
    named.code === "EEXIST" ||
    named.name === "PreconditionFailed" ||
    named.Code === "PreconditionFailed" ||
    named.$metadata?.httpStatusCode === 412
  );
}

// Ensure storage directories exist
const DIRECTORIES = ["pdfs", "audiobooks", "previews", "clones", "tts-cache"];

async function ensureDirectories() {
  for (const dir of DIRECTORIES) {
    const fullPath = path.join(STORAGE_ROOT, dir);
    await fs.mkdir(fullPath, { recursive: true });
  }
}

// Initialize on module load
const storageDirectoriesReady = ensureDirectories().catch((err) => {
  console.error(err);
});

/** Wait for module-load directory setup before tests wipe storage. */
export function awaitStorageDirectoriesForTests(): Promise<void> {
  return storageDirectoriesReady;
}

/**
 * Get the full filesystem path for a storage path
 */
export function getFullPath(storagePath: string): string {
  return path.join(STORAGE_ROOT, storagePath);
}

/**
 * Upload a file to storage (R2 when configured, local filesystem for dev only)
 */
export async function uploadFile(
  directory: string,
  filename: string,
  data: Buffer | ArrayBuffer | Uint8Array,
  contentType?: string,
  options?: {
    abortSignal?: AbortSignal;
    cacheControl?: string;
    createOnly?: boolean;
    ifMatch?: string;
  }
): Promise<{ path: string; size: number; etag?: string }> {
  let buffer: Buffer;
  if (Buffer.isBuffer(data)) {
    buffer = data;
  } else if (data instanceof ArrayBuffer) {
    buffer = Buffer.from(data);
  } else {
    buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }

  const storagePath = `${directory}/${filename}`;

  if (options?.abortSignal?.aborted) {
    const err = new Error("Aborted");
    err.name = "AbortError";
    throw err;
  }
  if (isR2Configured()) {
    const uploaded = await r2UploadFile(
      storagePath,
      buffer,
      contentType || "application/octet-stream",
      {
        abortSignal: options?.abortSignal,
        cacheControl: options?.cacheControl,
        createOnly: options?.createOnly,
        ifMatch: options?.ifMatch,
      }
    );
    return {
      path: storagePath,
      size: buffer.length,
      ...(uploaded.etag ? { etag: uploaded.etag } : {}),
    };
  } else {
    // Dev-only local fallback. `writeFile` truncates first, so a reader
    // during a playlist rewrite can observe an empty `live.m3u8`. Write a
    // sibling temp file and rename it over the object, which replaces the
    // previous bytes in one step.
    const filePath = path.join(STORAGE_ROOT, storagePath);
    let etag: string;
    if (options?.ifMatch) {
      etag = await withLocalConditionalLock(filePath, async () => {
        let current: string | null = null;
        try {
          current = localObjectEtag(await fs.stat(filePath));
        } catch (err) {
          if (!missingObject(err)) throw err;
        }
        if (current === null || current !== options.ifMatch) {
          throw preconditionFailedError();
        }
        return writeLocalObject(filePath, buffer);
      });
    } else {
      etag = await writeLocalObject(filePath, buffer, options?.createOnly);
    }
    return {
      path: storagePath,
      size: buffer.length,
      etag,
    };
  }

  return {
    path: storagePath,
    size: buffer.length,
  };
}

/** Upload a file already on disk. Does not read it into one buffer. */
export async function uploadFileFromPath(
  directory: string,
  filename: string,
  localPath: string,
  contentType?: string
): Promise<{ path: string; size: number }> {
  const storagePath = `${directory}/${filename}`;
  const size = (await fs.stat(localPath)).size;
  if (isR2Configured()) {
    await r2UploadFileFromPath(storagePath, localPath, contentType || "application/octet-stream");
  } else {
    const filePath = path.join(STORAGE_ROOT, storagePath);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await pipeline(createReadStream(localPath), createWriteStream(filePath));
  }
  return { path: storagePath, size };
}

/**
 * Upload `prefix` followed by `localPath` from `skipBytes` on. Lets a
 * finished MP3 gain a metadata tag without rewriting it.
 */
export async function uploadFileWithPrefix(
  directory: string,
  filename: string,
  prefix: Buffer,
  localPath: string,
  contentType?: string,
  skipBytes = 0
): Promise<{ path: string; size: number }> {
  const storagePath = `${directory}/${filename}`;
  const type = contentType || "application/octet-stream";
  const fileSize = (await fs.stat(localPath)).size;
  if (skipBytes < 0 || skipBytes > fileSize) {
    throw new Error(`skipBytes ${skipBytes} outside file of ${fileSize} bytes`);
  }
  if (isR2Configured()) {
    const uploaded = await r2UploadFileWithPrefix(storagePath, prefix, localPath, type, skipBytes);
    return { path: storagePath, size: prefix.length + fileSize - skipBytes };
  }
  const filePath = path.join(STORAGE_ROOT, storagePath);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const out = createWriteStream(filePath);
  async function* body() {
    yield prefix;
    yield* createReadStream(localPath, { start: skipBytes });
  }
  try {
    await pipeline(Readable.from(body()), out);
  } catch (err) {
    out.destroy();
    throw err;
  }
  return { path: storagePath, size: prefix.length + fileSize - skipBytes };
}

/** Copy a stored object onto a local path without buffering it. */
export async function downloadFileToPath(storagePath: string, dest: string): Promise<void> {
  await fs.mkdir(path.dirname(dest), { recursive: true });
  if (isR2Configured()) {
    await r2DownloadFileToPath(storagePath, dest);
    return;
  }
  await pipeline(createReadStream(getFullPath(storagePath)), createWriteStream(dest));
}

/**
 * Download a file from storage (R2 when configured, local filesystem for dev only)
 */
export async function downloadFile(storagePath: string): Promise<Buffer> {
  if (isR2Configured()) {
    return r2GetFile(storagePath);
  }

  // Dev-only local fallback
  const filePath = path.join(STORAGE_ROOT, storagePath);
  return fs.readFile(filePath);
}

/**
 * One object read paired with the ETag of those exact bytes. R2 returns both
 * from the same GET; local reads one inode through one descriptor, so a
 * concurrent rename cannot pair an old body with a new ETag.
 */
export async function downloadFileWithEtag(
  storagePath: string
): Promise<{ data: Buffer; etag?: string } | null> {
  if (isR2Configured()) {
    try {
      const opened = await r2GetFileWithEtag(storagePath);
      return { data: opened.body, ...(opened.etag ? { etag: opened.etag } : {}) };
    } catch (err) {
      if (missingObject(err)) return null;
      throw err;
    }
  }
  try {
    const handle = await fs.open(path.join(STORAGE_ROOT, storagePath), "r");
    try {
      const stats = await handle.stat();
      const data = await handle.readFile();
      return { data, etag: localObjectEtag(stats) };
    } finally {
      await handle.close();
    }
  } catch (err) {
    if (missingObject(err)) return null;
    throw err;
  }
}

/**
 * The first `bytes` of an object. A duration header lives there; the rest
 * of a section file is not read. R2 is a ranged GET that aborts after 8s.
 */
export async function readFilePrefix(storagePath: string, bytes: number): Promise<Buffer> {
  const n = Math.max(1, Math.floor(bytes));
  if (!isR2Configured()) {
    const handle = await fs.open(path.join(STORAGE_ROOT, storagePath), "r");
    try {
      const buf = Buffer.alloc(n);
      const { bytesRead } = await handle.read(buf, 0, n, 0);
      return buf.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  }
  const opened = await openObject(storagePath, `bytes=0-${n - 1}`, {
    signal: AbortSignal.timeout(8_000),
  });
  const reader = opened.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (total < n) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const slice = Buffer.from(value);
      chunks.push(slice);
      total += slice.length;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const joined = Buffer.concat(chunks);
  return joined.length <= n ? joined : joined.subarray(0, n);
}

/**
 * Check if a file exists
 */
export async function fileExists(storagePath: string): Promise<boolean> {
  // H7: Use metadata check (HeadObject for R2, fs.access for local) instead of downloading entire file
  const meta = await getFileMetadata(storagePath);
  return meta !== null;
}

/**
 * Copy a stored object to another key without moving its bytes through this
 * process. On R2 this is one server-side `CopyObject`. Local dev and tests
 * copy the file directly, which is the same result at a smaller scale.
 */
export async function copyFile(
  sourcePath: string,
  destPath: string,
  contentType?: string
): Promise<void> {
  if (sourcePath === destPath) return;
  if (isR2Configured()) {
    await r2CopyObject(sourcePath, destPath, contentType);
    return;
  }
  const dest = path.join(STORAGE_ROOT, destPath);
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.copyFile(path.join(STORAGE_ROOT, sourcePath), dest);
}

/** Delete a file. */
export async function deleteFile(storagePath: string): Promise<void> {
  if (isR2Configured()) {
    return r2DeleteFile(storagePath);
  }
  const filePath = path.join(STORAGE_ROOT, storagePath);
  await fs.unlink(filePath);
}

const LOCAL_UNLINK_WIDTH = 32;

/**
 * A local key may only name a file under STORAGE_ROOT.
 * `..`, an empty segment, or an absolute path is refused.
 */
function localPathForKey(storagePath: string): string | null {
  if (!storagePath || storagePath.includes("\0")) return null;
  const parts = storagePath.split(/[/\\]/);
  if (parts.some((part) => part === "" || part === "." || part === "..")) return null;
  const root = path.resolve(STORAGE_ROOT);
  const target = path.resolve(root, ...parts);
  if (target !== root && !target.startsWith(root + path.sep)) return null;
  return target;
}

/**
 * Delete many objects. On R2 this is DeleteObjects, 1,000 keys per call.
 * A missing object is success. Duplicate keys are sent once.
 */
export async function deleteFiles(storagePaths: readonly string[]): Promise<void> {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const key of storagePaths) {
    if (!key || seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
  }
  if (keys.length === 0) return;

  if (isR2Configured()) {
    await r2DeleteFiles(keys);
    return;
  }

  let refused = 0;
  for (let offset = 0; offset < keys.length; offset += LOCAL_UNLINK_WIDTH) {
    const batch = keys.slice(offset, offset + LOCAL_UNLINK_WIDTH);
    await Promise.all(
      batch.map(async (storagePath) => {
        const target = localPathForKey(storagePath);
        if (!target) {
          refused += 1;
          return;
        }
        try {
          await fs.unlink(target);
        } catch (err) {
          if (!missingObject(err)) throw err;
        }
      })
    );
  }
  if (refused > 0) {
    throw new Error(`Refusing ${refused} storage key(s) outside the storage root`);
  }
}

async function listLocalFiles(
  filesystemDirectory: string,
  storageDirectory: string
): Promise<string[]> {
  const entries = await fs.readdir(filesystemDirectory, { withFileTypes: true });
  const files = await Promise.all(
    entries.map(async (entry) => {
      const filesystemPath = path.join(filesystemDirectory, entry.name);
      const storagePath = path.posix.join(
        storageDirectory.replace(/\\/g, "/"),
        entry.name
      );
      if (entry.isDirectory()) {
        return listLocalFiles(filesystemPath, storagePath);
      }
      // In-progress local uploads land on a sibling `*.tmp` and are renamed
      // into place. A list during that write must not treat the temp as an
      // object.
      if (entry.isFile() && entry.name.endsWith(".tmp")) return [];
      return entry.isFile() ? [storagePath] : [];
    })
  );
  return files.flat();
}

/**
 * List files in a directory
 */
export async function listFiles(directory: string): Promise<string[]> {
  if (isR2Configured()) {
    return r2ListFiles(directory);
  }
  const dirPath = path.join(STORAGE_ROOT, directory);
  try {
    return await listLocalFiles(dirPath, directory);
  } catch {
    return [];
  }
}

function missingObject(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const named = err as {
    name?: string;
    code?: string;
    Code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  if (named.code === "ENOENT" || named.code === "ENOTDIR") return true;
  const name = named.name || named.Code;
  if (name === "NotFound" || name === "NoSuchKey") return true;
  return named.$metadata?.httpStatusCode === 404;
}

/**
 * Size and mtime of one object.
 *
 * `null` means the object is not there. Any other failure is thrown, so a
 * caller can tell a miss from a storage outage.
 */
export async function readObjectStat(
  storagePath: string
): Promise<{ size: number; modified: Date; etag?: string } | null> {
  if (isR2Configured()) {
    try {
      const { HeadObjectCommand } = await import("@aws-sdk/client-s3");
      const { getR2Client } = await import("@/lib/r2-storage");
      const client = getR2Client();
      const bucket = process.env.R2_BUCKET_NAME || "echomancer-audio";
      const response = await client.send(
        new HeadObjectCommand({ Bucket: bucket, Key: storagePath })
      );
      return {
        size: response.ContentLength || 0,
        modified: response.LastModified || new Date(),
        etag: response.ETag,
      };
    } catch (err) {
      if (missingObject(err)) return null;
      throw err;
    }
  }
  try {
    const stats = await fs.stat(path.join(STORAGE_ROOT, storagePath));
    return {
      size: stats.size,
      modified: stats.mtime,
      etag: localObjectEtag(stats),
    };
  } catch (err) {
    if (missingObject(err)) return null;
    throw err;
  }
}

/**
 * Get file metadata. A missing object and a storage error are both `null`.
 */
export async function getFileMetadata(storagePath: string): Promise<{ size: number; modified: Date } | null> {
  try {
    return await readObjectStat(storagePath);
  } catch {
    return null;
  }
}

/**
 * Open a stored audiobook for a browser download. The body is unread.
 * Callers must send it with Content-Disposition: attachment — a 307 to the
 * storage proxy drops that save in desktop Chrome, Edge, and Firefox.
 */
export async function openDownloadBody(
  storagePath: string,
  signal?: AbortSignal
): Promise<{ body: ReadableStream<Uint8Array>; contentLength: number } | null> {
  const meta = await getFileMetadata(storagePath);
  if (!meta) return null;

  if (isR2Configured()) {
    const opened = await openObject(storagePath, null, { signal });
    return { body: opened.body, contentLength: opened.contentLength };
  }

  const nodeStream = createReadStream(getFullPath(storagePath));
  if (signal) {
    const abort = () => nodeStream.destroy();
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  }
  return {
    body: Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>,
    contentLength: meta.size,
  };
}

export type OpenedStoredBody = {
  statusCode: 200 | 206;
  contentType: string;
  contentLength: number;
  contentRange?: string;
  /** Size of the whole object, not the slice. */
  totalSize: number;
  /** Unread. Callers that reject the object must cancel it. */
  body: ReadableStream<Uint8Array>;
};

/**
 * Open one object and return its body unread.
 *
 * A full read (`downloadFile`) holds the first byte until the whole MP3 is
 * in memory. Playback of a short clip needs the headers and the first
 * frames. `bytes=0-` is the whole object and is answered as 200. Any other
 * single range is a 206 of that slice only.
 */
export async function openStoredBody(
  storagePath: string,
  rangeHeader: string | null | undefined,
  signal?: AbortSignal
): Promise<OpenedStoredBody | null> {
  if (!storagePath || storagePath.includes("..") || storagePath.startsWith("/")) {
    return null;
  }
  const range = previewByteRange(rangeHeader);

  if (isR2Configured()) {
    try {
      const opened = await openObject(storagePath, range, { signal });
      const total = totalSizeFromContentRange(opened.contentRange) ?? opened.contentLength;
      return {
        statusCode: opened.statusCode,
        contentType: opened.contentType || "application/octet-stream",
        contentLength: opened.contentLength,
        contentRange: opened.contentRange,
        totalSize: total,
        body: opened.body,
      };
    } catch (err) {
      if (err instanceof RangeNotSatisfiableError) throw err;
      if (missingObject(err)) return null;
      throw err;
    }
  }

  let size: number;
  try {
    const stats = await fs.stat(path.join(STORAGE_ROOT, storagePath));
    if (!stats.isFile()) return null;
    size = stats.size;
  } catch (err) {
    if (missingObject(err)) return null;
    throw err;
  }

  const parsed = range ? parseByteRange(range, size) : null;
  if (parsed === "unsatisfiable") throw new RangeNotSatisfiableError(size);
  const start = parsed?.start ?? 0;
  const end = parsed?.end ?? Math.max(0, size - 1);
  const partial = parsed != null && (start !== 0 || end !== size - 1);
  const nodeStream = createReadStream(getFullPath(storagePath), {
    start,
    end: size === 0 ? 0 : end,
  });
  if (signal) {
    const abort = () => nodeStream.destroy();
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  }
  const contentLength = size === 0 ? 0 : end - start + 1;
  return {
    statusCode: partial ? 206 : 200,
    contentType: "application/octet-stream",
    contentLength,
    contentRange: partial ? `bytes ${start}-${end}/${size}` : undefined,
    totalSize: size,
    body: Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>,
  };
}

/** `bytes=0-` is the whole object. Any other single range is forwarded. */
function previewByteRange(rangeHeader: string | null | undefined): string | null {
  const header = singleByteRangeHeader(rangeHeader);
  if (!header || header === "bytes=0-") return null;
  return header;
}

function totalSizeFromContentRange(contentRange: string | undefined): number | undefined {
  const match = contentRange?.match(/\/(\d+)\s*$/);
  if (!match?.[1]) return undefined;
  const total = Number.parseInt(match[1], 10);
  return Number.isFinite(total) ? total : undefined;
}

/** Ten-minute signed GET when R2 is configured. Null in local dev. */
export async function signedDownloadUrl(
  key: string,
  expiresIn = 600
): Promise<string | null> {
  if (!isR2Configured()) return null;
  return r2GetDownloadUrl(key, expiresIn);
}

/**
 * Browser-facing R2 URL for an object the caller has already authorized
 * (playback, or a named attachment). Null when R2 is not configured (local
 * dev and tests serve from disk through the proxy) or when the
 * `STORAGE_DIRECT_R2=0` kill switch puts bytes back through the function.
 */
export async function directObjectUrl(
  key: string,
  opts?: { downloadName?: string; now?: number }
): Promise<string | null> {
  if (!isR2Configured()) return null;
  if (process.env.STORAGE_DIRECT_R2?.trim() === "0") return null;
  return r2GetPlaybackUrl(key, opts);
}
