/**
 * Arthur talks only to the configured Kokoro CPU endpoint, and only if that
 * endpoint says it spoke `arthur`. There is no OpenRouter call, no Fish call,
 * and no substitute narrator: a failure surfaces instead of quietly
 * switching voice.
 *
 * The request carries the app's speed. Arthur speaks at that pace (1.0 is
 * natural). Drew's 0.88 multiply is not applied here or in the container.
 */

import {
  type KokoroTake,
  kokoroContainerMasterEnabled,
  KOKORO_ARTHUR_LOUDNESS_PLAN,
  kokoroMasterRecipe,
  parseKokoroBody,
} from "@/lib/tts/kokoro-master";
import { mapPool } from "@/lib/async-pool";
import type {
  SynthesizeInput,
  SynthesizeResult,
  TtsProviderAdapter,
} from "@/lib/tts/types";
import {
  ARTHUR_IN_FLIGHT,
  ARTHUR_MAX_CHARS,
  ARTHUR_PROVIDER_VOICE_ID,
  arthurEndpoint,
  ARTHUR_PROSODY_CPU_BLOCKED,
  arthurProsodyCpuBlocked,
  arthurProsodyField,
  arthurTakeMismatch,
} from "@/lib/tts/arthur-voice";
import {
  KOKORO_FUJISAKI_CPU_BLOCKED,
  kokoroFujisakiCpuBlocked,
} from "@/lib/tts/kokoro-fujisaki";
import { concatWav, splitSowellText } from "@/lib/tts/providers/sowell";
import { remoteFetch, remoteSectionKey } from "@/lib/remote/http";
import { fetchKokoroUntilReady } from "@/lib/tts/kokoro-busy";
import { noteKokoroBusy, noteKokoroTakeOk } from "@/lib/tts/kokoro-inflight";

async function onePiece(
  input: SynthesizeInput,
  text: string,
  url: string,
  master = false
): Promise<KokoroTake> {
  const token = process.env.ARTHUR_TOKEN?.trim() || "";
  if (arthurProsodyCpuBlocked()) {
    throw new Error(
      kokoroFujisakiCpuBlocked() ? KOKORO_FUJISAKI_CPU_BLOCKED : ARTHUR_PROSODY_CPU_BLOCKED
    );
  }
  const speed =
    typeof input.speed === "number" && Number.isFinite(input.speed) && input.speed > 0
      ? input.speed
      : 1;
  const prosody = arthurProsodyField();
  const res = await fetchKokoroUntilReady({
    label: "Arthur",
    signal: input.signal,
    onBusy: () => noteKokoroBusy(),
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
            speed,
            voice: ARTHUR_PROVIDER_VOICE_ID,
            ...(prosody ? { prosody } : {}),
            ...(master ? { master: kokoroMasterRecipe(process.env, "arthur") } : {}),
            ...(input.jobId ? { jobId: input.jobId } : {}),
            ...(input.sectionIndex != null ? { sectionIndex: input.sectionIndex } : {}),
          }),
          signal: input.signal,
        },
      }),
  });
  if (!res.ok) {
    const last = await res.text().catch(() => "");
    throw new Error(`Arthur TTS ${res.status}: ${last.slice(0, 300)}`);
  }
  const spoken = res.headers.get("x-kokoro-voice");
  if (spoken !== ARTHUR_PROVIDER_VOICE_ID) {
    throw new Error(
      "Arthur endpoint did not confirm the Arthur voice. The audio was not stored."
    );
  }
  if (arthurProsodyField() === "fujisaki-v1" && res.headers.get("x-kokoro-prosody") !== "fujisaki-v1") {
    throw new Error(
      "Arthur endpoint did not apply Fujisaki prosody. The audio was not stored."
    );
  }
  if (arthurProsodyField() === "G" && res.headers.get("x-kokoro-prosody") !== "G") {
    throw new Error(
      "Arthur endpoint did not apply prosody G. The audio was not stored."
    );
  }
  if (!input.audition) {
    const mismatch = arthurTakeMismatch(res.headers, speed);
    if (mismatch) throw new Error(mismatch);
  }
  const take = parseKokoroBody(
    Buffer.from(await res.arrayBuffer()),
    res.headers,
    KOKORO_ARTHUR_LOUDNESS_PLAN
  );
  const audio = take.wav;
  if (audio.length < 44) throw new Error("Arthur returned empty audio");
  return take;
}

async function synthesizeArthur(input: SynthesizeInput): Promise<SynthesizeResult> {
  const url = arthurEndpoint();
  const pieces = splitSowellText(input.text, ARTHUR_MAX_CHARS);
  if (pieces.length === 0) throw new Error("Arthur received empty text");
  const master = pieces.length === 1 && kokoroContainerMasterEnabled();
  const takes = await mapPool(pieces, ARTHUR_IN_FLIGHT, (piece) =>
    onePiece(input, piece, url, master)
  );
  const mastered = master ? takes[0]?.mastered : undefined;
  return {
    audio: concatWav(takes.map((take) => take.wav)),
    contentType: "audio/wav",
    ...(mastered ? { mastered } : {}),
  };
}

async function* streamArthur(input: SynthesizeInput): AsyncIterable<Uint8Array> {
  const result = await synthesizeArthur(input);
  yield new Uint8Array(result.audio);
}

export const arthurTtsProvider: TtsProviderAdapter = {
  id: "arthur",
  synthesize: synthesizeArthur,
  synthesizeStream: streamArthur,
  streamContentType: "audio/wav",
};
