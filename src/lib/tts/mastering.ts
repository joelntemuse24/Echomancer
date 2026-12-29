/**
 * Whole-book mastering gate + fail-open wrapper.
 *
 * Default delivery chain is ffmpeg-only and runs once, on the PCM join,
 * before the single 44.1 kHz mono MP3 encode: speech high-pass, a
 * wide low-mid cut, a small presence lift, a light de-esser, then EBU
 * R128 `loudnorm`. DeepFilterNet3 is opt-in (`TTS_MASTER_DFN=1` and/or
 * `TTS_MASTER_DFN_WET>0`) and is the only path that still runs a second
 * pass. Only on the always-on VM worker. Live
 * Listen / preview / clone POST never call this. Cue tags are already
 * on the frozen speakable; this pass does not retag. The spawn pipeline
 * lives in `mastering-worker.ts` and is loaded with a dynamic import
 * that Next is told to ignore.
 */

import { wavDurationSeconds } from "@/lib/tts/mp3-duration";
import { voiceEqStageAf } from "@/lib/tts/voice-eq";

export type MasterableAudioFormat = {
  extension: "mp3" | "wav" | "ogg";
  contentType: string;
};


/**
 * DeepFilterNet3 wet mix when explicitly enabled (`TTS_MASTER_DFN=1`
 * without a wet override). Lighter than 70/30 so clean TTS does not
 * sound washed. Default remaster skips DFN (wet 0).
 */
export const MASTER_BLEND_ENHANCED = 0.4;
/** Dry concat mix. */
export const MASTER_BLEND_DRY = 0.6;
/**
 * Integrated loudness target (LUFS). Spoken-word podcast preset used by
 * Apple Podcasts and Auphonic (−16 LUFS), inside the −16 to −19 speech
 * band. A short take measured in one pass lands quiet of this (about
 * −17 LUFS). Section mastering measures once, then applies the linear
 * correction. The whole-book fallback does not run that chain again.
 */
export const MASTER_LOUDNORM_I = -16;
/**
 * True-peak ceiling before the MP3 encoder (dBTP). −1.5 leaves codec
 * headroom so the delivered file stays at or under −1 dBTP.
 */
export const MASTER_LOUDNORM_TP = -1.5;
/**
 * Arthur true-peak ceiling (dBTP). Softer than the podcast −1.5 so his
 * natural crest factor stays. Loudness range stays `MASTER_LOUDNORM_LRA`.
 */
export const ARTHUR_MASTER_LOUDNORM_TP = -1.0;

/** Section mastering chain. */
export type MasterChain = "podcast" | "arthur";

export function parseMasterChain(value: unknown): MasterChain {
  if (value === "arthur" || value === "podcast") return value;
  return "podcast";
}

export function masterChainForCatalogVoice(
  catalogVoiceId?: string | null
): MasterChain {
  return catalogVoiceId === "arthur" ? "arthur" : "podcast";
}
/**
 * Loudness range passed to `loudnorm`. 11 is wide on purpose: normalized
 * TTS narration already sits well under that, so the one-pass dynamic
 * normalizer does not gate pauses or pump. A tighter LRA would.
 */
export const MASTER_LOUDNORM_LRA = 11;
/** Final Whole-book sample rate. */
export const MASTER_OUTPUT_SAMPLE_RATE = 44_100;
const BITRATE_RE = /^\d{2,3}k$/;
/**
 * Read the delivery bitrate once at module load. `AUDIOBOOK_BITRATE` must
 * look like `96k` or `128k`; anything else keeps the 128 kbps default.
 */
function resolveMasterOutputMp3Bitrate(raw: string | undefined): string {
  return raw && BITRATE_RE.test(raw) ? raw : "128k";
}
/**
 * Spoken-word MP3 bitrate, mono. Defaults to 128 kbps: at 64 kbps the encoder
 * spends its budget on the 1-6 kHz consonant band and the narration sounds
 * duller than the same voice at 128 kbps. Compare 25 dB SNR for 64k against
 * the 44.1 kHz source, with the error concentrated below 6 kHz. Override with
 * `AUDIOBOOK_BITRATE` (for example `96k`) to trade size for quality. Invalid
 * values fall back to the default. The podcast filter chain is unchanged.
 */
