import { describe, expect, it } from "vitest";
import {
  FISH_LONG_PAUSE,
  FISH_SHORT_PAUSE,
  toFishNarrationScript,
} from "./narration-script";
import {
  EDGE_LONG_PAUSE,
  EDGE_SHORT_PAUSE,
  escapeSsmlText,
  fishPausesToEdgeProsodyText,
} from "./ssml-pauses";

const ACADEMIC = [
  "Abstract",
  "The dominant sequence transduction models are based on complex recurrent or convolutional neural networks that include an encoder and a decoder. We propose a new simple network architecture, the Transformer, based solely on attention mechanisms, dispensing with recurrence and convolutions entirely.",
].join("\n\n");

describe("fishPausesToEdgeProsodyText", () => {
  it("turns Fish pause tags into Edge-safe text pauses, never <break> markup", () => {
    const body = fishPausesToEdgeProsodyText(
      `Hello ${FISH_SHORT_PAUSE} world\n${FISH_LONG_PAUSE}\nAgain.`
    );
    expect(body).toContain("Hello");
    expect(body).toContain("world");
    expect(body).toContain(EDGE_SHORT_PAUSE.trim());
    expect(body).toContain(EDGE_LONG_PAUSE);
    expect(body).not.toMatch(/<break\b/i);
    expect(body).not.toMatch(/\[(?:long-)?break\]/i);
  });

  it("still escapes spoken XML so Edge SSML stays well-formed", () => {
    const body = fishPausesToEdgeProsodyText(
      `Tom & Jerry <3 ${FISH_SHORT_PAUSE} next`
    );
    expect(body).toContain("Tom &amp; Jerry &lt;3");
    expect(body).not.toMatch(/<break\b/i);
    expect(escapeSsmlText(`a"b'`)).toBe("a&quot;b&apos;");
  });

  it("strips leftover emotion/tone cues so they are never spoken as words", () => {
    const src = `[calm] Hello ${FISH_SHORT_PAUSE} world [whispering]\n${FISH_LONG_PAUSE}\nagain.`;
    const edge = fishPausesToEdgeProsodyText(src);
    expect(edge).toContain("Hello");
    expect(edge).toContain(EDGE_SHORT_PAUSE.trim());
    expect(edge).not.toMatch(/\[[^\]]+\]/);
    expect(edge).not.toMatch(/<break\b/i);
    expect(edge).not.toMatch(/whispering|calm/i);
  });

  it("keeps the same sparse/normal placement as the Fish script", () => {
    const normal = toFishNarrationScript(ACADEMIC, { pauseStyle: "normal" });
    const sparse = toFishNarrationScript(ACADEMIC, { pauseStyle: "sparse" });
    expect(normal).toContain(FISH_SHORT_PAUSE);
    expect(sparse).not.toContain(FISH_SHORT_PAUSE);
    expect(fishPausesToEdgeProsodyText(normal)).toContain(EDGE_SHORT_PAUSE.trim());
    expect(fishPausesToEdgeProsodyText(sparse)).not.toContain(EDGE_SHORT_PAUSE.trim());
  });
});
