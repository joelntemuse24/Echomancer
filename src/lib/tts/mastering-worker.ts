/**
 * VM-worker spawn pipeline: podcast delivery
 * chain (high-pass, low-mid cut, presence, light de-ess, loudnorm) at
 * 44.1 kHz mono speech MP3. DeepFilterNet3 `deep-filter` amix is opt-in
 * (`TTS_MASTER_DFN=1` or `TTS_MASTER_DFN_WET>0`). The default Whole-book
 * path applies this chain once during remux and skips this module.
 *
 * Do not import this module from `src/app/api/**`. It is loaded via a
 * webpack-ignored dynamic import from `mastering.ts` after the Vercel
 * host check fails closed. No ffmpeg/torch npm packages.
 */

import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import {
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { ffmpegFailureReporter, type FfmpegContext } from "@/lib/tts/ffmpeg-failure";
import { ensureJobScratchRoot } from "@/lib/tts/job-scratch";
import { isEmptyOrSilentAudio } from "@/lib/tts/audio-guard";
import {
  DFN3_DELAY_SAMPLES_48K,
  MASTER_DFN_CHUNK_SECONDS,
  MASTER_OUTPUT_MP3_BITRATE,
  masterBlendFilterComplex,
  masterDenoiseWet,
  masterEncodeArgs,
  masterDeliveryAf,
  type MasterableAudioFormat,
  type MasterChain,
} from "@/lib/tts/mastering";

const DEFAULT_TIMEOUT_MS = 50 * 60 * 1000;

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveDeepFilterBin(): string | null {
  const candidates = [
    process.env.DEEP_FILTER_BIN,
    process.env.TTS_DEEP_FILTER_BIN,
    "/usr/local/bin/deep-filter",
    path.join(process.cwd(), "vendor/deep-filter/deep-filter"),
  ].filter((value): value is string => Boolean(value));

  for (const candidate of candidates) {
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

export function resolveFfmpegBin(): string {
  const explicit = process.env.FFMPEG_PATH || process.env.TTS_FFMPEG_PATH;
  if (explicit && isExecutable(explicit)) return explicit;
  return "ffmpeg";
}

function runCommand(
  cmd: string,
  args: string[],
  timeoutMs: number,
  context?: FfmpegContext
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    };

    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    const report = context && ffmpegFailureReporter(child, context);
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > 8_000) stderr = stderr.slice(-8_000);
    });
    const timer = setTimeout(() => {
      report?.("timeout");
      child.kill("SIGKILL");
      finish(
        new Error(`${path.basename(cmd)} timed out after ${timeoutMs}ms`)
      );
    }, timeoutMs);
    child.on("error", (err) => {
      if (settled) return;
      report?.("spawn-error");
      finish(err);
    });
    child.on("close", (code, signal) => {
      if (settled) return;
      if (code === 0) {
        finish();
        return;
      }
      report?.("exit", code, signal);
      finish(
        new Error(
          `${path.basename(cmd)} exited ${signal ?? code}: ${stderr.trim() || "no stderr"}`
        )
      );
    });
  });
}

function encodeArgs(format: MasterableAudioFormat): string[] {
  return masterEncodeArgs(format);
}

async function findEnhancedWav(
  enhanceDir: string,
  dryWavPath: string
): Promise<string> {
  const names = await readdir(enhanceDir);
  const wavs = names
    .filter((name) => name.toLowerCase().endsWith(".wav"))
    .map((name) => path.join(enhanceDir, name));
  const dryResolved = path.resolve(dryWavPath);
  const enhanced = wavs.find((file) => path.resolve(file) !== dryResolved);
  if (enhanced) return enhanced;
  if (wavs[0]) return wavs[0];
  throw new Error("deep-filter produced no WAV output");
}

async function wavFileDurationSeconds(file: string): Promise<number> {
  const fh = await open(file, "r");
  try {
    const head = Buffer.alloc(4096);
    const { bytesRead } = await fh.read(head, 0, head.length, 0);
    return wavPcmDurationSeconds(head.subarray(0, bytesRead)) ?? 0;
  } finally {
    await fh.close();
  }
}

function wavPcmDurationSeconds(buffer: Buffer): number | null {
  if (buffer.length < 44) return null;
  if (buffer.toString("ascii", 0, 4) !== "RIFF") return null;
  if (buffer.toString("ascii", 8, 12) !== "WAVE") return null;
  let offset = 12;
  let sampleRate = 0;
  let numChannels = 0;
  let bitDepth = 0;
  let dataBytes = 0;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    if (id === "fmt " && size >= 16 && dataStart + 16 <= buffer.length) {
      numChannels = buffer.readUInt16LE(dataStart + 2);
      sampleRate = buffer.readUInt32LE(dataStart + 4);
      bitDepth = buffer.readUInt16LE(dataStart + 14);
    } else if (id === "data") {
      dataBytes = Math.max(0, Math.min(size, buffer.length - dataStart));
      break;
    }
    offset = dataStart + size + (size % 2);
  }
  const bytesPerSec = sampleRate * numChannels * (bitDepth / 8);
  if (bytesPerSec <= 0) return null;
  return dataBytes / bytesPerSec;
}

