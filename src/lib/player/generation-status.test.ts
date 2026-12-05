import { describe, expect, it } from "vitest";
import { acceptJobPoll, commitUserStop, generationStatus } from "./generation-status";

describe("generationStatus", () => {
  it("uses reported activity instead of guessing from elapsed time", () => {
    const clone = { catalogVoiceId: "clone:voice", generationStartedAt: 1 };
    expect(generationStatus({ ...clone, status: "processing", waitingForText: true }).activity)
      .toBe("Reading your book");
    expect(generationStatus({ status: "queued", catalogVoiceId: "clone:voice" }).activity)
      .toBe("Waiting to start");
    expect(generationStatus({ ...clone, status: "queued" }).activity)
      .toBe("Preparing cloned narration");
    expect(generationStatus({ status: "processing" }).activity)
      .toBe("Making the audiobook");
    expect(generationStatus({ ...clone, status: "processing", segments: [{ status: "mastering" }] }).activity)
      .toBe("Mastering the audio");
    expect(generationStatus({ ...clone, status: "processing", firstSectionAt: 2, totalSections: 10 }).activity)
      .toBe("Rendering narration");
  });

  it("keeps progress and ETA out of the activity and gives download preparation priority", () => {
    const base = { status: "processing", totalSections: 8, etaState: "live" };
    const first = generationStatus({ ...base, currentSection: 2, etaLabel: "~5 min" });
    const next = generationStatus({ ...base, currentSection: 3, etaLabel: "~4 min" });
    expect(first.activity).toBe("Rendering narration");
    expect(next.activity).toBe(first.activity);
    expect(next.line).not.toBe(first.line);
    expect(generationStatus({ ...base, currentSection: 8 }).activity)
      .toBe("Ready to listen · Preparing download…");
    expect(generationStatus({ status: "ready", downloadPreparing: true }).activity)
      .toBe("Ready to listen · Preparing download…");
    for (const status of ["ready", "failed", "cancelled"]) {
      expect(generationStatus({ ...base, status, segments: [{ status: "mastering" }] }).activity)
        .toBeNull();
    }
  });

  it("does not describe streaming as whole-book narration", () => {
    const view = generationStatus({ status: "processing", jobKind: "stream", totalSections: 5 });
    expect(view.activity).toBeNull();
  });

  it("shows the ready section ratio beside a measured ETA", () => {
    const view = generationStatus({
      status: "processing",
      currentSection: 1,
      totalSections: 20,
      etaLabel: "under a minute",
      etaState: "live",
      segments: [
        { status: "ready", path: "audiobooks/j/sections/0000.mp3" },
        { status: "pending", path: "" },
      ],
    });
    expect(view.percent).toBe(5);
    expect(view.line).toBe("1 of 20 · 5% · under a minute left");
    expect(view.line).not.toContain("99%");
    expect(view.showStop).toBe(true);
    expect(view.phase).toBe("running");
  });

  it("says the book is finishing when every section is stored and the join is still running", () => {
    const view = generationStatus({
      status: "processing",
      currentSection: 1,
      totalSections: 1,
      etaLabel: "under a minute",
      etaState: "finalizing",
      segments: [{ status: "ready", path: "audiobooks/j/sections/0000.mp3" }],
    });
    expect(view.phase).toBe("finishing");
    expect(view.line).toBe("Ready to listen · Preparing download…");
    expect(view.meterLabel).toBe("Preparing download…");
    expect(view.line).not.toContain("99%");
    expect(view.showStop).toBe(true);
  });

  it("keeps phase copy separate from an old countdown", () => {
    const base = { totalSections: 80, currentSection: 0, etaLabel: "~22 min", etaState: "estimating" };
    expect(generationStatus({ ...base, status: "waiting" }).line).toBe("Reading your book");
    expect(generationStatus({ ...base, status: "queued" }).line).toBe("Waiting to start");
    expect(generationStatus({ ...base, status: "processing" }).line).toBe("Making the audiobook");
    expect(generationStatus({ ...base, status: "processing", currentSection: 16 }).line).toBe("16 of 80 · 20%");
  });

  it("says a sections-only ready book is listenable while its download is being prepared", () => {
    expect(generationStatus({ status: "ready", downloadPreparing: true })).toMatchObject({
      phase: "ready", line: "Ready to listen · Preparing download…", showStop: false,
    });
  });

  it("counts every stored section while a hole still blocks the prefix", () => {
    const segments = [
      { index: 0, status: "ready", path: "audiobooks/j/sections/0000.mp3" },
      { index: 1, status: "ready", path: "audiobooks/j/sections/0001.mp3" },
      { index: 2, status: "retry", path: "" },
      { index: 3, status: "ready", path: "audiobooks/j/sections/0003.mp3" },
    ];
    const view = generationStatus({
      status: "processing",
      currentSection: 3,
      totalSections: 120,
      etaLabel: "~40 min",
      etaState: "live",
      segments,
    });
    expect(view.line).toBe("3 of 120 · 3% · ~40 min left");
    expect(view.percent).toBe(3);

    const opening = generationStatus({
      status: "processing",
      currentSection: 3,
      totalSections: 74,
      etaLabel: "~8 min",
      etaState: "live",
      segments: [{ index: 3, status: "ready", path: "audiobooks/j/sections/0003.mp3" }],
    });
    expect(opening.line).toBe("1 of 74 · 1% · ~8 min left");
  });

  it("hides Stop on a terminal book and says Stopped after cancel", () => {
    for (const status of ["ready", "failed", "cancelled"] as const) {
      const view = generationStatus({ status, totalSections: 8, currentSection: 3 });
      expect(view.showStop).toBe(false);
    }
    const stopped = generationStatus({
      status: "cancelled",
      totalSections: 8,
      currentSection: 3,
      segments: [{ status: "ready", path: "audiobooks/j/sections/0000.mp3" }],
    });
    expect(stopped.phase).toBe("stopped");
    expect(stopped.line).toBe("Stopped");
    expect(stopped.showStop).toBe(false);
  });
});

describe("acceptJobPoll", () => {
  it("drops a stale generating body after the page has already stopped the book", () => {
    expect(acceptJobPoll("cancelled", "processing")).toBe(false);
    expect(acceptJobPoll("ready", "queued")).toBe(false);
    expect(acceptJobPoll("failed", "waiting")).toBe(false);
    expect(acceptJobPoll("cancelled", "cancelled")).toBe(true);
    expect(acceptJobPoll("processing", "cancelled")).toBe(true);
    expect(acceptJobPoll(null, "processing")).toBe(true);
  });

  it("writes the cancelled job onto the poll ref before the next paint", () => {
    const holder = {
      current: {
        status: "processing",
        error_message: null as string | null,
        current_section: 1,
      },
    };
    const next = commitUserStop(holder, holder.current);
    expect(holder.current).toBe(next);
    expect(holder.current.status).toBe("cancelled");
    expect(holder.current.error_message).toBe("Cancelled by user");
    expect(holder.current.current_section).toBe(1);
    expect(acceptJobPoll(holder.current.status, "processing")).toBe(false);
    expect(acceptJobPoll(holder.current.status, "queued")).toBe(false);
  });
});
