import { afterEach, describe, expect, it } from "vitest";
import { uploadFile } from "@/lib/storage";
import { execute, queryOne } from "@/lib/turso";
import { resetDatabase } from "@/test/harness";
import { probeOmniVoiceAudioDuration } from "@/lib/tts/omnivoice-silence";
import {
  ensureOmniVoiceReference,
  setOmniVoiceWordTranscriberForTests,
  type OmniVoicePrepared,
} from "@/lib/tts/omnivoice-reference";
import type { TimedWord } from "@/lib/tts/omnivoice-align";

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
      narrationSpeed: 0.85,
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
    expect(first.speed).toBe(0.85);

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
});
