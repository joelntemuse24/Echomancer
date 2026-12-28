/**
 * Concatenate take-home audio segments into a single playable file.
 *
 * Unmastered sections are remuxed (decode → PCM join → one delivery MP3
 * with the podcast chain). Sections already mastered skip that chain:
 * finish packet-copies them and re-encodes only the crossfade window.
 * DeepFilter opt-in still uses the full remaster. A mixed book, or a
 * join that would click, falls back to the full encode.
 */
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  deleteFile,
  downloadFile,
  downloadFileToPath,
  uploadFile,
  uploadFileFromPath,
  uploadFileWithPrefix,
} from "@/lib/storage";
import { jobAudiobookClosed } from "@/lib/jobs/job-audiobook-closed";
import { ensureJobScratchRoot } from "@/lib/tts/job-scratch";
import {
  loadFrozenSectionOutline,
  loadFrozenSpeakable,
  playbackChapterAnchor,
  PLAYBACK_CHAPTERS_NAME,
  SECTION_STARTS_NAME,
} from "@/lib/tts/frozen-script";
import {
  chapterSpansFromSections,
  playbackChaptersWithTimes,
  timePlaybackTree,
  type PlaybackChapter,
} from "@/lib/player/playback-chapters";
import { relocateSections } from "@/lib/tts/section-clock";
import { clearChapterOverlay, refreshChapterOverlay } from "@/lib/tts/chapter-overlay";
import { execute } from "@/lib/turso";
import { streamFinalizeAudiobook, spawnFfmpeg } from "@/lib/tts/stream-finalize";
import type { FrozenSection, JobSegment, SectionJoinKind } from "@/lib/tts/types";
import {
  ConcatAssembleError,
  concatPcm16MonoWithCrossfade,
  ffmpegConcatAvailable,
  resolveConcatCrossfadeMs,
} from "@/lib/tts/crossfade-audio";
import {
  createWavHeader,
  isRawPcmContentType,
  PCM_DEFAULTS,
  readWavSampleRate,
  stripWavHeader,
} from "@/lib/tts/pcm-wav";
import { allIndexesReady, readyCount } from "@/lib/tts/section-index";
import { mixStudioMusicBed } from "@/lib/tts/studio-publish";
import { readStudioState } from "@/lib/tts/studio-sections";
import {
  applyFullBookMastering,
  MASTER_OUTPUT_MP3_BITRATE,
  MASTER_OUTPUT_SAMPLE_RATE,
  masterDenoiseWet,
  masterDeliveryAf,
  masterDeliveryLoudnormAf,
  type MasterChain,
  type MasterEnhanceFn,
} from "@/lib/tts/mastering";
import { masterChainForJob } from "@/lib/tts/master-chain";
import { mapPool } from "@/lib/async-pool";

export { ConcatAssembleError };

const OUTPUT_SAMPLE_RATE = MASTER_OUTPUT_SAMPLE_RATE;
const OUTPUT_MP3_BITRATE = MASTER_OUTPUT_MP3_BITRATE;
/** Full-book encode budget. Section decodes stay on the shorter default. */
const DELIVERY_ENCODE_TIMEOUT_MS = 20 * 60 * 1000;

export type AudioFormat = {
  extension: "mp3" | "wav" | "ogg";
  contentType: string;
};

export function getSegmentFormat(segment: JobSegment): AudioFormat | null {
  const contentType = segment.contentType?.split(";", 1)[0]?.toLowerCase();
  if (contentType === "audio/mpeg" || contentType === "audio/mp3") {
    return { extension: "mp3", contentType: "audio/mpeg" };
  }
  if (
    contentType === "audio/wav" ||
    contentType === "audio/x-wav" ||
    contentType === "audio/pcm" ||
    contentType === "audio/l16"
  ) {
    return { extension: "wav", contentType: "audio/wav" };
  }
  if (contentType === "audio/ogg" || contentType === "application/ogg") {
    return { extension: "ogg", contentType: "audio/ogg" };
  }

  const extension = segment.path.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
  if (extension === "mp3") return { extension, contentType: "audio/mpeg" };
  if (extension === "wav" || extension === "pcm") {
    return { extension: "wav", contentType: "audio/wav" };
  }
  if (extension === "ogg") return { extension, contentType: "audio/ogg" };
  return null;
}

