import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { transcribeWithLocalWhisper } from "@/lib/tts/stt/local-whisper";

it("passes --words and reads timestamps only when opted in", async () => {
  const temp = await mkdtemp(join(tmpdir(), "echomancer-whisper-"));
  try {
    const script = join(temp, "mock-whisper.cjs");
    await writeFile(script, `
      process.stdin.resume();
      process.stdin.on("end", () => console.log(JSON.stringify({
        ok: true, text: process.argv.slice(2).join(" "), audioSec: 1,
        words: [{ word: "Test", start: 0.1, end: 0.7 }, { word: "bad", start: -1, end: 0 }],
      })));
    `);
    const env = { ...process.env, TTS_QA_WHISPER_SCRIPT: script, TTS_QA_WHISPER_PYTHON: process.execPath };
    expect(await transcribeWithLocalWhisper(Buffer.of(1), env, 5_000)).toEqual({
      ok: true, text: "", audioSec: 1, model: null, sttSec: null,
    });
    expect(await transcribeWithLocalWhisper(Buffer.of(1), env, 5_000, { words: true })).toEqual({
      ok: true, text: "--words", audioSec: 1, model: null, sttSec: null,
      words: [{ word: "Test", start: 0.1, end: 0.7 }],
    });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
