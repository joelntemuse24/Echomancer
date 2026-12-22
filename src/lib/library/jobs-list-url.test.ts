import { describe, expect, it } from "vitest";
import { libraryFolderScreenKey, libraryJobsListUrl } from "./jobs-list-url";

describe("libraryJobsListUrl", () => {
  it("asks the server for unfiled titles on the Library root", () => {
    expect(libraryJobsListUrl(null)).toBe("/api/jobs?folderId=unfiled");
    expect(libraryJobsListUrl(null, 2)).toBe("/api/jobs?folderId=unfiled&page=2");
  });

  it("pages inside one folder", () => {
    const folderId = "afb1ce6c-53e2-477e-9161-4e81bc303dcd";
    expect(libraryJobsListUrl(folderId)).toBe(`/api/jobs?folderId=${folderId}`);
    expect(libraryJobsListUrl(folderId, 3)).toBe(`/api/jobs?folderId=${folderId}&page=3`);
    expect(libraryFolderScreenKey(folderId)).toBe(`jobs:folder:${folderId}`);
  });
});