export function readySegmentsSorted(segments: JobSegment[]): JobSegment[] {
  return segments
    .filter((s) => s.status === "ready" && s.path)
    .sort((a, b) => a.index - b.index);
}

/** True when storage path is a single section, not a full-book artifact. */
export function isSectionStoragePath(path: string | null | undefined): boolean {
  return Boolean(path && /\/sections\//.test(path));
}

const PLAYABLE_BOOK_EXTENSIONS = [".mp3", ".wav", ".ogg", ".m4a", ".opus"];

/**
 * True when the path is a single audio file the player can stream. A section
 * path or a section zip (the concat fallback) is not a playable book.
 */
export function isPlayableBookPath(path: string | null | undefined): boolean {
  if (!path || isSectionStoragePath(path)) return false;
  const lower = path.toLowerCase();
  return PLAYABLE_BOOK_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/**
 * How long finalize waits for the derived chapter overlay before flipping the
 * job to `ready`. The overlay is best-effort; a slow or failed request must
 * not hold the finished book back. `0` detaches it entirely.
 */
function chapterOverlayWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.CHAPTER_OVERLAY_WAIT_MS);
  if (Number.isFinite(raw) && raw >= 0 && raw <= 120_000) return Math.floor(raw);
  return 12_000;
}

function resolveFfmpegBin(): string | null {
  if (!ffmpegConcatAvailable()) return null;
  const explicit = process.env.FFMPEG_PATH || process.env.TTS_FFMPEG_PATH;
  return explicit || "ffmpeg";
}

