/**
 * Map Fish S2 pause tags to Edge Read Aloud text pauses.
 *
 * Canonical cadence still comes from `toFishNarrationScript`. Edge would
 * speak `[break]` / `[long-break]` as words, so the last mile swaps them for
 * punctuation breaths inside the stock speak/voice/prosody envelope. Emotion
 * and tone square brackets are stripped first so they are never spoken.
 * Times stay light — same sparse/normal *placement* as Fish, not a slower
 * speaking rate.
 */

import { stripNonPauseFishCues } from "@/lib/tts/fish-s2-cues";

export const SSML_SHORT_BREAK_MS = 300;
export const SSML_LONG_BREAK_MS = 700;

/**
 * Edge Read Aloud rejects custom markup (`<break>`, extra tags) with websocket
 * 1007 "SSML is invalid". Microsoft only accepts the speak/voice/prosody
 * envelope it generates itself. Map Fish pause IR to punctuation the neural
 * will treat as a breath, not XML.
 */
export const EDGE_SHORT_PAUSE = " … ";
export const EDGE_LONG_PAUSE = "\n\n";

const SHORT_TAG = /^\[break\]$/i;
const LONG_TAG = /^\[long-break\]$/i;
const PAUSE_SPLIT_RE = /(\[(?:long-)?break\])/gi;

export function escapeSsmlText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");
}

/** Escape spoken text and replace Fish pause tags with Edge-safe breaths. */
export function fishPausesToEdgeProsodyText(script: string): string {
  return stripNonPauseFishCues(script)
    .split(PAUSE_SPLIT_RE)
    .map((part) => {
      if (SHORT_TAG.test(part)) return EDGE_SHORT_PAUSE;
      if (LONG_TAG.test(part)) return EDGE_LONG_PAUSE;
      return escapeSsmlText(part);
    })
    .join("");
}
