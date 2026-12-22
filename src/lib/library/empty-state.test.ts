import { describe, expect, it } from "vitest";
import {
  libraryFolderShowsEmpty,
  libraryRootShowsEmptyCopy,
  libraryRootShowsNoBooks,
} from "./empty-state";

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
        foldersReady: true,
        filedCount: 0,
        hasOlder: true,
      })
    ).toBe(true);
    expect(
      libraryRootShowsEmptyCopy({
        inFolder: true,
        visibleCount: 0,
        foldersReady: true,
        filedCount: 0,
        hasOlder: false,
      })
    ).toBe(false);
  });

  it("treats an all-filed library as folders, not an empty library", () => {
    expect(
      libraryRootShowsEmptyCopy({
        inFolder: false,
        visibleCount: 0,
        foldersReady: true,
        filedCount: 2,
        hasOlder: false,
      })
    ).toBe(true);
    expect(
      libraryRootShowsNoBooks({
        inFolder: false,
        unfiledCount: 0,
        loading: false,
        foldersReady: true,
        filedCount: 2,
      })
    ).toBe(false);
    expect(
      libraryRootShowsNoBooks({
        inFolder: false,
        unfiledCount: 0,
        loading: false,
        foldersReady: false,
        filedCount: 0,
      })
    ).toBe(false);
    expect(
      libraryRootShowsNoBooks({
        inFolder: false,
        unfiledCount: 0,
        loading: false,
        foldersReady: true,
        filedCount: 0,
      })
    ).toBe(true);
  });
});
