import { describe, expect, it } from "vitest";
import {
  KOKORO_ARTHUR_LIGHT_PLAN,
  KOKORO_BUNDLE_CONTENT_TYPE,
  kokoroContainerMasterEnabled,
  kokoroMasterPlanForProvider,
  kokoroMasterRecipe,
  parseKokoroBody,
} from "@/lib/tts/kokoro-master";
import { KOKORO_FAST_ENCODE_PLAN } from "@/lib/tts/kokoro-master";

function wav(bytes = 80): Buffer {
  const pcm = Buffer.alloc(bytes, 1);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(24000, 24);
  header.writeUInt32LE(48000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

describe("kokoro container mastering", () => {
  it("is off unless the worker asks for it", () => {
    expect(kokoroContainerMasterEnabled({} as NodeJS.ProcessEnv)).toBe(false);
    expect(
      kokoroContainerMasterEnabled({
        KOKORO_CONTAINER_MASTER: "1",
        TTS_SECTION_MASTER: "0",
      } as NodeJS.ProcessEnv)
    ).toBe(false);
  });

  it("turns on with KOKORO_CONTAINER_MASTER=1 and no WORKER or local master flags", () => {
    expect(
      kokoroContainerMasterEnabled({
        KOKORO_CONTAINER_MASTER: "1",
      } as NodeJS.ProcessEnv)
    ).toBe(true);
    expect(
      kokoroContainerMasterEnabled({
        KOKORO_CONTAINER_MASTER: "1",
        TTS_MASTER_SKIP: "1",
      } as NodeJS.ProcessEnv)
    ).toBe(false);
    expect(
      kokoroContainerMasterEnabled({
        KOKORO_CONTAINER_MASTER: "1",
        TTS_MASTER_DFN: "1",
      } as NodeJS.ProcessEnv)
    ).toBe(false);
  });

  it("asks the container for a fast loudness-matched encode, not a loudnorm graph", () => {
    const recipe = kokoroMasterRecipe();
    expect(recipe.encode).toBe("fast");
    expect(recipe.sampleRate).toBe(44100);
    expect(recipe.bitrate).toBe("128k");
    expect(recipe.targetTp).toBe(-1.5);
    expect(recipe).not.toHaveProperty("loudnorm");
    expect(recipe).not.toHaveProperty("measureAf");
    expect(recipe).not.toHaveProperty("chain");
  });

  it("sends Arthur the light-curve chain and leaves Drew on the fast encode", () => {
    const arthur = kokoroMasterRecipe(process.env, "arthur");
    expect(arthur.encode).toBe("fast");
    expect(arthur.targetTp).toBe(-1.5);
    expect(arthur.chain).toBe("arthur");
    expect(KOKORO_ARTHUR_LIGHT_PLAN).toBe("arthur-light-v3");
    expect(kokoroMasterPlanForProvider("arthur")).toBe(KOKORO_ARTHUR_LIGHT_PLAN);
    const drew = kokoroMasterRecipe();
    expect(drew.targetTp).toBe(-1.5);
    expect(drew).not.toHaveProperty("chain");
    expect(kokoroMasterPlanForProvider("drew")).toBe(KOKORO_FAST_ENCODE_PLAN);
    expect(kokoroMasterPlanForProvider("heart")).toBe(KOKORO_FAST_ENCODE_PLAN);
    expect(kokoroMasterPlanForProvider("sowell")).toBe(KOKORO_FAST_ENCODE_PLAN);
  });

  it("returns a plain wav body unchanged", () => {
    const body = wav();
    const headers = new Headers({ "content-type": "audio/wav" });
    expect(parseKokoroBody(body, headers)).toEqual({ wav: body });
  });

  it("splits a fast-encode bundle by the length headers", () => {
    const mp3 = Buffer.from("mp3-bytes");
    const audio = wav();
    const body = Buffer.concat([mp3, audio]);
    const headers = new Headers({
      "content-type": KOKORO_BUNDLE_CONTENT_TYPE,
      "x-kokoro-mp3-bytes": String(mp3.length),
      "x-kokoro-wav-bytes": String(audio.length),
      "x-kokoro-master": KOKORO_FAST_ENCODE_PLAN,
    });
    const take = parseKokoroBody(body, headers);
    expect(take.mastered?.equals(mp3)).toBe(true);
    expect(take.wav.equals(audio)).toBe(true);
  });

  it("keeps the WAV when an older Arthur container still returns fast-encode", () => {
    const mp3 = Buffer.from("mp3-bytes");
    const audio = wav();
    const body = Buffer.concat([mp3, audio]);
    const headers = new Headers({
      "content-type": KOKORO_BUNDLE_CONTENT_TYPE,
      "x-kokoro-mp3-bytes": String(mp3.length),
      "x-kokoro-wav-bytes": String(audio.length),
      "x-kokoro-master": KOKORO_FAST_ENCODE_PLAN,
    });
    const stale = parseKokoroBody(body, headers, KOKORO_ARTHUR_LIGHT_PLAN);
    expect(stale.mastered).toBeUndefined();
    expect(stale.wav.equals(audio)).toBe(true);
    headers.set("x-kokoro-master", "arthur-light-v2");
    expect(parseKokoroBody(body, headers, KOKORO_ARTHUR_LIGHT_PLAN).mastered).toBeUndefined();
    headers.set("x-kokoro-master", KOKORO_ARTHUR_LIGHT_PLAN);
    const fresh = parseKokoroBody(body, headers, KOKORO_ARTHUR_LIGHT_PLAN);
    expect(fresh.mastered?.equals(mp3)).toBe(true);
    const drew = parseKokoroBody(body, headers);
    expect(drew.mastered).toBeUndefined();
  });

  it("keeps the WAV and drops a loudnormed MP3 from an older container", () => {
    const mp3 = Buffer.from("mp3-bytes");
    const audio = wav();
    const body = Buffer.concat([mp3, audio]);
    const headers = new Headers({
      "content-type": KOKORO_BUNDLE_CONTENT_TYPE,
      "x-kokoro-mp3-bytes": String(mp3.length),
      "x-kokoro-wav-bytes": String(audio.length),
      "x-kokoro-master": "two-pass",
    });
    const take = parseKokoroBody(body, headers);
    expect(take.mastered).toBeUndefined();
    expect(take.wav.equals(audio)).toBe(true);
  });

  it("refuses a bundle whose lengths do not add up", () => {
    const headers = new Headers({
      "content-type": `${KOKORO_BUNDLE_CONTENT_TYPE}; charset=binary`,
      "x-kokoro-mp3-bytes": "4",
      "x-kokoro-wav-bytes": "4",
    });
    expect(() => parseKokoroBody(Buffer.alloc(20), headers)).toThrow(/lengths do not match/);
  });
});
