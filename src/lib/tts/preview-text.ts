/**
 * Fixed one-liner for narrator previews.
 * Intentionally short (~1–2s of audio) so browsing voices stays snappy —
 * never pulled from the uploaded book.
 *
 * Keep this plain — do not embed "British accent" etc. in the spoken line.
 * Accent is steered via Gemini input direction / soft stylePrompt instead.
 * (Embedding accent claims + aggressive prompts returned empty Gemini audio.)
 *
 * Drew, Heart, Arthur, and Walter ship a recording of this line at
 * `public/voice-previews/<catalog id>.mp3`. Heart is a local Kokoro
 * `af_heart` take. Arthur is a fine-tuned British take at speed 1.0 with
 * length-bucketed style lookup. George is a local Kokoro `bm_george` take
 * kept on disk for books that already use him. Walter
 * (catalog id `sowell`) is a local Kokoro `am_sowell` take of the same
 * words. Drew's file is a pinned-row take mastered like a book section.
 * Change the words and re-record those files together, and master every
 * Kokoro take with `scripts/previews/master-preview.ts` so a preview sounds
 * like its books. Ava's, Libby's, Ryan's, Andrew's, and George's files stay
 * on disk for books that already use them. A request that names Ava or
 * Libby is served Heart's sample. A request that names George or Ryan is
 * served Arthur's sample once his endpoint is set.
 */
export const PREVIEW_TEXT =
  "Hi — I'm an AI narrator on Echomancer. Here's how I sound.";

/** Browser-safe MIME sniff for preview playback (no Node Buffer). */
export function sniffPreviewMime(
  bytes: ArrayBuffer,
  headerType?: string | null
): string {
  const header = (headerType || "").split(";")[0]?.trim() || "";
  if (header.startsWith("audio/")) return header;

  const u8 = new Uint8Array(bytes);
  if (u8.length >= 12) {
    const ascii = (start: number, end: number) =>
      String.fromCharCode(...u8.slice(start, end));
    if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE") return "audio/wav";
    if (ascii(0, 4) === "OggS") return "audio/ogg";
  }
  if (u8.length >= 3 && u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33) {
    return "audio/mpeg";
  }
  if (u8.length >= 2 && u8[0] === 0xff && (u8[1]! & 0xe0) === 0xe0) {
    return "audio/mpeg";
  }
  return "audio/mpeg";
}