async function runFfmpeg(args: string[], timeoutMs = 180_000): Promise<void> {
  const bin = resolveFfmpegBin();
  if (!bin) throw new ConcatAssembleError("ffmpeg is not available on this host");
  await new Promise<void>((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`ffmpeg timed out: ${stderr.slice(0, 300)}`));
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exit ${code}: ${stderr.slice(0, 300)}`));
    });
  });
}

/** Decode one compressed/WAV section to 44.1 kHz mono s16le WAV. */
export async function decodeSectionToWav(input: Buffer, ext: string): Promise<Buffer> {
  const dir = await mkdtemp(path.join(await ensureJobScratchRoot(), "ec-decode-"));
  try {
    const src = path.join(dir, `in.${ext}`);
    const out = path.join(dir, "out.wav");
    await writeFile(src, input);
    await runFfmpeg([
      "-y",
      "-i",
      src,
      "-ac",
      "1",
      "-ar",
      String(OUTPUT_SAMPLE_RATE),
      "-c:a",
      "pcm_s16le",
      out,
    ]);
    return await readFile(out);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export type DeliveryEncode = {
  buffer: Buffer;
  /** True when the podcast chain (not a loudnorm-only fallback) was applied. */
  deliveryMastered: boolean;
};

/**
 * Encode joined PCM to 44.1 kHz mono 96 kbps MP3.
 *
 * `delivery` runs the podcast chain in this one encode (the default
 * Whole-book path). `join` is the DeepFilter opt-in prep: no tonal
 * chain, so the later pass is the only EQ / loudnorm. `loudnorm` is
 * `TTS_MASTER_SKIP=1`: level the file and leave the spectral chain off.
 */
export async function encodeWavToMp3(
  wav: Buffer,
  mode: "delivery" | "join" | "loudnorm" = "delivery",
  chain: MasterChain = "podcast"
): Promise<DeliveryEncode> {
  const dir = await mkdtemp(path.join(await ensureJobScratchRoot(), "ec-encode-"));
  const started = Date.now();
  try {
    const src = path.join(dir, "in.wav");
    await writeFile(src, wav);
    const encode = async (af: string | null, outName: string) => {
      const out = path.join(dir, outName);
      const args = ["-y", "-i", src, "-ac", "1"];
      if (af) args.push("-af", af);
      args.push(
        "-ar",
        String(OUTPUT_SAMPLE_RATE),
        "-c:a",
        "libmp3lame",
        "-b:a",
        OUTPUT_MP3_BITRATE,
        out
      );
      await runFfmpeg(args, DELIVERY_ENCODE_TIMEOUT_MS);
      return readFile(out);
    };

    if (mode === "join") {
      const buffer = await encode(null, "out.mp3");
      console.log(
        `[concat] join encode ${Date.now() - started}ms (${buffer.length} bytes)`
      );
      return { buffer, deliveryMastered: false };
    }

    if (mode === "loudnorm") {
      const buffer = await encode(masterDeliveryLoudnormAf(chain), "out.mp3");
      console.log(
        `[concat] loudnorm encode ${Date.now() - started}ms (${buffer.length} bytes)`
      );
      return { buffer, deliveryMastered: false };
    }

    try {
      const buffer = await encode(masterDeliveryAf(chain), "out.mp3");
      console.log(
        `[concat] delivery encode ${Date.now() - started}ms (${buffer.length} bytes)`
      );
      return { buffer, deliveryMastered: true };
    } catch (err) {
      console.warn(
        "[concat] delivery chain failed, loudnorm-only encode:",
        err instanceof Error ? err.message : err
      );
      const buffer = await encode(masterDeliveryLoudnormAf(chain), "fallback.mp3");
      console.log(
        `[concat] loudnorm fallback encode ${Date.now() - started}ms (${buffer.length} bytes)`
      );
      return { buffer, deliveryMastered: false };
    }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export type RemuxFn = (
  parts: Buffer[],
  joins: SectionJoinKind[],
  fadeMs: number
) => Promise<Buffer>;

export type RemuxedAudio = DeliveryEncode;

/**
 * Decode compressed sections to PCM, crossfade at joins, encode one MP3.
 * Never returns `Buffer.concat` of the source frames.
 */
export async function remuxCompressedSections(
  parts: Buffer[],
  extension: "mp3" | "ogg" | "wav",
  joins: SectionJoinKind[],
  fadeMs: number,
  chain: MasterChain = "podcast"
): Promise<RemuxedAudio> {
  if (parts.length === 0) {
    throw new ConcatAssembleError("no sections to remux");
  }
  const encodeMode =
    process.env.TTS_MASTER_SKIP === "1"
      ? "loudnorm"
      : masterDenoiseWet() > 0
        ? "join"
        : "delivery";
  if (parts.length === 1) {
    const wav =
      extension === "wav"
        ? parts[0]!
        : await decodeSectionToWav(parts[0]!, extension);
    return encodeWavToMp3(wav, encodeMode, chain);
  }

  const pcmParts: Buffer[] = [];
  const wavs = await mapPool(parts, 3, async (part) =>
    extension === "wav" ? part : decodeSectionToWav(part, extension)
  );
  for (const wav of wavs) {
    pcmParts.push(Buffer.from(stripWavHeader(wav)));
  }

  const acc = concatPcm16MonoWithCrossfade(
    pcmParts,
    OUTPUT_SAMPLE_RATE,
    fadeMs,
    joins
  );

  const wav = Buffer.concat([
    createWavHeader(acc.length, { sampleRate: OUTPUT_SAMPLE_RATE }),
    acc,
  ]);
  return encodeWavToMp3(wav, encodeMode, chain);
}

async function zipSectionBuffers(
  parts: { index: number; buffer: Buffer; ext: string }[]
): Promise<Buffer> {
  const JSZip = (await import("jszip")).default;
  const zip = new JSZip();
  for (const part of parts) {
    zip.file(
      `sections/${String(part.index).padStart(4, "0")}.${part.ext}`,
      part.buffer
    );
  }
  return Buffer.from(await zip.generateAsync({ type: "nodebuffer" }));
}

export async function concatReadySegments(
  segments: JobSegment[],
  logPrefix = "[concat]",
  opts?: {
    total?: number;
    requireAllIndexes?: boolean;
    allowHoles?: boolean;
    crossfadeMs?: number;
    joinKinds?: Array<SectionJoinKind | undefined>;
    remux?: RemuxFn;
    chain?: MasterChain;
  }
): Promise<{
  buffer: Buffer;
  format: AudioFormat;
  /** Podcast chain already ran on this encode, so a second pass would only add a generation of MP3. */
  deliveryMastered?: boolean;
} | null> {
  const total = opts?.total;
  if (
    opts?.requireAllIndexes &&
    !opts.allowHoles &&
    (total === undefined || !allIndexesReady(segments, total))
  ) {
    console.error(
      `${logPrefix} Refusing concat until every index is ready (have ${readyCount(segments)}/${total ?? "?"})`
    );
    return null;
  }

  const ready = readySegmentsSorted(segments);
  if (ready.length === 0) return null;

  if (!opts?.allowHoles && total !== undefined && total > 0) {
    for (let i = 0; i < total; i++) {
      if (ready[i]?.index !== i) {
        console.error(
          `${logPrefix} Refusing concat: gap at index ${i} (playlist is index order)`
        );
        return null;
      }
    }
  }

  const format = getSegmentFormat(ready[0]!);
  if (
    !format ||
    ready.some((s) => getSegmentFormat(s)?.extension !== format.extension)
  ) {
    console.error(`${logPrefix} Mixed or unsupported segment formats`);
    return null;
  }

  const parts: Buffer[] = [];
  let wavSampleRate: number = PCM_DEFAULTS.sampleRate;
  for (const seg of ready) {
    try {
      const buf = await downloadFile(seg.path);
      if (format.extension === "wav") {
        if (isRawPcmContentType(seg.contentType) || seg.path.endsWith(".pcm")) {
          parts.push(buf);
        } else {
          if (parts.length === 0) wavSampleRate = readWavSampleRate(buf);
          parts.push(Buffer.from(stripWavHeader(buf)));
        }
      } else {
        parts.push(buf);
      }
    } catch (err) {
      console.error(`${logPrefix} Failed to read segment ${seg.index}:`, err);
    }
  }

  if (parts.length === 0) return null;

  const fadeMs =
    typeof opts?.crossfadeMs === "number"
      ? opts.crossfadeMs
      : resolveConcatCrossfadeMs();

  const joins: SectionJoinKind[] = ready.map(
    (seg) => opts?.joinKinds?.[seg.index] ?? "paragraph"
  );

  if (format.extension === "wav" && parts.length === 1) {
    return {
      buffer: Buffer.concat([
        createWavHeader(parts[0]!.length, { sampleRate: wavSampleRate }),
        parts[0]!,
      ]),
      format,
    };
  }

  if (format.extension === "wav") {
    const pcm = concatPcm16MonoWithCrossfade(parts, wavSampleRate, fadeMs);
    return {
      buffer: Buffer.concat([
        createWavHeader(pcm.length, { sampleRate: wavSampleRate }),
        pcm,
      ]),
      format,
    };
  }

  if (parts.length === 1) {
    return { buffer: parts[0]!, format };
  }

  let deliveryMastered = false;
  const remux: RemuxFn =
    opts?.remux ??
    (async (p, j, ms) => {
      const out = await remuxCompressedSections(p, format.extension, j, ms, opts?.chain);
      deliveryMastered = out.deliveryMastered;
      return out.buffer;
    });
  if (ffmpegConcatAvailable() || opts?.remux) {
    try {
      const remuxed = await remux(parts, joins, fadeMs);
      if (remuxed?.length) {
        return {
          buffer: remuxed,
          format: { extension: "mp3", contentType: "audio/mpeg" },
          deliveryMastered: opts?.remux ? false : deliveryMastered,
        };
      }
    } catch (err) {
      console.error(
        `${logPrefix} remux failed:`,
        err instanceof Error ? err.message : err
      );
    }
  }

  console.error(
    `${logPrefix} Refusing byte-glued ${format.extension}; ffmpeg remux unavailable`
  );
  throw new ConcatAssembleError(
    "Cannot assemble full.mp3 without ffmpeg remux (byte-glue disabled)"
  );
}

/**
 * Build and upload a single full-book file. Returns the storage path.
 *
 * Multi-section MP3/Ogg is one delivery encode (podcast chain included).
 * That file is uploaded and the job can be marked ready immediately. A
 * second pass runs only for DeepFilter opt-in, a raw single section, or
 * WAV joins that were not encoded here. Enhance errors still ship the
 * uploaded file.
 */
function readPlaybackNode(row: unknown): PlaybackChapter | null {
  if (!row || typeof row !== "object") return null;
  const chapter = row as PlaybackChapter & { children?: unknown };
  if (typeof chapter.title !== "string" || !chapter.title.trim()) return null;
  const children = Array.isArray(chapter.children)
    ? chapter.children.flatMap((child) => {
        const parsed = readPlaybackNode(child);
        return parsed ? [parsed] : [];
      })
    : undefined;
  return {
    index: typeof chapter.index === "number" ? chapter.index : 0,
    title: chapter.title,
    startFraction: typeof chapter.startFraction === "number" ? chapter.startFraction : 0,
    ...(typeof chapter.charStart === "number" ? { charStart: chapter.charStart } : {}),
    ...(typeof chapter.level === "number" ? { level: chapter.level } : {}),
    ...(typeof chapter.subtitle === "string" && chapter.subtitle.trim()
      ? { subtitle: chapter.subtitle }
      : {}),
    ...(children && children.length > 0 ? { children } : {}),
  };
}

async function readPlaybackTree(jobId: string): Promise<PlaybackChapter[] | null> {
  try {
    const parsed = JSON.parse(
      (await downloadFile(`audiobooks/${jobId}/${PLAYBACK_CHAPTERS_NAME}`)).toString("utf8")
    ) as { chapters?: unknown };
    if (!Array.isArray(parsed.chapters)) return null;
    const chapters = parsed.chapters.flatMap((row) => {
      const chapter = readPlaybackNode(row);
      return chapter ? [chapter] : [];
    });
    if (!chapters.some((chapter) => typeof chapter.charStart === "number")) return null;
    return chapters;
  } catch {
    return null;
  }
}

const SPEAKABLE_LOAD_TIMEOUT_MS = 15_000;

/**
 * Outline sections in the coordinates of `speakable.txt`, where the stored
 * chapter tree is anchored. Any failure keeps the outline offsets.
 */
async function sectionsInSpeakable(
  jobId: string,
  outline: FrozenSection[]
): Promise<Array<{ charStart: number; charEnd: number; text: string }>> {
  const plain = outline.map((section) => ({
    charStart: section.charStart,
    charEnd: section.charEnd,
    text: section.text,
  }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const speakable = await Promise.race([
      loadFrozenSpeakable(jobId),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), SPEAKABLE_LOAD_TIMEOUT_MS);
      }),
    ]);
    return speakable ? relocateSections(plain, speakable) : plain;
  } catch (err) {
    console.warn(
      `[Job ${jobId}] speakable offsets skipped:`,
      err instanceof Error ? err.message : err
    );
    return plain;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Store one audiobook object, then remove it if the book was deleted or
 * cancelled while the upload was in flight.
 */
async function putAudiobookObject(
  jobId: string,
  write: () => Promise<{ path: string }>
): Promise<{ path: string }> {
  if (await jobAudiobookClosed(jobId)) {
    throw new Error("job closed before audiobook upload");
  }
  const uploaded = await write();
  if (await jobAudiobookClosed(jobId)) {
    await deleteFile(uploaded.path).catch(() => undefined);
    throw new Error("job closed before audiobook upload");
  }
  return uploaded;
}

export async function materializeFullAudiobook(
  jobId: string,
  segments: JobSegment[],
  total?: number,
  opts?: {
    alreadyMastered?: boolean;
    enhance?: MasterEnhanceFn;
    crossfadeMs?: number;
    allowHoles?: boolean;
    joinKinds?: Array<SectionJoinKind | undefined>;
    remux?: RemuxFn;
    outputPrefix?: string;
    leaseToken?: string;
    attemptTiming?: { onDuration: (seconds: number) => void };
    /** Fired after the playable full file is on storage, before any second pass. */
    onDryUploaded?: (path: string) => Promise<void>;
  }
): Promise<string | null> {
  const outputPrefix = opts?.outputPrefix ?? `audiobooks/${jobId}`;
  const leaseToken = opts?.leaseToken;
  const timingPrefix = opts?.attemptTiming ? outputPrefix : `audiobooks/${jobId}`;
  const expected = total ?? readySegmentsSorted(segments).length;
  const chain = await masterChainForJob(jobId);
  if (!opts?.remux && !opts?.enhance && ffmpegConcatAvailable()) {
    const ready = readySegmentsSorted(segments);
    const format = ready[0] ? getSegmentFormat(ready[0]) : null;
    if (
      format &&
      ready.every((segment) => getSegmentFormat(segment)?.extension === format.extension) &&
      (opts?.allowHoles ||
        expected <= 0 ||
        (ready.length === expected && ready.every((segment, index) => segment.index === index)))
    ) {
      const fadeMs =
        typeof opts?.crossfadeMs === "number" ? opts.crossfadeMs : resolveConcatCrossfadeMs();
      try {
        // A re-finalize invalidates the previous attempt's derived overlay.
        await clearChapterOverlay(jobId, `${outputPrefix}/full.mp3`);
        const outline = await loadFrozenSectionOutline(jobId);
        const spans = outline ? chapterSpansFromSections(outline) : [];
        // sectionStarts inside the join follow file order. Chapter spans
        // index the section, which differs when a section is missing.
        const positionOf = new Map(ready.map((segment, position) => [segment.index, position]));
        const fileSpans = spans.flatMap((span) => {
          const position = positionOf.get(span.sectionIndex);
          if (position == null) return [];
          return [
            {
              title: span.title,
              sectionIndex: position,
              ...(span.charOffset != null && span.charOffset > 0
                ? {
                    charOffset: span.charOffset,
                    sectionChars: span.sectionChars,
                    ...(span.sectionText ? { sectionText: span.sectionText } : {}),
                  }
                : {}),
            },
          ];
        });
        const streamed = await streamFinalizeAudiobook(
          jobId,
          ready.map((segment) => ({
            storagePath: segment.path,
            extension: format.extension,
            join: opts?.joinKinds?.[segment.index] ?? "paragraph",
            premastered: segment.mastered === true,
          })),
          fadeMs,
          {
            download: downloadFileToPath,
            upload: async (localPath, contentType) => {
              const uploaded = await putAudiobookObject(jobId, () =>
                uploadFileFromPath(
                  outputPrefix,
                  "full.mp3",
                  localPath,
                  contentType
                )
              );
              return uploaded.path;
            },
            uploadWithPrefix: async (prefix, localPath, contentType, skipBytes) => {
              const uploaded = await putAudiobookObject(jobId, () =>
                uploadFileWithPrefix(
                  outputPrefix,
                  "full.mp3",
                  prefix,
                  localPath,
                  contentType,
                  skipBytes
                )
              );
              return uploaded.path;
            },
            run: spawnFfmpeg,
          },
          process.env,
          fileSpans.length > 0 ? { chapters: fileSpans } : undefined
        );
        console.log(
          `[Job ${jobId}] streamed full audiobook ${streamed.storagePath} mastered=${streamed.deliveryMastered}`
        );
        if (
          streamed.sectionStarts &&
          streamed.totalSeconds &&
          streamed.totalSeconds > 0
        ) {
          // The measured length is the only source a browser can trust for
          // a copy-joined book, so persist it for the player.
          const measuredSeconds = Math.round(streamed.totalSeconds);
          if (opts?.attemptTiming) opts.attemptTiming.onDuration(measuredSeconds);
          else await execute(
            `UPDATE jobs SET duration_seconds = ?, updated_at = unixepoch()
             WHERE id = ? AND deleted_at IS NULL${leaseToken ? " AND processing_lease_token = ?" : ""}`,
            [measuredSeconds, jobId, ...(leaseToken ? [leaseToken] : [])]
          ).catch(() => undefined);
          // sectionStarts follow the `ready` array order; chapters index sections.
          const startsBySection: number[] = [];
          ready.forEach((segment, position) => {
            const start = streamed.sectionStarts?.[position];
            if (typeof start === "number") startsBySection[segment.index] = start;
          });
          await playbackChapterAnchor(jobId);
          const storedTree = await readPlaybackTree(jobId);
          const timedTree =
            storedTree && outline
              ? timePlaybackTree(
                  storedTree,
                  await sectionsInSpeakable(jobId, outline),
                  startsBySection,
                  streamed.totalSeconds
                )
              : [];
          const chapters =
            timedTree.length > 0
              ? timedTree
              : playbackChaptersWithTimes(spans, startsBySection, streamed.totalSeconds);
          if (chapters.length > 0) {
            await putAudiobookObject(jobId, () =>
              uploadFile(
                timingPrefix,
                PLAYBACK_CHAPTERS_NAME,
                Buffer.from(
                  JSON.stringify({
                    chapters,
                    sectionStarts: startsBySection,
                    totalSeconds: streamed.totalSeconds,
                  }),
                  "utf8"
                ),
                "application/json"
              )
            )
              .then(async () => {
                await putAudiobookObject(jobId, () =>
                  uploadFile(
                    timingPrefix,
                    SECTION_STARTS_NAME,
                    Buffer.from(
                      JSON.stringify({
                        sectionStarts: startsBySection,
                        totalSeconds: streamed.totalSeconds,
                      }),
                      "utf8"
                    ),
                    "application/json"
                  )
                ).catch(() => undefined);
                console.log(
                  `[Job ${jobId}] playback chapters timed (${chapters.length} chapters, ${Math.round(streamed.totalSeconds!)}s)`
                );
              })
              .catch((err: unknown) => {
                console.warn(
                  `[Job ${jobId}] timed playback chapters skipped:`,
                  err instanceof Error ? err.message : err
                );
              });
          }
        }
        // Derived overlay only: never blocks or replaces the chapter files.
        // Write it before the ready transition so a poll that sees `ready`
        // already gets the same chapters on every load, and a one-shot finalize
        // (Modal concat) does not exit while the request is still in flight.
        if (outline && outline.length > 0 && streamed.sectionStarts && streamed.totalSeconds) {
          const startsBySection: number[] = [];
          ready.forEach((segment, position) => {
            const start = streamed.sectionStarts?.[position];
            if (typeof start === "number") startsBySection[segment.index] = start;
          });
          const overlay = refreshChapterOverlay(
            jobId,
            {
              sections: outline,
              segments,
              sectionStarts: startsBySection,
              totalSeconds: streamed.totalSeconds,
              joinKinds: ready.map((segment) => opts?.joinKinds?.[segment.index]),
              crossfadeMs: fadeMs,
            },
            { log: (message) => console.log(message), audioPath: streamed.storagePath }
          );
          const waitMs = chapterOverlayWaitMs();
          if (waitMs > 0) {
            await Promise.race([
              overlay,
              new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, waitMs);
                if (typeof timer.unref === "function") timer.unref();
              }),
            ]);
          } else {
            void overlay;
          }
        }
        // After the timed chapter file, so a poll that sees ready also sees it.
        if (opts?.onDryUploaded) await opts.onDryUploaded(streamed.storagePath);
        const music = await readStudioState(jobId).catch(() => null);
        if (music?.musicEnabled && music.musicStorageKey) {
          const dryBytes = await downloadFile(streamed.storagePath).catch(() => null);
          if (dryBytes) {
            const mixed = await mixStudioMusicBed(jobId, dryBytes);
            if (mixed !== dryBytes) {
              await putAudiobookObject(jobId, () =>
                uploadFile(outputPrefix, "full.mp3", mixed, "audio/mpeg")
              );
              console.log(`[Job ${jobId}] mixed optional music bed under narration`);
            }
          }
        }
        return streamed.storagePath;
      } catch (err) {
        console.error(
          `[Job ${jobId}] streamed finalize failed:`,
          err instanceof Error ? err.message : err
        );
        return null;
      }
    }
  }
  let built: {
    buffer: Buffer;
    format: AudioFormat;
    deliveryMastered?: boolean;
  } | null = null;
  try {
    built = await concatReadySegments(
      segments,
      `[Job ${jobId} finalize]`,
      {
        total: expected,
        requireAllIndexes: !opts?.allowHoles,
        allowHoles: opts?.allowHoles,
        crossfadeMs: opts?.crossfadeMs,
        joinKinds: opts?.joinKinds,
        remux: opts?.remux,
        chain,
      }
    );
  } catch (err) {
    if (err instanceof ConcatAssembleError && opts?.allowHoles) {
      console.warn(`[Job ${jobId}] remux failed with holes — shipping section zip`);
      return zipAndUploadSections(jobId, segments, timingPrefix);
    }
    if (err instanceof ConcatAssembleError) {
      console.error(`[Job ${jobId}] assemble failed:`, err.message);
      try {
        return await zipAndUploadSections(jobId, segments, timingPrefix);
      } catch (zipErr) {
        console.error(`[Job ${jobId}] section zip also failed:`, zipErr);
        return null;
      }
    }
    throw err;
  }
  if (!built) return null;

  const dry = await putAudiobookObject(jobId, () =>
    uploadFile(
      outputPrefix,
      `full.${built.format.extension}`,
      built.buffer,
      built.format.contentType
    )
  );
  console.log(
    `[Job ${jobId}] wrote dry audiobook ${dry.path} (${built.buffer.length} bytes, ${readySegmentsSorted(segments).length} sections)`
  );
  if (opts?.onDryUploaded) {
    await opts.onDryUploaded(dry.path);
  }

  const inlineMastered =
    Boolean(built.deliveryMastered) && masterDenoiseWet() <= 0 && !opts?.enhance;
  const mastered = await applyFullBookMastering(built.buffer, built.format, {
    alreadyMastered: opts?.alreadyMastered || inlineMastered,
    enhance: opts?.enhance,
    logPrefix: `[Job ${jobId}]`,
    chain,
  });
  if (mastered.mastered && !mastered.buffer.equals(built.buffer)) {
    await putAudiobookObject(jobId, () =>
      uploadFile(
        outputPrefix,
        `full.${built.format.extension}`,
        mastered.buffer,
        built.format.contentType
      )
    );
    console.log(
      `[Job ${jobId}] overwrote full audiobook ${dry.path} after remaster (${mastered.buffer.length} bytes)`
    );
  } else {
    console.log(
      `[Job ${jobId}] remaster skipped or identical (${mastered.reason})`
    );
  }
  const music = await readStudioState(jobId).catch(() => null);
  const mixed =
    music?.musicEnabled && music.musicStorageKey
      ? await mixStudioMusicBed(jobId, mastered.buffer)
      : mastered.buffer;
  if (mixed !== mastered.buffer) {
    await putAudiobookObject(jobId, () =>
      uploadFile(
        outputPrefix,
        `full.${built.format.extension}`,
        mixed,
        built.format.contentType
      )
    );
    console.log(`[Job ${jobId}] mixed optional music bed under narration`);
  }
  return dry.path;
}

async function zipAndUploadSections(
  jobId: string,
  segments: JobSegment[],
  outputPrefix: string
): Promise<string | null> {
  const ready = readySegmentsSorted(segments);
  if (ready.length === 0) return null;
  const parts: { index: number; buffer: Buffer; ext: string }[] = [];
  for (const seg of ready) {
    try {
      const buf = await downloadFile(seg.path);
      const ext = getSegmentFormat(seg)?.extension ?? "mp3";
      parts.push({ index: seg.index, buffer: buf, ext });
    } catch {
      /* skip unreadable */
    }
  }
  if (parts.length === 0) return null;
  const zip = await zipSectionBuffers(parts);
  const uploaded = await putAudiobookObject(jobId, () =>
    uploadFile(outputPrefix, "sections.zip", zip, "application/zip")
  );
  console.log(
    `[Job ${jobId}] shipped section zip ${uploaded.path} (${parts.length} sections) because remux was unavailable`
  );
  return uploaded.path;
}
