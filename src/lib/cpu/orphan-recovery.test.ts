import { describe, expect, it } from "vitest";
import { jobMayHaveOrphanRawSections } from "./section-publish";

describe("jobMayHaveOrphanRawSections", () => {
  it("skips a brand-new book that has not packed", () => {
    expect(
      jobMayHaveOrphanRawSections({
        segments: [],
        totalSections: 0,
        nextSectionIndex: 0,
        firstSectionAt: null,
      })
    ).toBe(false);
  });

  it("recovers a resume after packing wrote total_sections", () => {
    expect(
      jobMayHaveOrphanRawSections({
        segments: [],
        totalSections: 2,
        nextSectionIndex: 0,
        firstSectionAt: null,
      })
    ).toBe(true);
  });

  it("recovers when a segment row or a later cursor already exists", () => {
    expect(
      jobMayHaveOrphanRawSections({
        segments: [{ index: 0 }],
        totalSections: 0,
        nextSectionIndex: 0,
        firstSectionAt: null,
      })
    ).toBe(true);
    expect(
      jobMayHaveOrphanRawSections({
        segments: [],
        totalSections: 0,
        nextSectionIndex: 1,
        firstSectionAt: null,
      })
    ).toBe(true);
    expect(
      jobMayHaveOrphanRawSections({
        segments: [],
        totalSections: 0,
        nextSectionIndex: 0,
        firstSectionAt: 1_700_000_000,
      })
    ).toBe(true);
  });
});