export const MASTER_OUTPUT_MP3_BITRATE = resolveMasterOutputMp3Bitrate(
  process.env.AUDIOBOOK_BITRATE
);
/** Skip enhance for clips shorter than this (seconds). */
export const MASTER_MIN_DURATION_SECONDS = 2;
/**
 * Section mastering uses a single measured gain below this length.
 * ffmpeg 5.1's linear loudnorm lands near −32 LUFS on a title of about
 * 3 seconds, and 6.1/7.1 still sit a couple of LU quiet of −16. At 3
 * seconds and above the measured two-pass stays.
 */
export const SHORT_SECTION_MASTER_SECONDS = 3;
/** The single gain is not allowed to run away on a near-silent clip. */
export const SHORT_SECTION_GAIN_CLAMP_DB = 24;
/** DFN3 processes this many seconds at a time so a full book fits in RAM. */
export const MASTER_DFN_CHUNK_SECONDS = 180;
/**
 * DFN3 STFT + lookahead delay at 48 kHz
 * (`fft_size - hop_size + lookahead * hop_size`, 960 / 480 / 2).
 * Used when chunking (per-chunk `--compensate-delay` would drop samples
 * at every cut).
 */
export const DFN3_DELAY_SAMPLES_48K = 1440;
/** CBR-ish bytes/sec used to estimate MP3/Ogg length (128 kbps). */
const ESTIMATED_COMPRESSED_BYTES_PER_SEC = 16_000;

export type MasterEnhanceFn = (
  buffer: Buffer,
  format: MasterableAudioFormat
) => Promise<Buffer>;

export type MasterResult = {
  buffer: Buffer;
  mastered: boolean;
  reason:
    | "ok"
    | "skipped-host"
    | "too-short"
    | "already-mastered"
    | "failed-open";
};

export function shouldAttemptMastering(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (env.TTS_MASTER_SKIP === "1") return false;
  // Never on Vercel — ffmpeg / deep-filter are not in the isolate image.
  if (env.VERCEL === "1") return false;
  if (env.WORKER === "1") return true;
  if (env.TTS_MASTER_FULL_BOOK === "1") return true;
  // The VM installer sets this. A Vercel isolate does not.
  if (env.DEEP_FILTER_BIN) return true;
  return false;
}

/** ffmpeg filter_complex for the opt-in DFN blend + podcast delivery chain. */
export function masterBlendFilterComplex(
  wet: number = MASTER_BLEND_ENHANCED,
  dry: number = MASTER_BLEND_DRY,
  chain: MasterChain = "podcast"
): string {
  return [
    `[0:a]volume=${wet}[e]`,
    `[1:a]volume=${dry}[d]`,
    `[e][d]amix=inputs=2:duration=first:normalize=0:dropout_transition=0[mix]`,
    `[mix]${masterDeliveryAf(chain)}[out]`,
  ].join(";");
}

/** EBU R128 loudnorm stage. Always last in the delivery chain. */
export function masterLoudnormAf(truePeakDb: number = MASTER_LOUDNORM_TP): string {
  return `loudnorm=I=${MASTER_LOUDNORM_I}:TP=${truePeakDb}:LRA=${MASTER_LOUDNORM_LRA}`;
}

/** Arthur loudnorm: −16 LUFS, −1.0 dBTP, LRA 11. No spectral filters. */
export function masterArthurLoudnormAf(): string {
  return masterLoudnormAf(ARTHUR_MASTER_LOUDNORM_TP);
}

/**
 * Spectral filters, then the shared voice curve, then loudnorm.
 * The curve is empty when `TTS_VOICE_EQ=0`, and this returns the
 * previous chain. Loudnorm still sees the filtered signal, so the
 * LUFS and true-peak targets do not move.
 */
function withVoiceEq(
  spectral: string,
  loudnorm: string,
  env: NodeJS.ProcessEnv
): string {
  const stage = voiceEqStageAf(env);
  return stage ? `${spectral},${stage},${loudnorm}` : `${spectral},${loudnorm}`;
}

