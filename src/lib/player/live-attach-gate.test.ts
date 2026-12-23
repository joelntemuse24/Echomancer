import { describe, expect, it } from "vitest";
import { shouldFetchLivePlaylist } from "./live-attach-gate";

describe("shouldFetchLivePlaylist", () => {
  it("does not fetch live.m3u8 before section 0 is playable", () => {
    expect(
      shouldFetchLivePlaylist({ section0Ready: false, attached: false })
    ).toBe(false);
  });

  it("fetches once section 0 has a path", () => {
    expect(
      shouldFetchLivePlaylist({ section0Ready: true, attached: false })
    ).toBe(true);
  });

  it("keeps fetching an already attached session", () => {
    expect(
      shouldFetchLivePlaylist({ section0Ready: false, attached: true })
    ).toBe(true);
  });
});
