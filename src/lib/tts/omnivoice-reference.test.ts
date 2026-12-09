import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getFileMetadata, uploadFile } from "@/lib/storage";
import { execute, queryOne } from "@/lib/turso";
import { resetDatabase } from "@/test/harness";
import { probeOmniVoiceAudioDuration } from "@/lib/tts/omnivoice-silence";
import {
  ensureOmniVoiceReference,
  prepareOwnedOmniVoiceReference,
  setOmniVoiceWordTranscriberForTests,
  type OmniVoicePrepared,
} from "@/lib/tts/omnivoice-reference";
import { measuredWpm, wholeSampleWpm, type TimedWord } from "@/lib/tts/omnivoice-align";

const VOICE = "fish-ref";

function toneWav(seconds: number, rate = 8000): Buffer {
  const count = Math.round(seconds * rate);
  const data = Buffer.alloc(count * 2);
  for (let i = 0; i < count; i++) {
    const value = Math.sin((2 * Math.PI * 220 * i) / rate) * 0.4;
    data.writeInt16LE(Math.round(value * 32767), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

function timedWords(): TimedWord[] {
  const spoken = Array.from({ length: 20 }, (_, i) => ({
    word: `spoken${i + 1}`,
    start: 0.2 + i * 0.42,
    end: 0.5 + i * 0.42,
  }));
  const later = Array.from({ length: 8 }, (_, i) => ({
    word: `later${i + 1}`,
    start: 11 + i * 0.15,
    end: 11.1 + i * 0.15,
  }));
  return [...spoken, ...later];
}

async function seed(id: string, filename: string, audio: Buffer, transcript: string | null) {
  const samplePath = `clones/${id}/${filename}`;
  await uploadFile(`clones/${id}`, filename, audio, "audio/wav");
  await execute(
    `INSERT INTO cloned_voices
       (id, user_id, fish_voice_id, title, sample_storage_path, state, model, reference_transcript)
     VALUES (?, 'user_a', ?, 'Clone', ?, 'trained', 's2.1-pro-base', ?)`,
    [id, VOICE, samplePath, transcript]
  );
}

afterEach(() => {
  setOmniVoiceWordTranscriberForTests(null);
});

describe("stored OmniVoice reference", () => {
  it("shares selection preparation with the book and persists it for later use", async () => {
    await resetDatabase();
    await seed("selected-clone", "sample.wav", toneWav(12), "source transcript");
    const { promise: aligning, resolve: started } = Promise.withResolvers<void>();
    const { promise: release, resolve: finish } = Promise.withResolvers<void>();
    const transcribe = vi.fn(async () => {
      started();
      await release;
      return { text: "spoken words", words: timedWords() };
    });
    setOmniVoiceWordTranscriberForTests(transcribe);

    const prep = prepareOwnedOmniVoiceReference("user_a", "clone:selected-clone");
    await aligning;
    const book = ensureOmniVoiceReference({ catalogVoiceId: "clone:selected-clone", voiceId: VOICE });
    const repeated = prepareOwnedOmniVoiceReference("user_a", "clone:selected-clone");
    finish();
    const [prepared] = await Promise.all([book, prep, repeated]);
    const later = await ensureOmniVoiceReference({ catalogVoiceId: "clone:selected-clone", voiceId: VOICE });

    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(later).toEqual(prepared);
    expect(later.transcript).toContain("spoken20");
  });

  it("retries alignment for a book joining a speculative miss without storing the trim", async () => {
    await resetDatabase();
    const id = "selection-miss";
    const catalogVoiceId = `clone:${id}`;
    await seed(id, "sample.wav", toneWav(12), "guessed transcript ".repeat(20).trim());
    const { promise: aligning, resolve: started } = Promise.withResolvers<void>();
    const { promise: release, resolve: finish } = Promise.withResolvers<void>();
    const transcribe = vi.fn()
      .mockImplementationOnce(async () => {
        started();
        await release;
        return null;
      })
      .mockResolvedValueOnce(null)
      .mockImplementationOnce(async () => {
        expect(await queryOne(`SELECT omnivoice_ref_path FROM cloned_voices WHERE id = ?`, [id]))
          .toMatchObject({ omnivoice_ref_path: null });
        expect(await getFileMetadata(`clones/${id}/omnivoice-ref.mp3`)).toBeNull();
        return { text: "spoken words", words: timedWords() };
      });
    setOmniVoiceWordTranscriberForTests(transcribe);

    const prep = prepareOwnedOmniVoiceReference("user_a", catalogVoiceId);
    await aligning;
    const book = ensureOmniVoiceReference({ catalogVoiceId, voiceId: VOICE });
    finish();
    const [prepared] = await Promise.all([book, prep]);

    expect(prepared.transcript).toContain("spoken20");
    expect(transcribe).toHaveBeenCalledTimes(3);
  });

  it("skips foreign and deleted clones before reference preparation", async () => {
    await resetDatabase();
    await seed("foreign-clone", "sample.wav", toneWav(12), "source transcript");
    const transcribe = vi.fn(async () => ({ text: "spoken words", words: timedWords() }));
    setOmniVoiceWordTranscriberForTests(transcribe);

    await prepareOwnedOmniVoiceReference("user_b", "clone:foreign-clone");
    await execute(`UPDATE cloned_voices SET deleted_at = 1 WHERE id = 'foreign-clone'`);
    await prepareOwnedOmniVoiceReference("user_a", "clone:foreign-clone");

    expect(transcribe).not.toHaveBeenCalled();
    expect(await queryOne(`SELECT omnivoice_ref_path FROM cloned_voices WHERE id = 'foreign-clone'`))
      .toMatchObject({ omnivoice_ref_path: null });
  });

  it("aligns the cut transcript to the words inside the audio", async () => {
    await resetDatabase();
    const source = toneWav(12);
    const stored = Array.from({ length: 40 }, (_, i) => `guess${i + 1}`).join(" ");
    await seed("long-clone", "sample.wav", source, stored);
    let calls = 0;
    setOmniVoiceWordTranscriberForTests(async () => {
      calls += 1;
      return {
        text: timedWords()
          .map((word) => word.word)
          .join(" "),
        words: timedWords(),
      };
    });

    const first = await ensureOmniVoiceReference({
      catalogVoiceId: "clone:long-clone",
      voiceId: VOICE,
    });
    expect(calls).toBe(1);
    expect(first.audio.equals(source)).toBe(false);
    const duration = await probeOmniVoiceAudioDuration(first.audio);
    expect(duration).not.toBeNull();
    expect(duration!).toBeGreaterThan(6);
    expect(duration!).toBeLessThanOrEqual(10.5);
    const spoken = timedWords()
      .filter((word) => word.word.startsWith("spoken"))
      .map((word) => word.word);
    expect(first.transcript.split(/\s+/)).toEqual(spoken);
    expect(first.transcript.split(/\s+/)).toHaveLength(20);
    expect(first.speed).toBe(1);
    const sourceDuration = await probeOmniVoiceAudioDuration(source);
    expect(first.wpm).toBe(wholeSampleWpm(timedWords(), sourceDuration));

    const row = await queryOne<{
      omnivoice_ref_transcript: string;
      omnivoice_ref_wpm: number;
      omnivoice_ref_source_transcript: string;
      reference_transcript: string;
    }>(
      `SELECT omnivoice_ref_transcript, omnivoice_ref_wpm, omnivoice_ref_source_transcript, reference_transcript
         FROM cloned_voices WHERE id = ?`,
      ["long-clone"]
    );
    expect(row?.omnivoice_ref_transcript).toBe(first.transcript);
    expect(row?.omnivoice_ref_source_transcript).toBe(stored);
    expect(row?.reference_transcript).toBe(stored);
    expect(Number(row?.omnivoice_ref_wpm)).toBeGreaterThan(100);

    const second = await ensureOmniVoiceReference({
      catalogVoiceId: "clone:long-clone",
      voiceId: VOICE,
    });
    expect(calls).toBe(1);
    expect(second.transcript).toBe(first.transcript);

    await execute(`UPDATE cloned_voices SET reference_transcript = ? WHERE id = ?`, [
      "a different transcript",
      "long-clone",
    ]);
    await ensureOmniVoiceReference({
      catalogVoiceId: "clone:long-clone",
      voiceId: VOICE,
    });
    expect(calls).toBe(2);
  });

  it("keeps a short reference byte for byte and does not transcribe it", async () => {
    await resetDatabase();
    const source = toneWav(4);
    await seed("short-clone", "sample.wav", source, "already short");
    setOmniVoiceWordTranscriberForTests(async () => {
      throw new Error("whisper should not run");
    });
    const prepared = await ensureOmniVoiceReference({
      catalogVoiceId: "clone:short-clone",
      voiceId: VOICE,
    });
    expect(prepared.audio.equals(source)).toBe(true);
    expect(prepared.transcript).toBe("already short");
    expect(prepared.speed).toBe(1);
  });

  it("stores a whisper transcript when the clone has none", async () => {
    await resetDatabase();
    const source = toneWav(4);
    await seed("empty-clone", "sample.wav", source, null);
    setOmniVoiceWordTranscriberForTests(async () => ({
      text: "heard on the sample",
      words: [],
    }));
    const prepared: OmniVoicePrepared = await ensureOmniVoiceReference({
      catalogVoiceId: "clone:empty-clone",
      voiceId: VOICE,
    });
    expect(prepared.transcript).toBe("heard on the sample");
    expect(prepared.audio.equals(source)).toBe(true);
    const row = await queryOne<{ reference_transcript: string }>(
      `SELECT reference_transcript FROM cloned_voices WHERE id = ?`,
      ["empty-clone"]
    );
    expect(row?.reference_transcript).toBe("heard on the sample");
  });

  it("rebuilds when the sample path changes", async () => {
    await resetDatabase();
    await seed("swap-clone", "sample.wav", toneWav(4), "first sample");
    setOmniVoiceWordTranscriberForTests(async () => {
      throw new Error("whisper should not run");
    });
    await ensureOmniVoiceReference({
      catalogVoiceId: "clone:swap-clone",
      voiceId: VOICE,
    });
    const next = toneWav(3);
    await uploadFile("clones/swap-clone", "next.wav", next, "audio/wav");
    await execute(`UPDATE cloned_voices SET sample_storage_path = ? WHERE id = ?`, [
      "clones/swap-clone/next.wav",
      "swap-clone",
    ]);
    const prepared = await ensureOmniVoiceReference({
      catalogVoiceId: "clone:swap-clone",
      voiceId: VOICE,
    });
    expect(prepared.audio.equals(next)).toBe(true);
    expect(prepared.transcript).toBe("first sample");
  });

  it("retries a cold align once and then keeps the proportional trim", async () => {
    await resetDatabase();
    const source = toneWav(12);
    const stored = Array.from({ length: 40 }, (_, i) => `guess${i + 1}`).join(" ");
    await seed("miss-clone", "sample.wav", source, stored);
    setOmniVoiceWordTranscriberForTests(async () => null);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const prepared = await ensureOmniVoiceReference({
      catalogVoiceId: "clone:miss-clone",
      voiceId: VOICE,
    });
    expect(prepared.audio.length).toBeGreaterThan(128);
    expect(prepared.transcript.split(/\s+/).length).toBeGreaterThan(0);
    expect(prepared.transcript.split(/\s+/).length).toBeLessThan(40);
    expect(warn.mock.calls.some((call) => String(call[0]).includes("proportional trim"))).toBe(
      true
    );
    warn.mockRestore();
  });

  it("uses the second align attempt when the first returns no words", async () => {
    await resetDatabase();
    const source = toneWav(12);
    await seed("retry-clone", "sample.wav", source, "stored words ".repeat(20).trim());
    let calls = 0;
    setOmniVoiceWordTranscriberForTests(async () => {
      calls += 1;
      if (calls === 1) return null;
      return {
        text: timedWords()
          .map((word) => word.word)
          .join(" "),
        words: timedWords(),
      };
    });
    const prepared = await ensureOmniVoiceReference({
      catalogVoiceId: "clone:retry-clone",
      voiceId: VOICE,
    });
    expect(calls).toBe(2);
    expect(prepared.transcript.startsWith("spoken1")).toBe(true);
  });

  it("rebuilds a stored cut that has no whole-sample wpm", async () => {
    await resetDatabase();
    const source = toneWav(12);
    await seed("stale-clone", "sample.wav", source, "stored words ".repeat(20).trim());
    let calls = 0;
    setOmniVoiceWordTranscriberForTests(async () => {
      calls += 1;
      return {
        text: timedWords()
          .map((word) => word.word)
          .join(" "),
        words: timedWords(),
      };
    });
    await ensureOmniVoiceReference({
      catalogVoiceId: "clone:stale-clone",
      voiceId: VOICE,
    });
    await execute(`UPDATE cloned_voices SET omnivoice_sample_wpm = NULL WHERE id = ?`, [
      "stale-clone",
    ]);
    await ensureOmniVoiceReference({
      catalogVoiceId: "clone:stale-clone",
      voiceId: VOICE,
    });
    expect(calls).toBe(2);
    const row = await queryOne<{ omnivoice_sample_wpm: number }>(
      `SELECT omnivoice_sample_wpm FROM cloned_voices WHERE id = ?`,
      ["stale-clone"]
    );
    expect(Number(row?.omnivoice_sample_wpm)).toBeGreaterThan(100);
  });

  it("decodes m4a to wav before alignment", async () => {
    await resetDatabase();
    const m4a = wavToM4a(toneWav(12));
    expect(m4a, "ffmpeg must encode the m4a fixture").not.toBeNull();
    await seed("m4a-clone", "sample.m4a", m4a, "stored words ".repeat(20).trim());
    let header = "";
    setOmniVoiceWordTranscriberForTests(async (audio) => {
      header = audio.subarray(0, 4).toString("ascii");
      return {
        text: timedWords()
          .map((word) => word.word)
          .join(" "),
        words: timedWords(),
      };
    });
    await ensureOmniVoiceReference({
      catalogVoiceId: "clone:m4a-clone",
      voiceId: VOICE,
    });
    expect(header).toBe("RIFF");
  });

  it("paces a short sample from its speech span when the file has a quiet lead-in", async () => {
    await resetDatabase();
    const source = toneWav(8);
    const duration = await probeOmniVoiceAudioDuration(source);
    await seed("lead-clone", "sample.wav", source, null);
    const words: TimedWord[] = Array.from({ length: 12 }, (_, i) => ({
      word: `spoken${i + 1}`,
      start: 3 + i * 0.25,
      end: 3 + i * 0.25 + 0.2,
    }));
    setOmniVoiceWordTranscriberForTests(async () => ({
      text: words.map((word) => word.word).join(" "),
      words,
    }));
    const prepared = await ensureOmniVoiceReference({
      catalogVoiceId: "clone:lead-clone",
      voiceId: VOICE,
    });
    expect(prepared.wpm).toBe(wholeSampleWpm(words, duration));
    expect(prepared.wpm).not.toBe(
      measuredWpm(words.map((word) => word.word).join(" "), duration!)
    );
  });

  it("paces a failed alignment from the whole sample, not the proportional cut", async () => {
    await resetDatabase();
    const source = toneWav(20);
    const duration = await probeOmniVoiceAudioDuration(source);
    await seed("trim-clone", "sample.wav", source, null);
    const late: TimedWord[] = Array.from({ length: 20 }, (_, i) => ({
      word: `late${i + 1}`,
      start: 18 + i * 0.04,
      end: 18.03 + i * 0.04,
    }));
    const words: TimedWord[] = [{ word: "um", start: 0.05, end: 0.12 }, ...late];
    const text = words.map((word) => word.word).join(" ");
    setOmniVoiceWordTranscriberForTests(async () => ({ text, words }));
    const prepared = await ensureOmniVoiceReference({
      catalogVoiceId: "clone:trim-clone",
      voiceId: VOICE,
    });
    expect(prepared.transcript.split(/\s+/).length).toBeLessThan(words.length);
    expect(prepared.wpm).toBe(wholeSampleWpm(words, duration));
    expect(prepared.wpm).not.toBe(measuredWpm(text, duration!));
  });
});

function wavToM4a(wav: Buffer): Buffer | null {
  const dir = mkdtempSync(path.join(tmpdir(), "ov-m4a-"));
  try {
    const input = path.join(dir, "in.wav");
    const output = path.join(dir, "out.m4a");
    writeFileSync(input, wav);
    const encoded = spawnSync(
      "ffmpeg",
      ["-hide_banner", "-y", "-i", input, "-c:a", "aac", output],
      { stdio: "ignore" }
    );
    if (encoded.status !== 0) return null;
    return readFileSync(output);
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
