import { describe, expect, it } from "vitest";
import {
  capOmniVoicePauses,
  omnivoiceSectionCacheText,
  omnivoiceSilenceFilter,
  referenceCutSec,
  referenceKeepWindow,
  silenceSpansFromDetectLog,
  silenceStartsFromDetectLog,
  transcriptForCut,
  trimOmniVoiceReference,
} from "@/lib/tts/omnivoice-silence";

function toneWav(parts: Array<{ sec: number; hz: number }>, rate = 16000): Buffer {
  const samples: number[] = [];
  for (const part of parts) {
    const count = Math.round(part.sec * rate);
    for (let i = 0; i < count; i++) {
      const value =
        part.hz === 0 ? 0 : Math.sin((2 * Math.PI * part.hz * i) / rate) * 0.45;
      samples.push(value);
    }
  }
  const data = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    data.writeInt16LE(Math.round(samples[i]! * 32767), i * 2);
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

describe("OmniVoice pause cap", () => {
  it("names the 0.8s trigger and the pause that is kept", () => {
    expect(omnivoiceSilenceFilter("normal")).toContain("stop_duration=0.65");
    expect(omnivoiceSilenceFilter("sparse")).toContain("stop_duration=0.5");
    expect(omnivoiceSilenceFilter(null)).toContain("stop_duration=0.65");
    expect(omnivoiceSilenceFilter("normal")).toContain("stop_silence=0");
  });

  it("shortens a multi-second gap and drops the silent ends", async () => {
    const source = toneWav([
      { sec: 1.5, hz: 0 },
      { sec: 0.45, hz: 220 },
      { sec: 2.4, hz: 0 },
      { sec: 0.45, hz: 330 },
      { sec: 1.2, hz: 0 },
    ]);
    const capped = await capOmniVoicePauses(source, "normal");
    expect(capped.durationSec).not.toBeNull();
    expect(capped.durationSec!).toBeGreaterThan(1.2);
    expect(capped.durationSec!).toBeLessThan(2.1);
    expect(capped.audio.length).toBeGreaterThan(128);
    expect(capped.audio.subarray(0, 3).toString("ascii")).toBe("ID3");
  });

  it("leaves a short breath alone", async () => {
    const source = toneWav([
      { sec: 0.4, hz: 220 },
      { sec: 0.35, hz: 0 },
      { sec: 0.4, hz: 330 },
    ]);
    const capped = await capOmniVoicePauses(source, "normal");
    expect(capped.durationSec).not.toBeNull();
    expect(capped.durationSec!).toBeGreaterThan(0.9);
    expect(capped.durationSec!).toBeLessThan(1.4);
  });
});

describe("OmniVoice reference trim", () => {
  it("cuts on the silence nearest 10 seconds", () => {
    expect(referenceCutSec(8, [4])).toBeNull();
    expect(referenceCutSec(28, [2, 9.6, 18])).toBe(9.6);
    expect(referenceCutSec(28, [2, 18])).toBe(10);
  });

  it("keeps the same fraction of the transcript", () => {
    const words = "one two three four five six seven eight nine ten";
    expect(transcriptForCut(words, 10, 20)).toBe("one two three four five");
    expect(transcriptForCut("", 10, 20)).toBe("");
    expect(transcriptForCut(words, 19.9, 20)).toBe(words);
  });

  it("counts words by speech time, and drops a leading silence", () => {
    const words = Array.from({ length: 60 }, (_, i) => `w${i + 1}`).join(" ");
    const pause = [{ start: 8, end: 22 }];
    expect(transcriptForCut(words, 8, 30, pause, 0).split(" ")).toHaveLength(30);
    const lead = [{ start: 0, end: 8 }];
    expect(referenceKeepWindow(20, lead)).toEqual({ start: 8, end: 18 });
    expect(transcriptForCut(words, 18, 20, lead, 8).split(" ")).toHaveLength(50);
    expect(referenceKeepWindow(28, [{ start: 13.4, end: 14 }])?.end).toBe(13.4);
  });

  it("reads silence spans and keeps sparse pauses out of the normal cache key", () => {
    expect(
      silenceSpansFromDetectLog(
        "silence_start: 0\nsilence_end: 1.5 | silence_duration: 1.5\nsilence_start: 9.2\n",
        12
      )
    ).toEqual([
      { start: 0, end: 1.5 },
      { start: 9.2, end: 12 },
    ]);
    expect(omnivoiceSectionCacheText("hello", "normal")).not.toBe(
      omnivoiceSectionCacheText("hello", "sparse")
    );
  });

  it("reads silence_start lines from ffmpeg", () => {
    expect(
      silenceStartsFromDetectLog(
        "[silencedetect @ 0x1] silence_start: 9.840\n[silencedetect @ 0x1] silence_end: 10.4\n"
      )
    ).toEqual([9.84]);
  });

  it("trims a long sample at the quiet boundary and shortens the transcript", async () => {
    const source = toneWav([
      { sec: 8, hz: 220 },
      { sec: 0.5, hz: 0 },
      { sec: 8, hz: 330 },
    ]);
    const words = "one two three four five six seven eight nine ten";
    const trimmed = await trimOmniVoiceReference(source, words);
    expect(trimmed.audio.equals(source)).toBe(false);
    const again = await capOmniVoicePauses(trimmed.audio, "normal");
    expect(again.durationSec).not.toBeNull();
    expect(again.durationSec!).toBeGreaterThan(6);
    expect(again.durationSec!).toBeLessThan(11);
    const kept = trimmed.transcript.split(/\s+/);
    expect(kept.length).toBeGreaterThanOrEqual(4);
    expect(kept.length).toBeLessThanOrEqual(7);
    expect(trimmed.transcript.startsWith("one two")).toBe(true);
  });

  it("leaves a sample that is already about 10 seconds", async () => {
    const source = toneWav([{ sec: 4, hz: 220 }]);
    const trimmed = await trimOmniVoiceReference(source, "already short");
    expect(trimmed.audio.equals(source)).toBe(true);
    expect(trimmed.transcript).toBe("already short");
  });
});
