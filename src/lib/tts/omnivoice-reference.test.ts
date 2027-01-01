import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getFileMetadata, uploadFile } from "@/lib/storage";
import * as storage from "@/lib/storage";
import { execute, queryOne } from "@/lib/turso";
import { resetDatabase } from "@/test/harness";
import { probeOmniVoiceAudioDuration } from "@/lib/tts/omnivoice-silence";
import {
  ensureOmniVoiceReference,
  OMNIVOICE_NO_COMPLETE_SENTENCE_MESSAGE,
  OMNIVOICE_REFERENCE_UNVERIFIED_MESSAGE,
  OMNIVOICE_REFERENCE_VERSION,
  prepareCloneReferenceForUse,
  prepareOwnedOmniVoiceReference,
  referenceTranscriptMatches,
  resetOmniVoiceReferenceCacheForTests,
  setOmniVoicePaceMeasurerForTests,
  setOmniVoiceWordTranscriberForTests,
  type OmniVoicePrepared,
} from "@/lib/tts/omnivoice-reference";
import { referenceWindowForWords, type TimedWord } from "@/lib/tts/omnivoice-align";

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

/**
 * Six five-word sentences: sentence-initial words capitalised, each sentence
 * closed with a full stop, so the whole list is one valid reference span.
 */
function timedWords(): TimedWord[] {
  const sentenceWord = (label: string, n: number): string => {
    const initial = (n - 1) % 5 === 0;
    return `${initial ? label[0]!.toUpperCase() + label.slice(1) : label}${n}${n % 5 === 0 ? "." : ""}`;
  };
  const spoken = Array.from({ length: 20 }, (_, i) => ({
    word: sentenceWord("spoken", i + 1),
    start: 0.2 + i * 0.42,
    end: 0.5 + i * 0.42,
  }));
  const later = Array.from({ length: 10 }, (_, i) => ({
    word: sentenceWord("later", i + 1),
    start: 9.0 + i * 0.18,
    end: 9.12 + i * 0.18,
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
  setOmniVoicePaceMeasurerForTests(null);
  resetOmniVoiceReferenceCacheForTests();
  vi.restoreAllMocks();
});

/** Five-word sentences, 0.35 s a word, a 0.8 s pause after each. */
function sentencesFrom(count: number): TimedWord[] {
  const words: TimedWord[] = [];
  let at = 0.3;
  for (let s = 0; s < count; s++) {
    for (let i = 0; i < 5; i++) {
      words.push({
        word:
          (i === 0 ? "S" : "s") + (s + 1) + "w" + (i + 1) + (i === 4 ? "." : ""),
        start: at,
        end: at + 0.35,
      });
      at += i === 4 ? 1.15 : 0.4;
    }
  }
  return words;
}

describe("stored OmniVoice reference", () => {
  it("prepares a missing reader cut without uploading or retaining it", async () => {
    await resetDatabase();
    await seed("reader-clone", "sample.wav", toneWav(12), "source transcript");
    const upload = vi.spyOn(storage, "uploadFile");
    const transcribe = vi.fn(async () => ({
      text: timedWords().map((word) => word.word).join(" "), words: timedWords(),
    }));
    setOmniVoiceWordTranscriberForTests(transcribe);
    const request = {
      catalogVoiceId: "clone:reader-clone", voiceId: VOICE,
      reader: { userId: "user_a", signal: new AbortController().signal },
    };
    await expect(ensureOmniVoiceReference(request)).resolves.toMatchObject({ userId: "user_a" });
    expect(upload).not.toHaveBeenCalled();
    expect(await queryOne("SELECT omnivoice_ref_path FROM cloned_voices WHERE id = 'reader-clone'"))
      .toMatchObject({ omnivoice_ref_path: null });
  }, 30_000);

  it("shares selection preparation with the book and persists it for later use", async () => {
    await resetDatabase();
    await seed("selected-clone", "sample.wav", toneWav(12), "source transcript");
    const { promise: aligning, resolve: started } = Promise.withResolvers<void>();
    const { promise: release, resolve: finish } = Promise.withResolvers<void>();
    const transcribe = vi.fn(async () => {
      started();
      await release;
      return {
        text: timedWords().map((word) => word.word).join(" "),
        words: timedWords(),
      };
    });
    setOmniVoiceWordTranscriberForTests(transcribe);

    const prep = prepareOwnedOmniVoiceReference("user_a", "clone:selected-clone");
    await aligning;
    const book = ensureOmniVoiceReference({ catalogVoiceId: "clone:selected-clone", voiceId: VOICE });
    const repeated = prepareOwnedOmniVoiceReference("user_a", "clone:selected-clone");
    finish();
    const [prepared] = await Promise.all([book, prep, repeated]);
    const later = await ensureOmniVoiceReference({ catalogVoiceId: "clone:selected-clone", voiceId: VOICE });

    // One alignment plus one verification of the cut, shared by all callers.
    expect(transcribe).toHaveBeenCalledTimes(2);
    expect(later).toEqual(prepared);
    expect(later.transcript).toContain("spoken20");
  });

  it("retries alignment for a book joining a speculative miss without storing anything", async () => {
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
        expect(await getFileMetadata(`clones/${id}/omnivoice-ref-v7.mp3`)).toBeNull();
        return { text: "spoken words", words: timedWords() };
      })
      // The book's verification of its cut hears the same whole span.
      .mockResolvedValue({
        text: timedWords().map((word) => word.word).join(" "),
        words: timedWords(),
      });
    setOmniVoiceWordTranscriberForTests(transcribe);

    const prep = prepareOwnedOmniVoiceReference("user_a", catalogVoiceId);
    await aligning;
    const book = ensureOmniVoiceReference({ catalogVoiceId, voiceId: VOICE });
    finish();
    const [prepared] = await Promise.all([book, prep]);

    expect(prepared.transcript).toContain("spoken20");
    // Two speculative align attempts, one book alignment, one verification.
    expect(transcribe).toHaveBeenCalledTimes(4);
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
    // One alignment and one verification re-transcription of the cut.
    expect(calls).toBe(2);
    expect(first.audio.equals(source)).toBe(false);
    const duration = await probeOmniVoiceAudioDuration(first.audio);
    expect(duration).not.toBeNull();
    // Every word is inside the ceiling, so every word is kept; the clip adds
    // lead-in and release padding (half the neighbouring silence) around them.
    const timed = timedWords();
    const spokenSpan = timed[timed.length - 1]!.end - timed[0]!.start;
    expect(duration!).toBeGreaterThan(spokenSpan - 0.2);
    expect(duration!).toBeLessThan(spokenSpan + 1);
    // The transcript is exactly the words inside the cut, in cut order.
    expect(first.transcript.split(/\s+/)).toEqual(timed.map((word) => word.word));
    expect(first.speed).toBe(1);

    const row = await queryOne<{
      omnivoice_ref_transcript: string;
      omnivoice_pace: number;
      omnivoice_ref_source_transcript: string;
      reference_transcript: string;
    }>(
      `SELECT omnivoice_ref_transcript, omnivoice_pace, omnivoice_ref_source_transcript, reference_transcript
         FROM cloned_voices WHERE id = ?`,
      ["long-clone"]
    );
    expect(row?.omnivoice_ref_transcript).toBe(first.transcript);
    expect(row?.omnivoice_ref_source_transcript).toBe(stored);
    expect(row?.reference_transcript).toBe(stored);
    // The cut is the whole sample, so there is no other pace to compare it with.
    expect(Number(row?.omnivoice_pace)).toBe(1);

    const second = await ensureOmniVoiceReference({
      catalogVoiceId: "clone:long-clone",
      voiceId: VOICE,
    });
    expect(calls).toBe(2);
    expect(second.transcript).toBe(first.transcript);

    await execute(`UPDATE cloned_voices SET reference_transcript = ? WHERE id = ?`, [
      "a different transcript",
      "long-clone",
    ]);
    await ensureOmniVoiceReference({
      catalogVoiceId: "clone:long-clone",
      voiceId: VOICE,
    });
    expect(calls).toBe(4);
  });

  it("rejects a sample with no word timings instead of sending it whole", async () => {
    await resetDatabase();
    const source = toneWav(4);
    await seed("short-clone", "sample.wav", source, "already short");
    setOmniVoiceWordTranscriberForTests(async () => ({ text: "already short", words: [] }));
    await expect(
      ensureOmniVoiceReference({ catalogVoiceId: "clone:short-clone", voiceId: VOICE })
    ).rejects.toThrowError(OMNIVOICE_NO_COMPLETE_SENTENCE_MESSAGE);
    const row = await queryOne<{ omnivoice_ref_path: string | null }>(
      `SELECT omnivoice_ref_path FROM cloned_voices WHERE id = ?`,
      ["short-clone"]
    );
    expect(row?.omnivoice_ref_path).toBeNull();
  });

  it("stores a heard transcript when the clone has none", async () => {
    await resetDatabase();
    const source = toneWav(12);
    await seed("empty-clone", "sample.wav", source, null);
    const heardText = timedWords().map((word) => word.word).join(" ");
    setOmniVoiceWordTranscriberForTests(async () => ({ text: heardText, words: timedWords() }));
    const prepared: OmniVoicePrepared = await ensureOmniVoiceReference({
      catalogVoiceId: "clone:empty-clone",
      voiceId: VOICE,
    });
    expect(prepared.transcript).toBe(heardText);
    expect(prepared.audio.equals(source)).toBe(false);
    const row = await queryOne<{ reference_transcript: string }>(
      `SELECT reference_transcript FROM cloned_voices WHERE id = ?`,
      ["empty-clone"]
    );
    expect(row?.reference_transcript).toBe(heardText);
  });

  it("rebuilds when the sample path changes", async () => {
    await resetDatabase();
    await seed("swap-clone", "sample.wav", toneWav(12), "first sample");
    let calls = 0;
    setOmniVoiceWordTranscriberForTests(async () => {
      calls += 1;
      return {
        text: timedWords().map((word) => word.word).join(" "),
        words: timedWords(),
      };
    });
    await ensureOmniVoiceReference({
      catalogVoiceId: "clone:swap-clone",
      voiceId: VOICE,
    });
    const rebuiltAt = calls;
    expect(rebuiltAt).toBeGreaterThan(0);
    const next = toneWav(12);
    await uploadFile("clones/swap-clone", "next.wav", next, "audio/wav");
    await execute(`UPDATE cloned_voices SET sample_storage_path = ? WHERE id = ?`, [
      "clones/swap-clone/next.wav",
      "swap-clone",
    ]);
    const prepared = await ensureOmniVoiceReference({
      catalogVoiceId: "clone:swap-clone",
      voiceId: VOICE,
    });
    expect(calls).toBeGreaterThan(rebuiltAt);
    expect(prepared.audio.equals(next)).toBe(false);
    expect(prepared.transcript).toBe(timedWords().map((word) => word.word).join(" "));
  });

  it("rejects when alignment produces no words instead of trimming by proportion", async () => {
    await resetDatabase();
    const source = toneWav(24);
    const stored = Array.from({ length: 40 }, (_, i) => `guess${i + 1}`).join(" ");
    await seed("miss-clone", "sample.wav", source, stored);
    setOmniVoiceWordTranscriberForTests(async () => null);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(
      ensureOmniVoiceReference({ catalogVoiceId: "clone:miss-clone", voiceId: VOICE })
    ).rejects.toThrowError(OMNIVOICE_NO_COMPLETE_SENTENCE_MESSAGE);
    expect(warn.mock.calls.some((call) => String(call[0]).includes("proportional trim"))).toBe(
      false
    );
    const row = await queryOne<{ omnivoice_ref_path: string | null }>(
      `SELECT omnivoice_ref_path FROM cloned_voices WHERE id = ?`,
      ["miss-clone"]
    );
    expect(row?.omnivoice_ref_path).toBeNull();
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
    // Failed align, successful align, verification of the cut.
    expect(calls).toBe(3);
    expect(prepared.transcript.startsWith("Spoken1")).toBe(true);
  });

  it("rebuilds a stored cut that has no pace", async () => {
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
    await execute(`UPDATE cloned_voices SET omnivoice_pace = NULL WHERE id = ?`, [
      "stale-clone",
    ]);
    await ensureOmniVoiceReference({
      catalogVoiceId: "clone:stale-clone",
      voiceId: VOICE,
    });
    // Two builds, each one alignment plus one verification.
    expect(calls).toBe(4);
    const row = await queryOne<{ omnivoice_pace: number }>(
      `SELECT omnivoice_pace FROM cloned_voices WHERE id = ?`,
      ["stale-clone"]
    );
    expect(Number(row?.omnivoice_pace)).toBe(1);
  });

  describe("pace against the whole sample", () => {
    async function seedLong(id: string) {
      const words = sentencesFrom(30);
      const duration = words[words.length - 1]!.end + 1;
      await seed(id, "sample.wav", toneWav(duration), "stored words");
      const clip = referenceWindowForWords(words, { sampleEndSec: duration })!;
      // Odd calls are alignments of the whole sample; even calls are the
      // verification re-transcription of the cut, which hears only the clip.
      let calls = 0;
      setOmniVoiceWordTranscriberForTests(async () => {
        calls += 1;
        const heardWords = calls % 2 === 0 ? clip.words : words;
        return {
          text: heardWords.map((word) => word.word).join(" "),
          words: heardWords,
        };
      });
      return words;
    }

    it("measures a clip that is not the whole sample once and stores it with the clone", async () => {
      await resetDatabase();
      const words = await seedLong("paced-clone");
      const measure = vi.fn(async () => 0.918);
      setOmniVoicePaceMeasurerForTests(measure);

      const first = await ensureOmniVoiceReference({ catalogVoiceId: "clone:paced-clone", voiceId: VOICE });
      expect(measure).toHaveBeenCalledTimes(1);
      const [clip, sample] = measure.mock.calls[0] as unknown as [
        { transcript: string },
        { transcript: string },
      ];
      // The clip ends on a sentence end inside 20 s; the sample is every word.
      expect(clip.transcript.endsWith(".")).toBe(true);
      expect(clip.transcript.split(/\s+/).length).toBeLessThan(words.length);
      expect(sample.transcript.split(/\s+/)).toEqual(words.map((word) => word.word));
      expect(first.pace).toBe(0.918);
      expect(first.speed).toBe(0.92);
      const duration = await probeOmniVoiceAudioDuration(first.audio);
      expect(duration!).toBeLessThan(20 + 1.2);

      const row = await queryOne<{ omnivoice_pace: number }>(
        "SELECT omnivoice_pace FROM cloned_voices WHERE id = ?",
        ["paced-clone"]
      );
      expect(Number(row?.omnivoice_pace)).toBe(0.918);

      // A book after that reads the stored pace and does no work.
      const second = await ensureOmniVoiceReference({ catalogVoiceId: "clone:paced-clone", voiceId: VOICE });
      expect(measure).toHaveBeenCalledTimes(1);
      expect(second.pace).toBe(0.918);
      expect(second.speed).toBe(0.92);
    });

    it("reuses prepared reference bytes and shares one download across callers", async () => {
      await resetDatabase();
      await seedLong("cached-clone");
      setOmniVoicePaceMeasurerForTests(async () => 0.91);
      const first = await ensureOmniVoiceReference({
        catalogVoiceId: "clone:cached-clone",
        voiceId: VOICE,
      });
      const downloads: string[] = [];
      const original = storage.downloadFile;
      vi.spyOn(storage, "downloadFile").mockImplementation(async (key) => {
        downloads.push(key);
        return original(key);
      });
      const [again, shared] = await Promise.all([
        ensureOmniVoiceReference({ catalogVoiceId: "clone:cached-clone", voiceId: VOICE }),
        ensureOmniVoiceReference({ catalogVoiceId: "clone:cached-clone", voiceId: VOICE }),
      ]);
      expect(again.audio.equals(first.audio)).toBe(true);
      expect(shared.transcript).toBe(first.transcript);
      expect(downloads).toEqual([]);

      resetOmniVoiceReferenceCacheForTests();
      const [cold, joined] = await Promise.all([
        ensureOmniVoiceReference({ catalogVoiceId: "clone:cached-clone", voiceId: VOICE }),
        ensureOmniVoiceReference({ catalogVoiceId: "clone:cached-clone", voiceId: VOICE }),
      ]);
      expect(cold.audio.equals(first.audio)).toBe(true);
      expect(joined.transcript).toBe(first.transcript);
      expect(downloads.filter((key) => key.includes("omnivoice-ref-v"))).toHaveLength(1);
    });

    it("renders at the clip's own pace and measures again when the container cannot say", async () => {
      await resetDatabase();
      await seedLong("unmeasured-clone");
      const measure = vi.fn(async () => null);
      setOmniVoicePaceMeasurerForTests(measure);

      const first = await ensureOmniVoiceReference({ catalogVoiceId: "clone:unmeasured-clone", voiceId: VOICE });
      expect(first.pace).toBeNull();
      expect(first.speed).toBe(1);
      const row = await queryOne<{ omnivoice_pace: number | null }>(
        "SELECT omnivoice_pace FROM cloned_voices WHERE id = ?",
        ["unmeasured-clone"]
      );
      expect(row?.omnivoice_pace).toBeNull();

      measure.mockResolvedValueOnce(0.9);
      const again = await ensureOmniVoiceReference({ catalogVoiceId: "clone:unmeasured-clone", voiceId: VOICE });
      expect(measure).toHaveBeenCalledTimes(2);
      expect(again.speed).toBe(0.9);
    });

    it("asks for nothing when the cut is the whole sample, whatever its length", async () => {
      for (const sentences of [1, 2, 3]) {
        await resetDatabase();
        const words = sentencesFrom(sentences);
        await seed("short-clone", "sample.wav", toneWav(words[words.length - 1]!.end + 0.8), "stored");
        setOmniVoiceWordTranscriberForTests(async () => ({
          text: words.map((word) => word.word).join(" "),
          words,
        }));
        const measure = vi.fn(async () => 0.5);
        setOmniVoicePaceMeasurerForTests(measure);
        const prepared = await ensureOmniVoiceReference({ catalogVoiceId: "clone:short-clone", voiceId: VOICE });
        expect(measure).not.toHaveBeenCalled();
        expect(prepared.pace).toBe(1);
        expect(prepared.speed).toBe(1);
        expect(prepared.transcript.split(/\s+/)).toHaveLength(5 * sentences);
      }
    });
  });

  it("rejects a sample with no sentence end instead of cutting at a word", async () => {
    await resetDatabase();
    const words: TimedWord[] = Array.from({ length: 8 }, (_, i) => ({
      word: (i === 0 ? "No" : "no") + `pen${i + 1}`,
      start: 0.3 + i * 0.4,
      end: 0.6 + i * 0.4,
    }));
    await seed("word-clone", "sample.wav", toneWav(5), "stored words");
    setOmniVoiceWordTranscriberForTests(async () => ({
      text: words.map((word) => word.word).join(" "),
      words,
    }));
    await expect(
      ensureOmniVoiceReference({ catalogVoiceId: "clone:word-clone", voiceId: VOICE })
    ).rejects.toThrowError(OMNIVOICE_NO_COMPLETE_SENTENCE_MESSAGE);
  });

  it("starts at the next sentence when the sample begins mid-sentence", async () => {
    await resetDatabase();
    const words: TimedWord[] = [
      { word: "and", start: 0.3, end: 0.6 },
      { word: "then", start: 0.65, end: 0.9 },
      { word: "goes.", start: 0.95, end: 1.3 },
      { word: "Now", start: 2.1, end: 2.4 },
      { word: "we", start: 2.45, end: 2.7 },
      { word: "speak", start: 2.75, end: 3.0 },
      { word: "clearly.", start: 3.05, end: 3.35 },
      { word: "More", start: 4.15, end: 4.45 },
      { word: "words", start: 4.5, end: 4.75 },
      { word: "follow.", start: 4.8, end: 5.1 },
    ];
    const stored = words.map((word) => word.word).join(" ");
    await seed("mid-clone", "sample.wav", toneWav(6), stored);
    const clip = referenceWindowForWords(words, { sampleEndSec: 6, storedTranscript: stored })!;
    let calls = 0;
    setOmniVoiceWordTranscriberForTests(async () => {
      calls += 1;
      const heardWords = calls % 2 === 0 ? clip.words : words;
      return { text: heardWords.map((word) => word.word).join(" "), words: heardWords };
    });
    const prepared = await ensureOmniVoiceReference({
      catalogVoiceId: "clone:mid-clone",
      voiceId: VOICE,
    });
    expect(prepared.transcript).toBe("Now we speak clearly. More words follow.");
  });

  it("rejects a cut whose re-transcription clearly does not match", async () => {
    await resetDatabase();
    await seed("mismatch-clone", "sample.wav", toneWav(12), "stored words");
    let calls = 0;
    setOmniVoiceWordTranscriberForTests(async () => {
      calls += 1;
      if (calls === 1) {
        return {
          text: timedWords().map((word) => word.word).join(" "),
          words: timedWords(),
        };
      }
      return { text: "Totally unrelated spoken words here", words: [] };
    });
    await expect(
      ensureOmniVoiceReference({ catalogVoiceId: "clone:mismatch-clone", voiceId: VOICE })
    ).rejects.toThrowError(OMNIVOICE_NO_COMPLETE_SENTENCE_MESSAGE);
    const row = await queryOne<{ omnivoice_ref_path: string | null }>(
      `SELECT omnivoice_ref_path FROM cloned_voices WHERE id = ?`,
      ["mismatch-clone"]
    );
    expect(row?.omnivoice_ref_path).toBeNull();
  });

  it("accepts a cut whose re-transcription differs only slightly", async () => {
    await resetDatabase();
    await seed("tolerant-clone", "sample.wav", toneWav(12), "stored words");
    let calls = 0;
    setOmniVoiceWordTranscriberForTests(async () => {
      calls += 1;
      if (calls === 1) {
        return {
          text: timedWords().map((word) => word.word).join(" "),
          words: timedWords(),
        };
      }
      const heard = timedWords()
        .map((word, i) => (i === 9 ? "spokenX" : word.word.replace(/\.$/, "")))
        .join(" ")
        .toUpperCase();
      return { text: heard, words: [] };
    });
    const prepared = await ensureOmniVoiceReference({
      catalogVoiceId: "clone:tolerant-clone",
      voiceId: VOICE,
    });
    expect(prepared.transcript).toBe(timedWords().map((word) => word.word).join(" "));
  });

  it("rejects without blaming the clip when re-transcription is unavailable", async () => {
    await resetDatabase();
    await seed("unverified-clone", "sample.wav", toneWav(12), "stored words");
    let calls = 0;
    setOmniVoiceWordTranscriberForTests(async () => {
      calls += 1;
      if (calls === 1) {
        return {
          text: timedWords().map((word) => word.word).join(" "),
          words: timedWords(),
        };
      }
      return null;
    });
    await expect(
      ensureOmniVoiceReference({ catalogVoiceId: "clone:unverified-clone", voiceId: VOICE })
    ).rejects.toThrowError(OMNIVOICE_REFERENCE_UNVERIFIED_MESSAGE);
  });

  it("matches re-transcriptions by normalised words, endpoints included", () => {
    expect(referenceTranscriptMatches("Hello brave world.", "hello BRAVE world")).toBe(true);
    expect(referenceTranscriptMatches("Hello brave world.", "Hello brave new world")).toBe(
      false
    );
    expect(referenceTranscriptMatches("Hello brave world.", "Brave world.")).toBe(false);
    expect(referenceTranscriptMatches("Hello brave world.", "Hello brave new")).toBe(false);
    expect(referenceTranscriptMatches("Hello brave world.", "")).toBe(false);
    expect(referenceTranscriptMatches("", "Hello brave world.")).toBe(false);
  });

  it("tolerates ASR filler and split/merged words at the edges, not missing edge words", () => {
    // A leading filler the transcriber heard around the sentence is dropped.
    expect(
      referenceTranscriptMatches("Hello brave world.", "Um, hello brave world")
    ).toBe(true);
    expect(
      referenceTranscriptMatches("Hello brave world.", "Uh hello brave world um")
    ).toBe(true);
    // ...but only around a clip whose edge words are actually present.
    expect(referenceTranscriptMatches("Hello brave world.", "Um brave world")).toBe(false);
    expect(referenceTranscriptMatches("Hello brave world.", "Hello brave um")).toBe(false);
    // A split first or last word is one word, not two errors.
    expect(
      referenceTranscriptMatches("Something bright shines.", "Some thing bright shines")
    ).toBe(true);
    expect(
      referenceTranscriptMatches("Hello brave world.", "Hello brave wor ld")
    ).toBe(true);
    // A merged pair at an edge is the same two words.
    expect(
      referenceTranscriptMatches("Hello brave new world.", "Hello brave newworld")
    ).toBe(true);
    expect(
      referenceTranscriptMatches("New world order.", "Newworld order")
    ).toBe(true);
    expect(referenceTranscriptMatches("New world order.", "Newworld")).toBe(false);
    // A merely similar edge word is still a different start or end.
    expect(
      referenceTranscriptMatches("Hello brave world.", "Jello brave world")
    ).toBe(false);
    expect(
      referenceTranscriptMatches("Hello brave world.", "Hello brave words")
    ).toBe(false);
  });

  it("bumps the stored reference version so v7 rebuilds older clips", async () => {
    expect(OMNIVOICE_REFERENCE_VERSION).toBe(7);
    await resetDatabase();
    await seed("version-clone", "sample.wav", toneWav(12), "stored words");
    setOmniVoiceWordTranscriberForTests(async () => ({
      text: timedWords().map((word) => word.word).join(" "),
      words: timedWords(),
    }));
    await ensureOmniVoiceReference({ catalogVoiceId: "clone:version-clone", voiceId: VOICE });
    const row = await queryOne<{ omnivoice_ref_path: string }>(
      `SELECT omnivoice_ref_path FROM cloned_voices WHERE id = ?`,
      ["version-clone"]
    );
    expect(row?.omnivoice_ref_path).toBe("clones/version-clone/omnivoice-ref-v7.mp3");
  });

  it("has no silence-fraction fallback helpers left to cut with", async () => {
    const mod = (await import("@/lib/tts/omnivoice-silence")) as Record<string, unknown>;
    expect(mod.trimOmniVoiceReference).toBeUndefined();
    expect(mod.transcriptForCut).toBeUndefined();
    expect(mod.referenceKeepWindow).toBeUndefined();
    expect(mod.speechSeconds).toBeUndefined();
    expect(typeof mod.detectSilenceSpans).toBe("function");
    expect(typeof mod.silenceSpansFromDetectLog).toBe("function");
  });

  it("waits for the worker to accept a reference even when this process has no OmniVoice URL", async () => {
    delete process.env.OMNIVOICE_TTS_URL;
    delete process.env.OMNIVOICE_TOKEN;
    delete process.env.CLONE_TTS_PROVIDER;
    process.env.WORKER_URL = "https://worker.test";
    process.env.WORKER_SECRET = "worker-secret";
    let release: (response: Response) => void = () => undefined;
    const gate = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => gate);
    vi.stubGlobal("fetch", fetchMock);
    let settled = false;
    const pending = prepareCloneReferenceForUse({
      userId: "user_" + "a".repeat(32),
      catalogVoiceId: "clone:prep-1",
      inline: false,
    }).then((accepted) => {
      settled = true;
      return accepted;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      "https://worker.test/clone-reference-prep"
    );
    release(new Response(null, { status: 202 }));
    await expect(pending).resolves.toBe(true);
    delete process.env.WORKER_URL;
    delete process.env.WORKER_SECRET;
    vi.unstubAllGlobals();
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
