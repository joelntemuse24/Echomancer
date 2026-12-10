/**
 * Studio must be additive. A book with no assignment has to behave exactly
 * like today's single-voice flow, and a speaker convention that the source
 * does not use must silently degrade to chapter-level rather than guessing.
 */

import { describe, expect, it } from "vitest";
import {
  EMPTY_ASSIGNMENT,
  applyStudioAssignment,
  isEmptyAssignment,
  speakerAtLineStart,
  speakersInText,
  studioChapters,
  voiceForSection,
} from "@/lib/tts/studio";
import type { FrozenSection } from "@/lib/tts/types";

function section(index: number, chapterIndex: number, text: string): FrozenSection {
  return {
    index,
    text,
    chapterIndex,
    chapterTitle: `Chapter ${chapterIndex + 1}`,
    charStart: 0,
    charEnd: text.length,
  };
}

describe("speaker convention", () => {
  it("reads a named speaker at the start of a line", () => {
    expect(speakerAtLineStart("MARA: The road curved around the hill.")).toBe("MARA");
    expect(speakerAtLineStart("MRS. HALE: Come in, then.")).toBe("MRS. HALE");
  });

  it("ignores prose that merely has a colon", () => {
    expect(speakerAtLineStart("The sign read: no entry after dark.")).toBeNull();
    expect(speakerAtLineStart("She whispered quietly in the dark.")).toBeNull();
    expect(speakerAtLineStart("")).toBeNull();
  });

  it("collects every speaker once, in order", () => {
    const text = [
      "MARA: One.",
      "The rain fell.",
      "HALE: Two.",
      "MARA: Three.",
    ].join("\n");
    expect(speakersInText(text)).toEqual(["MARA", "HALE"]);
  });

  it("finds no speakers in a book written without the convention", () => {
    const text = "The road curved. Mara stopped and listened. There was no wind.";
    expect(speakersInText(text)).toEqual([]);
  });
});

describe("voiceForSection", () => {
  it("returns the book voice when nothing is assigned", () => {
    expect(
      voiceForSection({
        section: { chapterIndex: 0 },
        assignment: null,
        defaultVoiceId: "drew",
      })
    ).toBe("drew");
    expect(
      voiceForSection({
        section: { chapterIndex: 0 },
        assignment: EMPTY_ASSIGNMENT,
        defaultVoiceId: "drew",
      })
    ).toBe("drew");
  });

  it("prefers the speaker, then the chapter, then the book", () => {
    const assignment = {
      byChapter: { 1: "esther" },
      bySpeaker: { HALE: "george" },
    };
    expect(
      voiceForSection({ section: { chapterIndex: 1, speaker: "HALE" }, assignment, defaultVoiceId: "drew" })
    ).toBe("george");
    expect(
      voiceForSection({ section: { chapterIndex: 1, speaker: "MARA" }, assignment, defaultVoiceId: "drew" })
    ).toBe("esther");
    expect(
      voiceForSection({ section: { chapterIndex: 0, speaker: "MARA" }, assignment, defaultVoiceId: "drew" })
    ).toBe("drew");
  });
});

describe("applyStudioAssignment", () => {
  const sections = [section(0, 0, "MARA: One."), section(1, 1, "HALE: Two.")];

  it("leaves a single-voice book byte-identical", () => {
    expect(applyStudioAssignment({ sections, assignment: null, defaultVoiceId: "drew" }))
      .toBe(sections);
  });

  it("writes the voice and speaker onto each section", () => {
    const out = applyStudioAssignment({
      sections,
      assignment: { byChapter: {}, bySpeaker: { MARA: "esther", HALE: "george" } },
      defaultVoiceId: "drew",
    });
    expect(out.map((s) => s.voiceId)).toEqual(["esther", "george"]);
    expect(out.map((s) => s.speaker)).toEqual(["MARA", "HALE"]);
  });

  it("falls back to the chapter voice for unlisted speakers", () => {
    const out = applyStudioAssignment({
      sections,
      assignment: { byChapter: { 1: "walter" }, bySpeaker: { MARA: "esther" } },
      defaultVoiceId: "drew",
    });
    expect(out.map((s) => s.voiceId)).toEqual(["esther", "walter"]);
  });
});

describe("studioChapters", () => {
  it("lists chapters in order with their speakers and section counts", () => {
    const chapters = studioChapters({
      sections: [
        { chapterIndex: 0, chapterTitle: "One", speaker: "MARA" },
        { chapterIndex: 0, chapterTitle: "One", speaker: null },
        { chapterIndex: 1, chapterTitle: "Two", speaker: "HALE" },
      ],
    });
    expect(chapters).toEqual([
      { index: 0, title: "One", speakers: ["MARA"], sectionCount: 2 },
      { index: 1, title: "Two", speakers: ["HALE"], sectionCount: 1 },
    ]);
  });

  it("marks an empty assignment as empty", () => {
    expect(isEmptyAssignment(null)).toBe(true);
    expect(isEmptyAssignment(EMPTY_ASSIGNMENT)).toBe(true);
    expect(isEmptyAssignment({ byChapter: { 0: "drew" }, bySpeaker: {} })).toBe(false);
  });
});