async function enhanceWav(
  ffmpeg: string,
  deepFilter: string,
  dryWav: string,
  workDir: string,
  timeoutMs: number,
  fileRemaster?: { jobId?: string }
): Promise<string> {
  const enhanceDir = path.join(workDir, "dfn");
  await mkdir(enhanceDir, { recursive: true });

  const duration = await wavFileDurationSeconds(dryWav);
  const chunkSec = Number(
    process.env.TTS_MASTER_DFN_CHUNK_SECONDS || MASTER_DFN_CHUNK_SECONDS
  );

  if (duration <= chunkSec + 1) {
    await runCommand(
      deepFilter,
      ["-o", enhanceDir, "--compensate-delay", dryWav],
      timeoutMs
    );
    return findEnhancedWav(enhanceDir, dryWav);
  }

  const chunkIn = path.join(enhanceDir, "in");
  const chunkOut = path.join(enhanceDir, "out");
  await mkdir(chunkIn, { recursive: true });
  await mkdir(chunkOut, { recursive: true });
  await runCommand(
    ffmpeg,
    [
      "-y",
      "-i",
      dryWav,
      "-f",
      "segment",
      "-segment_time",
      String(chunkSec),
      "-reset_timestamps",
      "1",
      "-c",
      "copy",
      path.join(chunkIn, "part_%03d.wav"),
    ],
    timeoutMs,
    fileRemaster && { ...fileRemaster, stage: "file-remaster-segment" }
  );

  const parts = (await readdir(chunkIn))
    .filter((name) => name.toLowerCase().endsWith(".wav"))
    .sort();
  if (parts.length === 0) {
    throw new Error("ffmpeg produced no DFN chunks");
  }

  const enhancedParts: string[] = [];
  for (const part of parts) {
    const inPath = path.join(chunkIn, part);
    const oneOut = path.join(chunkOut, path.parse(part).name);
    await mkdir(oneOut, { recursive: true });
    await runCommand(
      deepFilter,
      ["-o", oneOut, inPath],
      timeoutMs
    );
    enhancedParts.push(await findEnhancedWav(oneOut, inPath));
  }

  const listFile = path.join(enhanceDir, "concat.txt");
  await writeFile(
    listFile,
    enhancedParts
      .map((file) => `file '${file.replace(/'/g, "'\\''")}'`)
      .join("\n")
  );
  const joined = path.join(enhanceDir, "joined.wav");
  await runCommand(
    ffmpeg,
    ["-y", "-f", "concat", "-safe", "0", "-i", listFile, "-c", "copy", joined],
    timeoutMs,
    fileRemaster && { ...fileRemaster, stage: "file-remaster-concat" }
  );

  const trimmed = path.join(enhanceDir, "enhanced.wav");
  await runCommand(
    ffmpeg,
    [
      "-y",
      "-i",
      joined,
      "-af",
      `atrim=start_sample=${DFN3_DELAY_SAMPLES_48K}`,
      "-c:a",
      "pcm_s16le",
      trimmed,
    ],
    timeoutMs,
    fileRemaster && { ...fileRemaster, stage: "file-remaster-trim" }
  );
  return trimmed;
}

/**
 * Optional DFN3 enhance (env opt-in + binary present), then the podcast
 * delivery chain and 44.1 kHz mono speech MP3. Default Whole-book jobs
 * skip this function: the chain already ran on the PCM join. Missing
 * deep-filter still remasters with ffmpeg. Errors throw to
 * `applyFullBookMastering` (fail-open).
 */
