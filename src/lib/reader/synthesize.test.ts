import { execFileSync } from "node:child_process";
import { isEmptyOrSilentAudio } from "@/lib/tts/audio-guard";
import { mp3DurationSeconds } from "@/lib/tts/mp3-duration";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as storage from "@/lib/storage";
import { OMNIVOICE_REFERENCE_VERSION } from "@/lib/tts/omnivoice-reference";
import { remoteFetch } from "@/lib/remote/http";
import { execute, queryOne } from "@/lib/turso";
import { insertClonedVoice } from "@/lib/turso/cloned-voices";
import { upsertPronunciationEntry } from "@/lib/tts/pronunciation-dict";
import { encodeKokoroWavFast } from "@/lib/tts/kokoro-fast-encode";
import { resetDatabase, SIGNED_IN_A, SIGNED_IN_B } from "@/test/harness";
import { readerPieceSpans } from "./pieces";
import { synthesizeReaderPrefix, synthesizeReaderSentence } from "./synthesize";

const mocks = vi.hoisted(() => ({ stock: vi.fn() }));
vi.mock("@/lib/tts/providers", () => ({
  resolveStockAdapter: ({ provider }: { provider: string }) => ({ id: provider, synthesize: mocks.stock }),
}));
vi.mock("@/lib/tts/kokoro-fast-encode", () => ({ encodeKokoroWavFast: vi.fn() }));
function encodeFixture(source: string) {
  return execFileSync(process.env.FFMPEG_PATH || process.env.TTS_FFMPEG_PATH || "ffmpeg", [
    "-loglevel", "error", "-f", "lavfi", "-i", source, "-t", "0.25", "-ac", "1",
    "-c:a", "libmp3lame", "-b:a", "128k", "-write_xing", "0", "-id3v2_version", "0", "-f", "mp3", "pipe:1",
  ]);
}
const audio = encodeFixture("sine=frequency=440:sample_rate=44100");
const seconds = mp3DurationSeconds(audio)!;
const take = { audio, mastered: audio, contentType: "audio/mpeg" };
const userId = SIGNED_IN_A;
const read = (catalogVoiceId: string, text = "Hello", signal = new AbortController().signal) =>
  synthesizeReaderSentence({ userId, catalogVoiceId, text, signal });

