/**
 * Fast encode inside the Kokoro container.
 *
 * A Kokoro take used to go provider → `raw/` → an `echomancer-cpu` task for
 * the podcast chain → `sections/NNNN.mp3`. That second app is one more cold
 * start, idle tail and object round trip per book. With
 * `KOKORO_CONTAINER_MASTER=1` the Kokoro request carries the recipe below and
 * the container returns a delivery MP3 next to the raw WAV
 * (`scripts/sowell/master.py`). The MP3 is a loudness-matched encode of the
 * raw take, not a loudnorm pass. The section is then published without a CPU
 * task. The section join is unchanged.
 *
 * If the container does not encode (an old deploy, a failed pass, a split
 * section), the WAV is encoded on this worker the same way.
 */
import {
  MASTER_LOUDNORM_TP,
  MASTER_OUTPUT_MP3_BITRATE,
  MASTER_OUTPUT_SAMPLE_RATE,
  masterDenoiseWet,
} from "@/lib/tts/mastering";

export const KOKORO_BUNDLE_CONTENT_TYPE = "application/x-echomancer-kokoro-bundle";
/** Container header value for a loudness-matched MP3, not a loudnorm pass. */
export const KOKORO_FAST_ENCODE_PLAN = "fast-encode";
/** Arthur light-curve proof. An older loudness-only, fast-encode, or earlier light-curve MP3 is not stored. */
export const KOKORO_ARTHUR_LIGHT_PLAN = "arthur-light-v3";
/** Recipe indicator. Drew, Heart, and Walter recipes omit this field. */
export const KOKORO_ARTHUR_MASTER_CHAIN = "arthur";
/** Bumped so a loudnormed Kokoro take is not replayed as a fast encode. */
export const KOKORO_FAST_MP3_CACHE_SUFFIX = "-fastMp3";

export type KokoroMasterRecipe = {
  encode: "fast";
  targetTp: number;
  sampleRate: number;
  bitrate: string;
  /** Present only for Arthur. Containers apply the light curve when this is set. */
  chain?: typeof KOKORO_ARTHUR_MASTER_CHAIN;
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
 * Loudness-matched MP3 encode. Every Kokoro voice uses the −1.5 dBTP ceiling.
 * Arthur also carries `chain: "arthur"` so the container applies the light
 * curve. Drew, Heart, and Walter recipes stay the four-field fast encode.
 * No loudnorm graphs are sent.
 */
export function kokoroMasterRecipe(
  env: NodeJS.ProcessEnv = process.env,
  chain: string = "podcast"
): KokoroMasterRecipe {
  void env;
  const recipe: KokoroMasterRecipe = {
    encode: "fast",
    targetTp: MASTER_LOUDNORM_TP,
    sampleRate: MASTER_OUTPUT_SAMPLE_RATE,
    bitrate: MASTER_OUTPUT_MP3_BITRATE,
  };
  if (chain === KOKORO_ARTHUR_MASTER_CHAIN) recipe.chain = KOKORO_ARTHUR_MASTER_CHAIN;
  return recipe;
}

/** Plan a container must return before its MP3 is stored for this voice. */
export function kokoroMasterPlanForProvider(providerId: string): string {
  return providerId === "arthur" ? KOKORO_ARTHUR_LIGHT_PLAN : KOKORO_FAST_ENCODE_PLAN;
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
 * A plain `audio/wav` body, or the bundle: delivery MP3 then raw WAV, with
 * their lengths in `x-kokoro-mp3-bytes` / `x-kokoro-wav-bytes`. A bundle that
 * does not add up is an error, not a guess. An older container that still
 * ran loudnorm is ignored: the WAV is kept and this worker encodes it, so
 * section 0 and later sections stay on the same loudness.
 * Arthur accepts only {@link KOKORO_ARTHUR_LIGHT_PLAN}. A stale container
 * that still returns `fast-encode`, `arthur-light-v1`, `arthur-light-v2`,
 * or `arthur-loudness-v1` keeps the WAV, and this worker encodes it.
 */
export function parseKokoroBody(
  body: Buffer,
  headers: Headers,
  expectedPlan: string = KOKORO_FAST_ENCODE_PLAN
): KokoroTake {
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
  const plan = (headers.get("x-kokoro-master") || "").trim();
  const acceptMp3 = mp3 > 0 && plan === expectedPlan;
  return {
    wav: body.subarray(mp3),
    ...(acceptMp3 ? { mastered: body.subarray(0, mp3) } : {}),
  };
}
