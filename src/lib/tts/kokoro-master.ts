/**
 * Mastering inside the Kokoro container.
 *
 * A Kokoro take used to go provider → `raw/` → an `echomancer-cpu` task for
 * the podcast chain → `sections/NNNN.mp3`. That second app is one more cold
 * start, idle tail and object round trip per book. With
 * `KOKORO_CONTAINER_MASTER=1` the Kokoro request carries the recipe below and
 * the container returns the mastered MP3 next to the raw WAV
 * (`scripts/sowell/master.py`). The section is then published without a CPU
 * task. The section join is unchanged.
 *
 * The filter graphs are built here, by the same functions
 * `masterSectionBuffer` uses, so the two paths cannot drift: the container
 * only runs ffmpeg with these strings. If the container does not master (an
 * old deploy, a failed pass, a split section), the WAV goes through the CPU
 * task exactly as before.
 */
import {
  MASTER_OUTPUT_MP3_BITRATE,
  MASTER_OUTPUT_SAMPLE_RATE,
  SHORT_SECTION_GAIN_CLAMP_DB,
  SHORT_SECTION_MASTER_SECONDS,
  masterDenoiseWet,
  masterDeliveryAf,
  masterDeliveryLoudnormAf,
  masterDeliveryMeasureAf,
  masterPreLoudnormAf,
  parseMasterChain,
  sectionLoudnessTarget,
  type MasterChain,
} from "@/lib/tts/mastering";

export const KOKORO_BUNDLE_CONTENT_TYPE = "application/x-echomancer-kokoro-bundle";

export type KokoroMasterRecipe = {
  measureAf: string;
  loudnorm: string;
  fallbackAf: string;
  preAf: string;
  targetI: number;
  targetTp: number;
  gainClampDb: number;
  shortSeconds: number;
  sampleRate: number;
  bitrate: string;
};

/**
 * On when the worker asks for container mastering.
 *
 * The Kokoro container runs ffmpeg itself, so this does not require
 * `WORKER=1`, `TTS_SECTION_MASTER=1`, or a local ffmpeg binary. Explicit
 * mastering-off flags still win: `TTS_SECTION_MASTER=0`, `TTS_MASTER_SKIP=1`,
 * or a DeepFilter wet mix.
 */
export function kokoroContainerMasterEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.KOKORO_CONTAINER_MASTER !== "1") return false;
  if (env.TTS_SECTION_MASTER === "0") return false;
  if (env.TTS_MASTER_SKIP === "1") return false;
  if (masterDenoiseWet(env) > 0) return false;
  return true;
}

/**
 * The same chain `masterSectionBuffer` runs. Arthur gets gentle loudnorm
 * only; every other Kokoro voice keeps the podcast graph.
 */
export function kokoroMasterRecipe(
  env: NodeJS.ProcessEnv = process.env,
  chain: MasterChain | string = "podcast"
): KokoroMasterRecipe {
  const masterChain = parseMasterChain(chain);
  const target = sectionLoudnessTarget(masterChain);
  return {
    measureAf: masterDeliveryMeasureAf(masterChain, env),
    loudnorm: masterDeliveryLoudnormAf(masterChain),
    fallbackAf: masterDeliveryAf(masterChain, env),
    preAf: masterPreLoudnormAf(masterChain, env),
    targetI: target.i,
    targetTp: target.tp,
    gainClampDb: SHORT_SECTION_GAIN_CLAMP_DB,
    shortSeconds: SHORT_SECTION_MASTER_SECONDS,
    sampleRate: MASTER_OUTPUT_SAMPLE_RATE,
    bitrate: MASTER_OUTPUT_MP3_BITRATE,
  };
}

/** Recipe for a Kokoro provider id (`arthur` vs Drew / Heart / Walter). */
export function kokoroMasterRecipeForProvider(
  providerId: string,
  env: NodeJS.ProcessEnv = process.env
): KokoroMasterRecipe {
  return kokoroMasterRecipe(env, providerId === "arthur" ? "arthur" : "podcast");
}

export type KokoroTake = { wav: Buffer; mastered?: Buffer };

/**
 * A plain `audio/wav` body, or the bundle: mastered MP3 then raw WAV, with
 * their lengths in `x-kokoro-mp3-bytes` / `x-kokoro-wav-bytes`. A bundle that
 * does not add up is an error, not a guess.
 */
export function parseKokoroBody(body: Buffer, headers: Headers): KokoroTake {
  const type = (headers.get("content-type") || "").split(";")[0]!.trim();
  if (type !== KOKORO_BUNDLE_CONTENT_TYPE) return { wav: body };
  const mp3 = Number(headers.get("x-kokoro-mp3-bytes"));
  const wav = Number(headers.get("x-kokoro-wav-bytes"));
  if (
    !Number.isInteger(mp3) ||
    !Number.isInteger(wav) ||
    mp3 < 0 ||
    wav < 44 ||
    mp3 + wav !== body.length
  ) {
    throw new Error("Kokoro bundle lengths do not match its body");
  }
  return {
    wav: body.subarray(mp3),
    ...(mp3 > 0 ? { mastered: body.subarray(0, mp3) } : {}),
  };
}
