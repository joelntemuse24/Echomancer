/**
 * The stage a listener is told must match what the machine is doing.
 *
 * The failure this guards against is a book that says "Rendering" while the
 * only work left is ffmpeg, or "Joining" while a section is still being
 * mastered. Both make a long wait feel unexplained.
 */

import { describe, expect, it } from "vitest";
import { generationStage } from "@/lib/player/generation-stage";
import { STAGE } from "@/lib/ux-copy";

const base = { status: "processing", totalSections: 10 };

describe("generationStage", () => {
  it("reads the file before anything else", () => {
    expect(generationStage({ status: "waiting", totalSections: 10 })).toBe("reading");
    expect(generationStage({ ...base, waitingForText: true })).toBe("reading");
  });

  it("distinguishes queued from rendering", () => {
    expect(generationStage({ status: "queued", totalSections: 10 })).toBe("queued");
    // A claim has started, so it is rendering even though nothing is stored.
    expect(
      generationStage({ status: "queued", totalSections: 10, generationStartedAt: 1 })
    ).toBe("rendering");
  });

  it("says Mastering, not Rendering, when a section is in ffmpeg", () => {
    expect(
      generationStage({
        ...base,
        currentSection: 3,
        segments: [
          { index: 0, status: "ready", path: "a.mp3" },
          { index: 1, status: "ready", path: "b.mp3" },
          { index: 2, status: "mastering", path: "" },
        ],
      })
    ).toBe("mastering");
  });

  it("says Mastering even before any section has a path", () => {
    expect(
      generationStage({
        ...base,
        segments: [{ index: 0, status: "mastering", path: "" }],
      })
    ).toBe("mastering");
  });

  it("says Joining once every section is stored but the file is not", () => {
    const ready = Array.from({ length: 10 }, (_, index) => ({
      index,
      status: "ready",
      path: `${index}.mp3`,
    }));
    expect(generationStage({ ...base, segments: ready })).toBe("joining");
  });

  it("says Ready when the file exists", () => {
    expect(
      generationStage({ status: "ready", totalSections: 10, downloadPreparing: false })
    ).toBe("ready");
    expect(
      generationStage({ status: "ready", totalSections: 10, downloadPreparing: true })
    ).toBe("joining");
  });

  it("still says Rendering when the outline is unknown", () => {
    // No total means no honest percent, but the book is still being read
    // aloud, so the stage is Rendering rather than Queued.
    expect(generationStage({ status: "processing", totalSections: 0 })).toBe("rendering");
    expect(generationStage({ status: "queued", totalSections: 0 })).toBe("queued");
  });

  it("names every stage with one word", () => {
    for (const word of Object.values(STAGE)) {
      expect(word.trim()).not.toContain(" ");
    }
  });
});
