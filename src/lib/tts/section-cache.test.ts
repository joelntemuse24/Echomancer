import { describe, expect, it, vi } from "vitest";
import { fakeMp3 } from "@/test/harness";
import {
  clearSectionCachePremastered,
  readSectionCache,
  rewriteSectionCacheTake,
  sectionCacheIsPremastered,
  sectionCacheKey,
  writeSectionCache,
  writeSectionCachePremastered,
} from "@/lib/tts/section-cache";
import * as storage from "@/lib/storage";

describe("sectionCacheKey", () => {
  it("changes when text, voice, model, latency, speed, or chunk length changes", () => {
    const base = {
      text: "Hello",
      voiceId: "voice-1",
      model: "s2.1-pro-free",
      latency: "balanced",
    };
    const a = sectionCacheKey(base);
    expect(a).toHaveLength(64);
    expect(sectionCacheKey({ ...base, text: "Hello." })).not.toBe(a);
    expect(sectionCacheKey({ ...base, voiceId: "voice-2" })).not.toBe(a);
    expect(sectionCacheKey({ ...base, latency: "normal" })).not.toBe(a);
    expect(sectionCacheKey({ ...base, speed: 0.9 })).not.toBe(a);
    expect(sectionCacheKey({ ...base, chunkLength: 300 })).not.toBe(a);
    expect(sectionCacheKey({ ...base, variant: "fish-cues-v1" })).not.toBe(a);
  });
});

describe("section cache storage", () => {
  it("round-trips bytes for a retry of the same section", async () => {
    const key = sectionCacheKey({
      text: "Chapter one.",
      voiceId: "narrator",
      model: "s2.1-pro-free",
      latency: "balanced",
    });
    const audio = fakeMp3(1024, 9);
    expect(await writeSectionCache(key, "mp3", audio, "audio/mpeg")).toBe(true);
    const hit = await readSectionCache(key, "mp3");
    expect(hit?.equals(audio)).toBe(true);
    expect(await sectionCacheIsPremastered(key)).toBe(false);
    await writeSectionCachePremastered(key);
    expect(await sectionCacheIsPremastered(key)).toBe(true);
  });

  it("does not mark a take premastered when the audio upload fails", async () => {
    const key = sectionCacheKey({
      text: "Chapter two.",
      voiceId: "narrator",
      model: "s2.1-pro-free",
      latency: "balanced",
    });
    const audio = fakeMp3(1024, 9);
    const upload = vi.spyOn(storage, "uploadFile").mockRejectedValueOnce(new Error("upload failed"));
    expect(
      await rewriteSectionCacheTake({
        key,
        extension: "mp3",
        audio,
        contentType: "audio/mpeg",
        premastered: true,
      })
    ).toBe(false);
    expect(await sectionCacheIsPremastered(key)).toBe(false);
    upload.mockRestore();
  });

  it("rewrites a premastered take and keeps the sidecar", async () => {
    const key = sectionCacheKey({
      text: "Chapter three.",
      voiceId: "narrator",
      model: "s2.1-pro-free",
      latency: "balanced",
    });
    const first = fakeMp3(1024, 9);
    const next = fakeMp3(1024, 11);
    expect(
      await rewriteSectionCacheTake({
        key,
        extension: "mp3",
        audio: first,
        contentType: "audio/mpeg",
        premastered: true,
      })
    ).toBe(true);
    expect(await sectionCacheIsPremastered(key)).toBe(true);
    expect(
      await rewriteSectionCacheTake({
        key,
        extension: "mp3",
        audio: next,
        contentType: "audio/mpeg",
        premastered: true,
      })
    ).toBe(true);
    expect((await readSectionCache(key, "mp3"))?.equals(next)).toBe(true);
    expect(await sectionCacheIsPremastered(key)).toBe(true);
    expect(
      await rewriteSectionCacheTake({
        key,
        extension: "mp3",
        audio: first,
        contentType: "audio/mpeg",
        premastered: false,
      })
    ).toBe(true);
    expect(await sectionCacheIsPremastered(key)).toBe(false);
    await clearSectionCachePremastered(key);
  });
});