beforeEach(async () => {
  await resetDatabase();
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unexpected fetch")));
  for (const voice of ["DREW", "ARTHUR", "HEART", "SOWELL"]) {
    vi.stubEnv(`${voice}_ENABLED`, "1");
    vi.stubEnv(`${voice}_URL`, "https://voice.example.com");
    vi.stubEnv(`${voice}_TOKEN`, "test");
  }
  vi.stubEnv("KOKORO_GPU_URL", "");
  vi.stubEnv("KOKORO_LOCAL_OPENER_URL", "");
  mocks.stock.mockResolvedValue(take);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("reader sentences", () => {
  it.each(["drew", "heart", "arthur", "sowell"])("delivers the exact %s master for one word", async (id) => {
    const result = await read(id);
    expect(result.audio).toBe(audio);
    expect(result.durationSeconds).toBeCloseTo(seconds);
    expect(mocks.stock).toHaveBeenCalledWith(expect.objectContaining({ catalogVoiceId: id, text: "Hello" }));
    expect(encodeKokoroWavFast).not.toHaveBeenCalled();
  });

  it.each([
    "I work at Stanford University in California.",
    "Stanford University, Stanford, California, USA.",
    "Write to team42@stanford.edu or visit https://stanford.edu/42?view=2 today.",
    "Mail to Main Street, Palo Alto, California.",
  ])("keeps selected words: %s", async (text) => {
    await read("drew", text);
    expect(mocks.stock.mock.calls[0]![0].text).toBe(text);
  });

  it("rejects an encoded silent MP3 even though the byte guard accepts it", async () => {
    const silent = encodeFixture("anullsrc=r=44100:cl=mono");
    expect(isEmptyOrSilentAudio(silent)).toBe(false);
    expect(mp3DurationSeconds(silent)).toBeGreaterThan(0);
    mocks.stock.mockResolvedValueOnce({ ...take, mastered: silent });
    await expect(read("heart")).rejects.toThrow(/Silent reader audio/);
  });

  it("normalizes before account-only pronunciation and uses Arthur's local curve on WAV", async () => {
    await upsertPronunciationEntry({ userId, phrase: "Sonalit", spoken: "Son ah lit" });
    await upsertPronunciationEntry({ userId: SIGNED_IN_B, phrase: "Sonalit", spoken: "wrong" });
    mocks.stock.mockResolvedValueOnce({ audio, contentType: "audio/wav" });
    vi.mocked(encodeKokoroWavFast).mockResolvedValueOnce(audio);
    await read("arthur", "Sonalit reads 42 pages.");
    expect(mocks.stock.mock.calls[0]![0].text).toBe("Son ah lit reads forty-two pages.");
    expect(encodeKokoroWavFast).toHaveBeenCalledWith(audio, "arthur");
  });

  it("returns a playable prefix before the remaining dictionary expansion is requested", async () => {
    const phrase = "AI lab";
    const spoken = "artificial intelligence research laboratory ".repeat(2).trim();
    await upsertPronunciationEntry({ userId, phrase, spoken });
    const text = "🌍  " + `${phrase} `.repeat(80).trim() + ".";
    expect(readerPieceSpans(text)).toEqual([{ start: 0, end: text.length }]);
    const expected = text.replaceAll(phrase, spoken);
    expect(expected.length).toBeGreaterThan(6000);
    let offset = 0;
    const rendered: string[] = [];
    while (offset < text.length) {
      const rest = text.slice(offset);
      const result = await synthesizeReaderPrefix({
        userId, catalogVoiceId: "drew", text: rest, signal: new AbortController().signal,
      });
      expect(mocks.stock).toHaveBeenCalledTimes(rendered.length + 1);
      expect(result.audio).toBe(audio);
      expect(result.durationSeconds).toBeCloseTo(seconds);
      expect(result.sourceEnd).toBeGreaterThan(0);
      expect(result.sourceEnd).toBeLessThanOrEqual(rest.length);
      const sent = mocks.stock.mock.calls.at(-1)![0].text;
      expect(sent).toBe(rest.slice(0, result.sourceEnd).trim().replaceAll(phrase, spoken));
      expect(sent.length).toBeLessThanOrEqual(2000);
      rendered.push(sent);
      offset += result.sourceEnd;
    }
    expect(offset).toBe(text.length);
    expect(rendered.length).toBeGreaterThan(3);
    expect(rendered.join(" ")).toBe(expected);
    expect(await queryOne("SELECT action FROM usage_logs LIMIT 1")).toBeFalsy();
  }, 60_000);

  it.each([",", "|", "+", "\u3001"])("delivers one prefix for expanded terms separated by %s", async (separator) => {
    const spoken = "explanation ".repeat(9).trim();
    await upsertPronunciationEntry({ userId, phrase: "X", spoken });
    const text = `X${separator}`.repeat(60) + "X";
    const result = await synthesizeReaderPrefix({
      userId, catalogVoiceId: "drew", text, signal: new AbortController().signal,
    });
    expect(result.sourceEnd).toBeLessThan(text.length);
    expect(text[result.sourceEnd - 1]).toBe(separator);
    expect(mocks.stock).toHaveBeenCalledTimes(1);
    expect(mocks.stock.mock.calls[0]![0].text).toBe(text.slice(0, result.sourceEnd).replaceAll("X", spoken));
  });

  it("splits an overlong sentence without losing words or adding jobs", async () => {
    const text = "word ".repeat(900).trim();
    const result = await read("drew", text);
    const parts = mocks.stock.mock.calls.map(([input]) => input.text);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join(" ")).toBe(text);
    expect(parts.every((part) => part.length <= 2000)).toBe(true);
    expect(result.audio.length).toBe(parts.length * audio.length);
    expect(result.durationSeconds).toBeCloseTo(parts.length * seconds);
    expect(await queryOne("SELECT id FROM jobs LIMIT 1")).toBeFalsy();
  });

  it("rejects retired, arbitrary and unavailable pins instead of applying a default", async () => {
    for (const id of ["ava", "standard", "or:unknown", "clone:"]) {
      await expect(read(id)).rejects.toMatchObject({ code: "VOICE_UNAVAILABLE" });
    }
    expect(mocks.stock).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("revalidates clone ownership, deletion and configuration on every call", async () => {
    const clone = await insertClonedVoice({ userId, fishVoiceId: "omni:mine", title: "Mine",
      state: "trained", model: "omnivoice", sampleStoragePath: "clones/mine/source.wav" });
    const catalogVoiceId = `clone:${clone.id}`;
    vi.stubEnv("OMNIVOICE_TTS_URL", "");
    await expect(read(catalogVoiceId)).rejects.toMatchObject({ code: "VOICE_UNAVAILABLE" });
    vi.stubEnv("OMNIVOICE_TTS_URL", "https://omni.example.com");
    vi.stubEnv("OMNIVOICE_TOKEN", "test");
    const upload = vi.spyOn(storage, "uploadFile");
    vi.spyOn(storage, "downloadFile").mockResolvedValue(audio);
    await execute(`UPDATE cloned_voices SET reference_transcript = 'sample',
      omnivoice_ref_path = ?, omnivoice_ref_sample_path = sample_storage_path,
      omnivoice_ref_source_transcript = 'sample', omnivoice_ref_transcript = 'sample',
      omnivoice_pace = 0.9 WHERE id = ?`, [`clones/mine/omnivoice-ref-v${OMNIVOICE_REFERENCE_VERSION}.mp3`, clone.id]);
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({
      items: [{ key: "0", audio_b64: audio.toString("base64"), duration_s: 99 }],
      pauses_capped: true, premastered: true, edge_trim: "edge55",
    }));
    const result = await read(catalogVoiceId);
    expect(result.durationSeconds).toBeCloseTo(seconds);
    const [url, init] = vi.mocked(fetch).mock.calls[0]!;
    expect(String(url)).toContain("omni.example.com");
    expect(JSON.parse(String(init?.body))).toMatchObject({
      reference_transcript: "sample", speed: 0.9, items: [{ key: "0", text: "Hello" }],
    });
    expect(await queryOne("SELECT action FROM usage_logs LIMIT 1")).toBeFalsy();
    await expect(synthesizeReaderSentence({ userId: SIGNED_IN_B, catalogVoiceId, text: "test",
      signal: new AbortController().signal })).rejects.toMatchObject({ statusCode: 404 });
    await execute("UPDATE cloned_voices SET deleted_at = 1 WHERE id = ?", [clone.id]);
    await expect(read(catalogVoiceId)).rejects.toMatchObject({ statusCode: 404 });
    expect(upload).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(mocks.stock).not.toHaveBeenCalled();
  });

  it("uses the same CPU voice on GPU failure only if it supports the prosody", async () => {
    vi.stubEnv("KOKORO_GPU_URL", "https://gpu.example.com");
    vi.stubEnv("KOKORO_GPU", "1");
    vi.stubEnv("KOKORO_RUNTIME", "onnx");
    vi.stubEnv("ARTHUR_PROSODY_RULES", "0");
    await read("arthur");
    const body = JSON.parse(String(vi.mocked(fetch).mock.calls[0]![1]?.body));
    expect(body.prosody).toBeUndefined();
    expect(mocks.stock.mock.calls[0]![0].catalogVoiceId).toBe("arthur");
    vi.stubEnv("ARTHUR_PROSODY_RULES", "1");
    await expect(read("arthur")).rejects.toThrow();
    expect(mocks.stock).toHaveBeenCalledTimes(1);
  });

  it("cancels the GPU fetch and does not start CPU or later pieces", async () => {
    vi.stubEnv("KOKORO_GPU_URL", "https://gpu.example.com");
    vi.stubEnv("KOKORO_GPU", "1");
    const controller = new AbortController();
    vi.mocked(fetch).mockImplementationOnce(async (_, init) => {
      controller.abort();
      init!.signal!.throwIfAborted();
      throw new Error("not cancelled");
    });
    await expect(read("drew", "hello ".repeat(500), controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(vi.mocked(fetch).mock.calls[0]![1]?.signal?.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(mocks.stock).not.toHaveBeenCalled();
  });

  it("never joins concurrent CPU requests for identical text", async () => {
    vi.mocked(fetch).mockImplementation(async () => new Response("audio"));
    const post = () => remoteFetch({ provider: "kokoro", section: "0:same", url: "https://voice.example.com",
      init: { method: "POST", signal: new AbortController().signal } });
    const [a, b] = await Promise.all([post(), post()]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(a).not.toBe(b);
  });

  it("refuses silent takes even with a valid-looking master", async () => {
    mocks.stock.mockResolvedValueOnce({ ...take, audio: Buffer.alloc(4096) });
    await expect(read("heart")).rejects.toThrow(/Silent/);
  });
});
