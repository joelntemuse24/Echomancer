import { describe, expect, it } from "vitest";
import { shouldFetchLivePlaylist } from "./live-attach-gate";

describe("shouldFetchLivePlaylist", () => {
  it("does not fetch live.m3u8 before a section is playable", () => {
    expect(
      shouldFetchLivePlaylist({ hasPlayableAudio: false, attached: false })
    ).toBe(false);
  });

  it("fetches once a section path exists", () => {
    expect(
      shouldFetchLivePlaylist({ hasPlayableAudio: true, attached: false })
    ).toBe(true);
  });

  it("keeps fetching an already attached session", () => {
    expect(
      shouldFetchLivePlaylist({ hasPlayableAudio: false, attached: true })
    ).toBe(true);
  });
});