/**
 * Spectral chain ahead of loudnorm. Same filter cost class as the old
 * phone-Smooth EQ (a handful of biquads plus one light de-esser).
 *
 * - highpass 80 Hz, 2 poles — rumble out, speech fundamentals stay
 * - wide −1.8 dB at 280 Hz — boxiness / mud, instead of a low-mid boost
 * - +1.6 dB at 3.4 kHz — consonant presence / intelligibility
 * - deesser i=0.4 — Airwindows-style (intensity is a 5th-power curve,
 *   so 0.4 is moderate). Catches ess that the presence lift would
 *   sharpen, without a static 8–14 kHz cut that dulls the voice
 */
export function masterPodcastFiltersAf(): string {
  return [
    "highpass=f=80:poles=2",
    "equalizer=f=280:width_type=o:width=1.4:g=-1.8",
    "equalizer=f=3400:width_type=o:width=1.2:g=1.6",
    "deesser=i=0.4:m=0.5:f=0.5:s=o",
  ].join(",");
}

/**
 * Podcast delivery chain: spectral balance, light de-ess, the shared
 * voice curve, then loudnorm. Applied once on the joined PCM, and on
 * each section. No compressor — stacking one on one-pass loudnorm is
 * what pumps. `TTS_VOICE_EQ=0` drops only the curve.
 */
export function masterProfessionalAf(
  env: NodeJS.ProcessEnv = process.env
): string {
  return withVoiceEq(masterPodcastFiltersAf(), masterLoudnormAf(), env);
}

/** First pass of section mastering. Prints the measured loudnorm JSON. */
export function masterProfessionalMeasureAf(
  env: NodeJS.ProcessEnv = process.env
): string {
  return withVoiceEq(
    masterPodcastFiltersAf(),
    `${masterLoudnormAf()}:print_format=json`,
    env
  );
}

export type LoudnormProbe = {
  input_i: number;
  input_tp: number;
  input_lra: number;
  input_thresh: number;
  target_offset: number;
};

export function parseLoudnormProbe(stderr: string): LoudnormProbe | null {
  const start = stderr.lastIndexOf("{");
  const end = stderr.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const json = JSON.parse(stderr.slice(start, end + 1)) as Record<string, unknown>;
    const probe = {
      input_i: Number(json.input_i),
      input_tp: Number(json.input_tp),
      input_lra: Number(json.input_lra),
      input_thresh: Number(json.input_thresh),
      target_offset: Number(json.target_offset),
    };
    if (Object.values(probe).some((n) => !Number.isFinite(n))) return null;
    return probe;
  } catch {
    return null;
  }
}

/** Podcast −16 / −1.5. Arthur −16 / −1.0. */
export function sectionLoudnessTarget(chain: MasterChain = "podcast"): {
  i: number;
  tp: number;
} {
  switch (chain) {
    case "arthur":
      return { i: MASTER_LOUDNORM_I, tp: ARTHUR_MASTER_LOUDNORM_TP };
    case "podcast":
      return { i: MASTER_LOUDNORM_I, tp: MASTER_LOUDNORM_TP };
    default: {
      const exhaustive: never = chain;
      return exhaustive;
    }
  }
}

/**
 * Under 3 seconds the section skips two-pass loudnorm. Unknown duration
 * stays on the two-pass, because a missing length is not evidence the
 * clip is a title.
 */
export function planSectionLoudness(
  durationSeconds: number | null
): "short-gain" | "two-pass" {
  if (
    durationSeconds != null &&
    Number.isFinite(durationSeconds) &&
    durationSeconds > 0 &&
    durationSeconds < SHORT_SECTION_MASTER_SECONDS
  ) {
    return "short-gain";
  }
  return "two-pass";
}

/**
 * Spectral chain and voice curve, resampled to 44.1 kHz, with no loudnorm.
 * The short-clip gain is measured on this signal.
 */
export function masterPreLoudnormAf(
  chain: MasterChain = "podcast",
  env: NodeJS.ProcessEnv = process.env
): string {
  switch (chain) {
    case "arthur":
      return `aresample=${MASTER_OUTPUT_SAMPLE_RATE}`;
    case "podcast": {
      const spectral = masterPodcastFiltersAf();
      const stage = voiceEqStageAf(env);
      if (stage) return `${spectral},${stage}`;
      return `${spectral},aresample=${MASTER_OUTPUT_SAMPLE_RATE}`;
    }
    default: {
      const exhaustive: never = chain;
      return exhaustive;
    }
  }
}

