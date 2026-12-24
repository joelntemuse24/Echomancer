/**
 * Sowell talks only to the configured endpoint. There is no local model
 * on the take-home VM and no fallback narrator.
 *
 * Pieces of one call run at most two at a time and are concatenated in
 * request order. A 429 is the busy container and is retried so another
 * container can take the piece. A hard error throws before any audio is
 * returned. The book-level lane count lives in `sowell-voice.ts` and is
 * applied by the take-home pool, not here.
 */

import {
  type KokoroTake,
  kokoroContainerMasterEnabled,
  kokoroMasterRecipe,
  parseKokoroBody,
} from "@/lib/tts/kokoro-master";
import { mapPool } from "@/lib/async-pool";
import {
  KOKORO_FUJISAKI_CPU_BLOCKED,
  kokoroFujisakiCpuBlocked,
  kokoroFujisakiField,
  kokoroFujisakiMismatch,
} from "@/lib/tts/kokoro-fujisaki";
import { kokoroPronunciationMismatch } from "@/lib/tts/kokoro-pronunciation";
import type {
  SynthesizeInput,
  SynthesizeResult,
  TtsProviderAdapter,
} from "@/lib/tts/types";
import {
  SOWELL_MAX_CHARS,
  SOWELL_PIECE_IN_FLIGHT,
  sowellEndpoint,
} from "@/lib/tts/sowell-voice";
import { fetchKokoroUntilReady } from "@/lib/tts/kokoro-busy";
import { kokoroSpeedForRequest } from "@/lib/tts/narration-pace";
import { noteKokoroBusy, noteKokoroTakeOk } from "@/lib/tts/kokoro-inflight";
import {
  formatSowellRequestLog,
  readSowellTimingHeaders,
} from "@/lib/tts/sowell-timing";
export function splitSowellText(text: string, max = SOWELL_MAX_CHARS): string[] {
  const paragraphs = text
    .split(/\n\s*\n/)
    .map((part) => part.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const cleaned = paragraphs.join("\n\n");
  if (!cleaned) return [];
  if (cleaned.length <= max) return [cleaned];
  const pieces: string[] = [];
  let rest = cleaned;
  while (rest.length > max) {
    const window = rest.slice(0, max);
    let cut = -1;
    let cutOnParagraph = false;
    const sentence = /[.!?…]["'”’)\]]*\s+/g;
    let match: RegExpExecArray | null;
    while ((match = sentence.exec(window))) {
      cut = match.index + match[0].length;
      // `\s` also matches the blank line. A cut that swallows `\n\n` must
      // put the paragraph break back, or the planner sees one sentence pause.
      cutOnParagraph = /\n\s*\n/.test(match[0]);
    }
    if (cut <= 0) {
      const space = window.lastIndexOf(" ");
      cut = space > 40 ? space + 1 : max;
    }
    let piece = rest.slice(0, cut).trim();
    rest = rest.slice(cut);
    // A cut on the paragraph break must keep the break. Trimming it turns
    // the gap into an ordinary sentence pause on the next request.
    if (cutOnParagraph || /^\n\s*\n/.test(rest)) {
      piece = `${piece}\n\n`;
      rest = rest.replace(/^\s+/, "");
    } else {
      rest = rest.trim();
    }
    pieces.push(piece);
  }
  if (rest) pieces.push(rest);
  return pieces.filter(Boolean);
}

/** Join 16-bit mono WAV parts. Sample rates must match. */
export function concatWav(parts: Buffer[]): Buffer {
  if (parts.length === 0) throw new Error("Sowell returned no audio");
  if (parts.length === 1) return parts[0]!;
  let rate = 0;
  const frames: Buffer[] = [];
  for (const part of parts) {
    if (part.toString("ascii", 0, 4) !== "RIFF" || part.toString("ascii", 8, 12) !== "WAVE") {
      throw new Error("Sowell returned a non-wav body");
    }
    if (part.readUInt16LE(22) !== 1 || part.readUInt16LE(34) !== 16) {
      throw new Error("Sowell wav is not 16-bit mono");
    }
    const sampleRate = part.readUInt32LE(24);
    if (rate === 0) rate = sampleRate;
    else if (rate !== sampleRate) throw new Error("Sowell wav sample rates differ");
    const dataAt = part.indexOf("data");
    if (dataAt < 0 || dataAt + 8 > part.length) throw new Error("Sowell wav has no data");
    const size = part.readUInt32LE(dataAt + 4);
    frames.push(part.subarray(dataAt + 8, dataAt + 8 + size));
  }
  const pcm = Buffer.concat(frames);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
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
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

async function onePiece(
  input: SynthesizeInput,
  text: string,
  url: string,
  master = false
): Promise<KokoroTake> {
  const token = process.env.SOWELL_TOKEN?.trim() || "";
  if (kokoroFujisakiCpuBlocked()) {
    throw new Error(KOKORO_FUJISAKI_CPU_BLOCKED);
  }
  const sentAt = Date.now();
  const { remoteFetch, remoteSectionKey } = await import("@/lib/remote/http");
  let busyAttempt = 0;
  const res = await fetchKokoroUntilReady({
    label: "Sowell",
    signal: input.signal,
    onBusy: () => {
      noteKokoroBusy();
      console.info(
        `[sowell] ${formatSowellRequestLog({
          jobId: input.jobId,
          section: input.sectionIndex,
          attempt: busyAttempt,
          chars: text.length,
          status: 429,
          headerMs: Date.now() - sentAt,
          bodyMs: 0,
          bytes: 0,
        })}`
      );
      busyAttempt += 1;
    },
    onOk: () => noteKokoroTakeOk(),
    post: () =>
      remoteFetch({
        provider: "kokoro",
        jobId: input.jobId,
        section: remoteSectionKey(input.sectionIndex, text),
        url,
        init: {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "audio/wav",
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            text,
            speed: kokoroSpeedForRequest("sowell", input.speed),
            ...(kokoroFujisakiField() ? { prosody: kokoroFujisakiField() } : {}),
            // The container masters this take too (one section, one call).
            ...(master ? { master: kokoroMasterRecipe() } : {}),
            ...(input.jobId ? { jobId: input.jobId } : {}),
            ...(input.sectionIndex != null ? { sectionIndex: input.sectionIndex } : {}),
          }),
          signal: input.signal,
        },
      }),
  });
  const headerMs = Date.now() - sentAt;
  if (!res.ok) {
    const last = await res.text().catch(() => "");
    throw new Error(`Sowell TTS ${res.status}: ${last.slice(0, 300)}`);
  }
  if (!input.audition) {
    const pronunciation = kokoroPronunciationMismatch(res.headers);
    if (pronunciation) throw new Error(pronunciation);
    const fujisaki = kokoroFujisakiMismatch(res.headers);
    if (fujisaki) throw new Error(fujisaki);
  }
  const take = parseKokoroBody(Buffer.from(await res.arrayBuffer()), res.headers);
  const audio = take.wav;
  const bodyMs = Date.now() - sentAt - headerMs;
  const timing = readSowellTimingHeaders(res.headers);
  console.info(
    `[sowell] ${formatSowellRequestLog({
      jobId: input.jobId,
      section: input.sectionIndex,
      attempt: busyAttempt,
      chars: text.length,
      status: res.status,
      headerMs,
      bodyMs,
      bytes: audio.length,
      ...timing,
    })}`
  );
  if (audio.length < 44) throw new Error("Sowell returned empty audio");
  return take;
}

async function synthesizeSowell(input: SynthesizeInput): Promise<SynthesizeResult> {
  const url = sowellEndpoint();
  const pieces = splitSowellText(input.text);
  if (pieces.length === 0) throw new Error("Sowell received empty text");
  // A split section is joined here, so only a one-call section can come
  // back mastered; the rest go through the CPU master task as before.
  const master = pieces.length === 1 && kokoroContainerMasterEnabled();
  const takes = await mapPool(pieces, SOWELL_PIECE_IN_FLIGHT, (piece) =>
    onePiece(input, piece, url, master)
  );
  const mastered = master ? takes[0]?.mastered : undefined;
  return {
    audio: concatWav(takes.map((take) => take.wav)),
    contentType: "audio/wav",
    ...(mastered ? { mastered } : {}),
  };
}

async function* streamSowell(input: SynthesizeInput): AsyncIterable<Uint8Array> {
  const result = await synthesizeSowell(input);
  yield new Uint8Array(result.audio);
}

export const sowellTtsProvider: TtsProviderAdapter = {
  id: "sowell",
  synthesize: synthesizeSowell,
  synthesizeStream: streamSowell,
  streamContentType: "audio/wav",
};
