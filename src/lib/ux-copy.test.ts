import { describe, expect, it } from "vitest";
import { libraryStatus, NAV, playerStatusLine, voiceEngineStarting, WAIT } from "./ux-copy";

describe("voiceEngineStarting", () => {
  it("is the clone book before the first section", () => {
    expect(
      voiceEngineStarting({
        catalog_voice_id: "clone:abc",
        status: "processing",
        progress: 0,
      } as never)
    ).toBe(true);
  });

  it("distinguishes a new queued clone from a claimed clone parked before first audio", () => {
    const queued = { catalog_voice_id: "clone:abc", status: "queued" };
    expect(voiceEngineStarting(queued)).toBe(false);
    expect(voiceEngineStarting({ ...queued, generation_started_at: 1 })).toBe(true);
  });

  it("is not extract, a stock voice, or a book that already has audio", () => {
    expect(
      voiceEngineStarting({
        catalog_voice_id: "clone:abc",
        status: "waiting",
        waiting_for_text: true,
      })
    ).toBe(false);
    expect(
      voiceEngineStarting({
        catalog_voice_id: "standard",
        status: "processing",
      })
    ).toBe(false);
    expect(
      voiceEngineStarting({
        catalog_voice_id: "clone:abc",
        status: "processing",
        first_section_at: 1,
      })
    ).toBe(false);
    expect(
      voiceEngineStarting({
        catalog_voice_id: "clone:abc",
        status: "queued",
        segments: [{ path: "audiobooks/j/sections/0000.mp3", status: "ready" }],
      })
    ).toBe(false);
  });
});

describe("playerStatusLine", () => {
  it("uses the clone engine line on the main player and in focus", () => {
    const job = { catalog_voice_id: "clone:abc", status: "processing" };
    const line = playerStatusLine(job, "0 of 24 · 0% · Estimating…");
    expect(line).toBe(WAIT.startingEngine[0]);
    expect(line).toBe("Starting the clone voice…");
  });

  it("uses the narration line once the clone has a section, and for a stopped book", () => {
    expect(
      playerStatusLine(
        { catalog_voice_id: "clone:abc", status: "processing", first_section_at: 1 },
        "1 of 20 · 5% · under a minute left"
      )
    ).toBe("1 of 20 · 5% · under a minute left");
    expect(
      playerStatusLine({ catalog_voice_id: "drew", status: "cancelled" }, "Stopped")
    ).toBe("Stopped");
  });
});

describe("voice and new-book labels", () => {
  it("names the header plus", () => {
    expect(NAV.newBook).toBe("New book");
  });
});

describe("libraryStatus", () => {
  it("says Stopped for a book the listener stopped", () => {
    expect(libraryStatus({ status: "cancelled" })).toEqual({
      id: "cancelled",
      label: "Stopped",
    });
    expect(libraryStatus({ status: "failed" }).label).toBe("Failed");
  });

  it("says Ready to play when a generating book already has a stored section", () => {
    expect(
      libraryStatus({ status: "processing", current_section: 1 }).id
    ).toBe("ready_to_play");
  });
});