/** One gain toward the book target, clamped so a silent clip cannot explode. */
export function shortSectionGainDb(measuredLufs: number, targetLufs: number): number {
  if (!Number.isFinite(measuredLufs) || !Number.isFinite(targetLufs)) {
    throw new Error("short section loudness is not finite");
  }
  const gain = targetLufs - measuredLufs;
  return Math.max(
    -SHORT_SECTION_GAIN_CLAMP_DB,
    Math.min(SHORT_SECTION_GAIN_CLAMP_DB, gain)
  );
}

/**
 * Apply that gain, then a true-peak limiter. `level=false` keeps the
 * limiter from undoing the gain (its default levels the signal itself).
 * This graph has no `loudnorm` and no `linear=true`.
 * Arthur applies the gain only. The caller reduces the gain when the
 * lift would clip, so this path has no limiter.
 */
export function shortSectionApplyAf(
  gainDb: number,
  truePeakDb: number,
  chain: MasterChain = "podcast"
): string {
  if (chain === "arthur") return `volume=${gainDb.toFixed(3)}dB`;
  const limit = 10 ** (truePeakDb / 20);
  return `volume=${gainDb.toFixed(3)}dB,alimiter=limit=${limit.toFixed(5)}:level=false`;
}

/** Peak of little-endian float32 PCM as a 0..1 linear amplitude. */
export function float32PeakLinear(samples: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const sample = Math.abs(samples[i]!);
    if (sample > peak) peak = sample;
  }
  return peak;
}

/**
 * Reduce gain so a take with no limiter cannot clip. Same rule as the
 * Arthur fast encode.
 */
export function peakSafeGainDb(
  peak: number,
  gainDb: number,
  truePeakDb: number
): number {
  if (!(peak > 0)) return gainDb;
  const ceiling = 10 ** (truePeakDb / 20);
  const maxGain = 20 * Math.log10(ceiling / peak);
  return Math.min(gainDb, maxGain);
}

/** Second pass: the same chain, with the measured gain applied linearly. */
export function masterProfessionalLinearAf(
  probe: LoudnormProbe,
  env: NodeJS.ProcessEnv = process.env
): string {
  const loudnorm = linearLoudnormAf(masterLoudnormAf(), probe);
  return withVoiceEq(masterPodcastFiltersAf(), loudnorm, env);
}

function linearLoudnormAf(loudnorm: string, probe: LoudnormProbe): string {
  return [
    loudnorm,
    `measured_I=${probe.input_i}`,
    `measured_TP=${probe.input_tp}`,
    `measured_LRA=${probe.input_lra}`,
    `measured_thresh=${probe.input_thresh}`,
    `offset=${probe.target_offset}`,
    "linear=true",
  ].join(":");
}

/**
 * Arthur delivery: resample to 44.1 kHz, then gentle two-pass loudnorm.
 * No highpass, mud cut, presence lift, de-esser, or voice curve.
 */
export function masterArthurAf(): string {
  return `aresample=${MASTER_OUTPUT_SAMPLE_RATE},${masterArthurLoudnormAf()}`;
}

export function masterArthurMeasureAf(): string {
  return `${masterArthurAf()}:print_format=json`;
}

export function masterArthurLinearAf(probe: LoudnormProbe): string {
  return `aresample=${MASTER_OUTPUT_SAMPLE_RATE},${linearLoudnormAf(masterArthurLoudnormAf(), probe)}`;
}

/** Delivery graph for a section or a full-book fallback encode. */
export function masterDeliveryAf(
  chain: MasterChain = "podcast",
  env: NodeJS.ProcessEnv = process.env
): string {
  switch (chain) {
    case "arthur":
      return masterArthurAf();
    case "podcast":
      return masterProfessionalAf(env);
    default: {
      const exhaustive: never = chain;
      return exhaustive;
    }
  }
}

export function masterDeliveryMeasureAf(
  chain: MasterChain = "podcast",
  env: NodeJS.ProcessEnv = process.env
): string {
  switch (chain) {
    case "arthur":
      return masterArthurMeasureAf();
    case "podcast":
      return masterProfessionalMeasureAf(env);
    default: {
      const exhaustive: never = chain;
      return exhaustive;
    }
  }
}

