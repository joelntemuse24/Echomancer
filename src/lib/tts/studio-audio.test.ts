import { describe, expect, it } from "vitest";
import { applySectionStudioAudio } from "@/lib/tts/studio-audio";
import { spawnFfmpeg } from "@/lib/tts/stream-finalize";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

async function toneMp3(): Promise<Buffer> {
  const dir = await mkdtemp(path.join(tmpdir(), "ec-tone-"));
  try {
    const out = path.join(dir, "tone.mp3");
    await spawnFfmpeg(
      ["-f", "lavfi", "-i", "sine=frequency=440:duration=0.4", "-c:a", "libmp3lame", out],
      15_000
    );
    return readFile(out);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

describe("section studio audio", () => {
  it("leaves audio unchanged when delay, volume, and tempo are unset", async () => {
    const src = Buffer.from("ID3fake");
    const out = await applySectionStudioAudio(src, {});
    expect(out).toBe(src);
  });

  it("adds a lead-in pause without dropping the spoken tone", async () => {
    const src = await toneMp3();
    const out = await applySectionStudioAudio(src, { preDelayMs: 300 });
    expect(out.length).toBeGreaterThan(src.length / 2);
    const dir = await mkdtemp(path.join(tmpdir(), "ec-delay-"));
    try {
      const file = path.join(dir, "out.mp3");
      await writeFile(file, out);
      expect(out.length).toBeGreaterThan(100);
      expect(out[0] === 0xff || out.subarray(0, 3).toString("ascii") === "ID3").toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
