import { describe, expect, it } from "vitest";
import { indexesForScope, previewRerenderCount } from "@/lib/tts/studio-plan";
import type { FrozenSection } from "@/lib/tts/types";

function section(
  index: number,
  chapterIndex: number,
  speaker?: string
): FrozenSection {
  return {
    index,
    text: `Section ${index}`,
    chapterIndex,
    chapterTitle: `Chapter ${chapterIndex + 1}`,
    charStart: 0,
    charEnd: 10,
    speaker,
  };
}

const sections = [
  section(0, 0, "Mara"),
  section(1, 0, "Hale"),
  section(2, 1, "Mara"),
];

describe("studio apply scopes", () => {
  it("selects one section, one chapter, one speaker, or the whole book", () => {
    expect(indexesForScope({ sections, scope: "section", sectionIndex: 1 })).toEqual([1]);
    expect(indexesForScope({ sections, scope: "chapter", chapterIndex: 0 })).toEqual([0, 1]);
    expect(indexesForScope({ sections, scope: "speaker", speaker: "Mara" })).toEqual([0, 2]);
    expect(
      indexesForScope({
        sections: [
          {
            ...section(0, 0),
            text: `"Stay here," said Mara.`,
          },
        ],
        scope: "speaker",
        speaker: "Mara",
      })
    ).toEqual([0]);
    expect(indexesForScope({ sections, scope: "all" })).toEqual([0, 1, 2]);
  });

  it("counts only sections whose voice or speed actually changes", () => {
    const preview = previewRerenderCount({
      sections,
      assignment: { byChapter: {}, bySpeaker: {} },
      overrides: new Map(),
      defaultVoiceId: "drew",
      nextAssignment: { byChapter: { 0: "heart" }, bySpeaker: {} },
      nextOverrides: new Map(),
    });
    expect(preview.count).toBe(2);
    expect(preview.indexes).toEqual([0, 1]);
  });

  it("treats a missing speed and 1 as the same pace", () => {
    const preview = previewRerenderCount({
      sections,
      assignment: { byChapter: {}, bySpeaker: {} },
      overrides: new Map(),
      defaultVoiceId: "drew",
      nextAssignment: { byChapter: {}, bySpeaker: {} },
      nextOverrides: new Map([
        [
          0,
          {
            jobId: "book",
            sectionIndex: 0,
            voiceId: null,
            speaker: null,
            preDelayMs: 800,
            speed: 1,
            volumeDb: -2,
            textOverride: null,
            selectedTakeId: null,
          },
        ],
      ]),
    });
    expect(preview.count).toBe(0);
    expect(preview.indexes).toEqual([]);
  });
});
