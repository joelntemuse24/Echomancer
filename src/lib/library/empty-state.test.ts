import { describe, expect, it } from "vitest";
import { libraryFolderShowsEmpty, libraryRootShowsEmptyCopy } from "./empty-state";

describe("library folder empty state", () => {
  it("does not call a folder empty while titles are loading or older pages remain", () => {
    expect(
      libraryFolderShowsEmpty({
        inFolder: true,
        visibleCount: 0,
        loading: true,
        hasOlder: false,
      })
    ).toBe(false);
    expect(
      libraryFolderShowsEmpty({
        inFolder: true,
        visibleCount: 0,
        loading: false,
        hasOlder: true,
      })
    ).toBe(false);
  });

  it("shows the empty folder copy only after the last page is loaded", () => {
    expect(
      libraryFolderShowsEmpty({
        inFolder: true,
        visibleCount: 0,
        loading: false,
        hasOlder: false,
      })
    ).toBe(true);
    expect(
      libraryFolderShowsEmpty({
        inFolder: true,
        visibleCount: 1,
        loading: false,
        hasOlder: false,
      })
    ).toBe(false);
  });

  it("keeps the root copy for unfiled titles that are still on a later page", () => {
    expect(
      libraryRootShowsEmptyCopy({
        inFolder: false,
        visibleCount: 0,
        jobCount: 3,
      })
    ).toBe(true);
    expect(
      libraryRootShowsEmptyCopy({
        inFolder: true,
        visibleCount: 0,
        jobCount: 0,
      })
    ).toBe(false);
  });
});
