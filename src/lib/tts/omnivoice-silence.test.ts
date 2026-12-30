import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  capOmniVoicePauses,
  detectSilenceSpans,
  omnivoiceSectionCacheText,
  omnivoiceSilenceFilter,
  silenceSpansFromDetectLog,
  OMNIVOICE_EDGE_DB,
  OMNIVOICE_EDGE_LEAD_SEC,
  OMNIVOICE_EDGE_TAIL_SEC,
} from "@/lib/tts/omnivoice-silence";

function toneWav(
  parts: Array<{ sec: number; hz: number; db?: number }>,
  rate = 16000
): Buffer {
  const samples: number[] = [];
  for (const part of parts) {
    const count = Math.round(part.sec * rate);
    const peak =
      part.db == null ? 0.45 : 10 ** (part.db / 20) * Math.SQRT2;
    for (let i = 0; i < count; i++) {
      const value =
        part.hz === 0 ? 0 : Math.sin((2 * Math.PI * part.hz * i) / rate) * peak;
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
    const graph = omnivoiceSilenceFilter("normal");
    expect(graph).toContain("stop_duration=0.65");
    expect(omnivoiceSilenceFilter("sparse")).toContain("stop_duration=0.5");
    expect(omnivoiceSilenceFilter(null)).toContain("stop_duration=0.65");
    expect(graph).toContain("stop_silence=0");
    expect(graph).toContain("stop_threshold=-40dB");
    expect(graph).toContain(`start_threshold=${OMNIVOICE_EDGE_DB}`);
    expect(graph).toContain(`start_silence=${OMNIVOICE_EDGE_LEAD_SEC}`);
    expect(graph).toContain(`start_silence=${OMNIVOICE_EDGE_TAIL_SEC}`);
    expect(graph).not.toContain("start_threshold=-40dB");
    const py = readFileSync(
      path.join(process.cwd(), "modal/omnivoice_delivery.py"),
      "utf8"
    );
    expect(py).toContain('EDGE_DB = "-55dB"');
    expect(py).toContain("EDGE_LEAD_SEC = 0.05");
    expect(py).toContain("EDGE_TAIL_SEC = 0.2");
    expect(py).toContain('SILENCE_DB = "-40dB"');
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
    expect(capped.durationSec!).toBeGreaterThan(1.5);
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

  it("keeps a soft onset and a natural decay tail", async () => {
    const onset = toneWav([
      { sec: 0.4, hz: 0 },
      { sec: 0.12, hz: 220, db: -45 },
      { sec: 0.4, hz: 220, db: -18 },
    ]);
    const onsetCap = await capOmniVoicePauses(onset, "normal");
    expect(onsetCap.durationSec).not.toBeNull();
    // The old −40 dB gate dropped the −45 dB breath and left ~0.40 s.
    expect(onsetCap.durationSec!).toBeGreaterThan(0.52);

    const decay = toneWav([
      { sec: 0.35, hz: 220, db: -18 },
      { sec: 0.08, hz: 220, db: -45 },
      { sec: 0.08, hz: 220, db: -52 },
      { sec: 0.08, hz: 220, db: -58 },
      { sec: 0.6, hz: 0 },
    ]);
    const decayCap = await capOmniVoicePauses(decay, "normal");
    expect(decayCap.durationSec).not.toBeNull();
    // The old gate kept only the −18 dB body, about 0.35 s.
    expect(decayCap.durationSec!).toBeGreaterThan(0.55);
  });
});

describe("OmniVoice section cache text", () => {
  it("keeps a sparse pause out of the normal cache key", () => {
    expect(omnivoiceSectionCacheText("hello", "normal")).not.toBe(
      omnivoiceSectionCacheText("hello", "sparse")
    );
  });
});

describe("OmniVoice reference silence spans", () => {
  it("parses silencedetect spans, closing an open span at the duration", () => {
    const log = [
      "[silencedetect @ 0x0] silence_start: 1.2",
      "[silencedetect @ 0x0] silence_end: 2.3 | silence_duration: 1.1",
      "[silencedetect @ 0x0] silence_start: 4",
    ].join("\n");
    expect(silenceSpansFromDetectLog(log, 5)).toEqual([
      { start: 1.2, end: 2.3 },
      { start: 4, end: 5 },
    ]);
  });

  it("measures the silence between tones", async () => {
    const source = toneWav([
      { sec: 0.5, hz: 220 },
      { sec: 0.6, hz: 0 },
      { sec: 0.5, hz: 330 },
    ]);
    const spans = await detectSilenceSpans(source, 1.6);
    expect(
      spans.some((span) => span.start >= 0.4 && span.start <= 0.65 && span.end >= 1.0)
    ).toBe(true);
  });
});