export async function enhanceConcatenatedAudiobook(
  buffer: Buffer,
  format: MasterableAudioFormat,
  chain: MasterChain = "podcast"
): Promise<Buffer> {
  const ffmpeg = resolveFfmpegBin();
  const deepFilter = resolveDeepFilterBin();
  const wet = masterDenoiseWet();
  const timeoutMs = Number(
    process.env.TTS_MASTER_TIMEOUT_MS || DEFAULT_TIMEOUT_MS
  );
  const dir = await mkdtemp(path.join(await ensureJobScratchRoot(), "ec-master-"));
  const useDfn = Boolean(deepFilter && wet > 0);
  const started = Date.now();
  console.log(
    useDfn
      ? `[master] DeepFilter wet=${wet} then podcast delivery chain`
      : `[master] podcast delivery remaster (DFN wet=${wet})`
  );

  try {
    const inputPath = path.join(dir, `input.${format.extension}`);
    const dryWav = path.join(dir, "dry.wav");
    const outPath = path.join(dir, `out.${format.extension}`);

    await writeFile(inputPath, buffer);

    let enhancedWav: string | null = null;
    if (useDfn && deepFilter) {
      try {
        await runCommand(
          ffmpeg,
          [
            "-y",
            "-i",
            inputPath,
            "-ac",
            "1",
            "-ar",
            "48000",
            "-c:a",
            "pcm_s16le",
            dryWav,
          ],
          timeoutMs
        );
        enhancedWav = await enhanceWav(
          ffmpeg,
          deepFilter,
          dryWav,
          dir,
          timeoutMs
        );
      } catch (err) {
        console.warn(
          "[master] DeepFilter skipped, ffmpeg-only remaster:",
          err instanceof Error ? err.message : err
        );
        enhancedWav = null;
      }
    }

    if (enhancedWav) {
      await runCommand(
        ffmpeg,
        [
          "-y",
          "-i",
          enhancedWav,
          "-i",
          dryWav,
          "-filter_complex",
          masterBlendFilterComplex(wet, 1 - wet, chain),
          "-map",
          "[out]",
          "-ac",
          "1",
          ...encodeArgs(format),
          outPath,
        ],
        timeoutMs
      );
    } else {
      await runCommand(
        ffmpeg,
        [
          "-y",
          "-i",
          inputPath,
          "-ac",
          "1",
          "-af",
          masterDeliveryAf(chain),
          ...encodeArgs(format),
          outPath,
        ],
        timeoutMs
      );
    }

    const mastered = await readFile(outPath);
    if (isEmptyOrSilentAudio(mastered)) {
      throw new Error("mastering produced silent audio");
    }
    console.log(
      `[master] remaster done in ${Date.now() - started}ms (${mastered.length} bytes, dfn=${Boolean(enhancedWav)})`
    );
    return mastered;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * DeepFilter opt-in on a joined WAV that already lives on disk.
 * Writes an MP3. Does not read the book into a Buffer.
 */
export async function remasterAudioFile(
  inputWav: string,
  outMp3: string,
  jobId?: string,
  chain: MasterChain = "podcast"
): Promise<void> {
  const ffmpeg = resolveFfmpegBin();
  const deepFilter = resolveDeepFilterBin();
  const wet = masterDenoiseWet();
  const timeoutMs = Number(process.env.TTS_MASTER_TIMEOUT_MS || DEFAULT_TIMEOUT_MS);
  const dir = await mkdtemp(path.join(await ensureJobScratchRoot(), "ec-master-"));
  const started = Date.now();
  try {
    let enhancedWav: string | null = null;
    if (deepFilter && wet > 0) {
      try {
        const dryWav = path.join(dir, "dry.wav");
        await runCommand(
          ffmpeg,
          ["-y", "-i", inputWav, "-ac", "1", "-ar", "48000", "-c:a", "pcm_s16le", dryWav],
          timeoutMs,
          { jobId, stage: "file-remaster-decode" }
        );
        enhancedWav = await enhanceWav(ffmpeg, deepFilter, dryWav, dir, timeoutMs, { jobId });
      } catch (err) {
        console.warn(
          "[master] DeepFilter skipped, ffmpeg-only remaster:",
          err instanceof Error ? err.message : err
        );
      }
    }
    if (enhancedWav) {
      const dryWav = path.join(dir, "dry.wav");
      await runCommand(
        ffmpeg,
        [
          "-y",
          "-i",
          enhancedWav,
          "-i",
          dryWav,
          "-filter_complex",
          masterBlendFilterComplex(wet, 1 - wet, chain),
          "-map",
          "[out]",
          "-ac",
          "1",
          "-ar",
          "44100",
          "-c:a",
          "libmp3lame",
          "-b:a",
          MASTER_OUTPUT_MP3_BITRATE,
          outMp3,
        ],
        timeoutMs,
        { jobId, stage: "file-remaster-encode" }
      );
    } else {
      await runCommand(
        ffmpeg,
        [
          "-y",
          "-i",
          inputWav,
          "-ac",
          "1",
          "-af",
          masterDeliveryAf(chain),
          "-ar",
          "44100",
          "-c:a",
          "libmp3lame",
          "-b:a",
          MASTER_OUTPUT_MP3_BITRATE,
          outMp3,
        ],
        timeoutMs,
        { jobId, stage: "file-remaster-encode" }
      );
    }
    console.log(`[master] file remaster done in ${Date.now() - started}ms`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