export function masterDeliveryLinearAf(
  chain: MasterChain,
  probe: LoudnormProbe,
  env: NodeJS.ProcessEnv = process.env
): string {
  switch (chain) {
    case "arthur":
      return masterArthurLinearAf(probe);
    case "podcast":
      return masterProfessionalLinearAf(probe, env);
    default: {
      const exhaustive: never = chain;
      return exhaustive;
    }
  }
}

export function masterDeliveryLoudnormAf(chain: MasterChain = "podcast"): string {
  switch (chain) {
    case "arthur":
      return masterArthurLoudnormAf();
    case "podcast":
      return masterLoudnormAf();
    default: {
      const exhaustive: never = chain;
      return exhaustive;
    }
  }
}

export function masterEncodeArgs(format: MasterableAudioFormat): string[] {
  const rate = ["-ar", String(MASTER_OUTPUT_SAMPLE_RATE)];
  if (format.extension === "wav") return [...rate, "-c:a", "pcm_s16le"];
  if (format.extension === "ogg") {
    return [...rate, "-c:a", "libvorbis", "-b:a", MASTER_OUTPUT_MP3_BITRATE];
  }
  return [
    ...rate,
    "-ac",
    "1",
    "-c:a",
    "libmp3lame",
    "-b:a",
    MASTER_OUTPUT_MP3_BITRATE,
  ];
}

/**
 * DFN wet mix. Default 0 (ffmpeg-only remaster). Set `TTS_MASTER_DFN=1`
 * to use `MASTER_BLEND_ENHANCED` (0.4), or `TTS_MASTER_DFN_WET` (0–1) to
 * pin the mix. An explicit wet of 0 skips DFN even when `TTS_MASTER_DFN=1`.
 */
export function masterDenoiseWet(
  env: NodeJS.ProcessEnv = process.env
): number {
  const raw = env.TTS_MASTER_DFN_WET;
  if (raw !== undefined && raw !== "") {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0 && n <= 1) return n;
  }
  if (env.TTS_MASTER_DFN === "1") return MASTER_BLEND_ENHANCED;
  return 0;
}

function isWavBuffer(buffer: Buffer): boolean {
  return (
    buffer.length >= 12 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WAVE"
  );
}

export function estimateAudioDurationSeconds(
  buffer: Buffer,
  format: Pick<MasterableAudioFormat, "extension">
): number | null {
  if (buffer.length === 0) return 0;
  if (format.extension === "wav" || isWavBuffer(buffer)) {
    return wavDurationSeconds(buffer);
  }
  return buffer.length / ESTIMATED_COMPRESSED_BYTES_PER_SEC;
}

/**
 * Apply the full-book master, or return the dry concat.
 * Enhance errors never throw — a finished book always ships.
 */
export async function applyFullBookMastering(
  buffer: Buffer,
  format: MasterableAudioFormat,
  opts?: {
    alreadyMastered?: boolean;
    enhance?: MasterEnhanceFn;
    logPrefix?: string;
    chain?: MasterChain;
  }
): Promise<MasterResult> {
  const logPrefix = opts?.logPrefix ?? "[master]";

  if (opts?.alreadyMastered) {
    return { buffer, mastered: false, reason: "already-mastered" };
  }

  const duration = estimateAudioDurationSeconds(buffer, format);
  if (duration !== null && duration < MASTER_MIN_DURATION_SECONDS) {
    return { buffer, mastered: false, reason: "too-short" };
  }

  if (!opts?.enhance && !shouldAttemptMastering()) {
    return { buffer, mastered: false, reason: "skipped-host" };
  }

  try {
    const enhance =
      opts?.enhance ??
      (async (input: Buffer, inputFormat: MasterableAudioFormat) => {
        const mod = await import(
          /* webpackIgnore: true */
          "./mastering-worker"
        );
        return mod.enhanceConcatenatedAudiobook(input, inputFormat, opts?.chain);
      });
    const out = await enhance(buffer, format);
    if (!out?.length) {
      throw new Error("mastering produced empty audio");
    }
    return { buffer: out, mastered: true, reason: "ok" };
  } catch (err) {
    console.error(
      `${logPrefix} mastering failed, shipping dry concat:`,
      err
    );
    return { buffer, mastered: false, reason: "failed-open" };
  }
}
