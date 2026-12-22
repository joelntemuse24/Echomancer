import { describe, expect, it } from "vitest";
import {
  allIndexesReady,
  canPlayIndex,
  claimIndexSet,
  lowestUnclaimedAfter,
  lowestUnreadyIndex,
  nextClaimableIndex,
  nextPlayableIndex,
  orderedReadyIndexes,
  modalPinNeedsSynthesis,
  reopenFailedSegments,
  restoreModalStoredTakes,
  runIndexBoundFanout,
  runRollingIndexPool,
  sectionObjectName,
  upsertSegment,
} from "@/lib/tts/section-index";
import type { JobSegment } from "@/lib/tts/types";

function ready(index: number): JobSegment {
  return {
    index,
    path: `audiobooks/job/sections/${String(index).padStart(4, "0")}.mp3`,
    status: "ready",
  };
}

describe("claimIndexSet", () => {
  it("first claim takes the full fan-out starting at 0", () => {
    expect(
      claimIndexSet({ segments: [], total: 5, fanout: 3 })
    ).toEqual([0, 1, 2]);
    expect(
      claimIndexSet({ segments: [], total: 10, fanout: 4 })
    ).toEqual([0, 1, 2, 3]);
    expect(
      claimIndexSet({ segments: [], total: 10, fanout: 6 })
    ).toEqual([0, 1, 2, 3, 4, 5]);
    expect(
      claimIndexSet({ segments: [], total: 12, fanout: 12 })
    ).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(
      claimIndexSet({
        segments: [ready(0), ready(1), ready(2)],
        total: 5,
        fanout: 3,
      })
    ).toEqual([3, 4]);
  });

  it("reopens a permanently failed section as a hole retry and keeps ready audio", () => {
    const segments = [
      ready(0),
      { index: 1, path: "", status: "failed" as const, attempts: 3, error: "runtime" },
      { index: 2, path: "audiobooks/job/sections/0002.mp3", status: "ready" as const },
    ];
    const reopened = reopenFailedSegments(segments);
    expect(reopened[0]).toEqual(ready(0));
    expect(reopened[1]).toMatchObject({ index: 1, status: "retry", attempts: 0 });
    expect(reopened[1]?.error).toBeUndefined();
    expect(reopened[2]?.status).toBe("ready");
    expect(claimIndexSet({ segments: reopened, total: 4, fanout: 4 })).toEqual([1, 3]);
  });

  it("does not reclaim permanently failed indexes until they are retryable holes", () => {
    const segments = [
      ready(0),
      { index: 1, path: "", status: "failed" as const },
      ready(2),
    ];
    expect(claimIndexSet({ segments, total: 4, fanout: 4 })).toEqual([3]);
    expect(
      claimIndexSet({
        segments: [
          ready(0),
          { index: 1, path: "", status: "retry" as const },
          ready(2),
          ready(3),
        ],
        total: 4,
        fanout: 4,
      })
    ).toEqual([1]);
  });

  it("fills holes before advancing past next_section_index", () => {
    const segments = [ready(0), ready(1), ready(2), ready(3), ready(5)];
    expect(claimIndexSet({ segments, total: 10, fanout: 4 })).toEqual([
      4, 6, 7, 8,
    ]);
    expect(lowestUnreadyIndex(segments, 10)).toBe(4);
    expect(lowestUnclaimedAfter(segments, 10, [4, 6, 7, 8])).toBe(9);
  });
});

describe("playlist order", () => {
  it("will not play 0002 while 0001 is missing", () => {
    const segments = [ready(0), ready(2)];
    expect(canPlayIndex(segments, 0)).toBe(true);
    expect(canPlayIndex(segments, 1)).toBe(false);
    expect(canPlayIndex(segments, 2)).toBe(false);
  });
});

describe("index-bound fan-out", () => {
  it("runs more than eight indexes when the caller asks for that width", async () => {
    const indexes = Array.from({ length: 12 }, (_, index) => index);
    let peak = 0;
    let active = 0;
    const byIndex = await runIndexBoundFanout(
      indexes,
      async (index) => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 15));
        active -= 1;
        return index;
      },
      12
    );
    expect(peak).toBe(12);
    expect([...byIndex.keys()].sort((a, b) => a - b)).toEqual(indexes);
  });

  it("five dummy synths with random sleeps concat as 0,1,2,3,4", async () => {
    const delays = [40, 25, 10, 35, 5];
    const finishOrder: number[] = [];
    const byIndex = await runIndexBoundFanout(
      [0, 1, 2, 3, 4],
      async (index) => {
        await new Promise((r) => setTimeout(r, delays[index]));
        finishOrder.push(index);
        return `audio-${index}`;
      },
      5
    );

    expect(finishOrder).toHaveLength(5);
    expect(new Set(finishOrder).size).toBe(5);
    expect(finishOrder[0]).toBe(4);

    const segments: JobSegment[] = [];
    for (const [index, bytes] of byIndex) {
      expect(bytes).toBe(`audio-${index}`);
      expect(sectionObjectName(index, "mp3")).toBe(
        `sections/${String(index).padStart(4, "0")}.mp3`
      );
      segments.push(
        upsertSegment(segments, ready(index))[segments.length] ?? ready(index)
      );
    }
    const map = [0, 1, 2, 3, 4].map((i) => ready(i));
    expect(allIndexesReady(map, 5)).toBe(true);
    expect(orderedReadyIndexes(map, 5)).toEqual([0, 1, 2, 3, 4]);
  });

  it("refuses a concat transcript when an index is missing", () => {
    expect(() => orderedReadyIndexes([ready(0), ready(1), ready(3)], 4)).toThrow(
      /missing section/
    );
  });
});

describe("nextClaimableIndex", () => {
  it("claims the lowest retry before any later section", () => {
    const segments = [
      ready(0),
      { index: 1, path: "", status: "retry" as const },
      ready(2),
    ];
    expect(nextClaimableIndex(segments, 6, new Set())).toBe(1);
    expect(
      claimIndexSet({ segments, total: 6, fanout: 4 })
    ).toEqual([1, 3, 4, 5]);
    // Already claimed this tick, so the next unattempted index follows.
    expect(nextClaimableIndex(segments, 6, new Set([1]))).toBe(3);
    expect(nextClaimableIndex(segments, 6, new Set([1, 3, 4, 5]))).toBeNull();
  });

  it("never hands out ready or permanently failed indexes", () => {
    const segments = [
      ready(0),
      ready(1),
      { index: 2, path: "", status: "failed" as const },
    ];
    expect(nextClaimableIndex(segments, 3, new Set())).toBeNull();
  });
});

describe("runRollingIndexPool", () => {
  it("claims the next index as soon as a slot frees instead of one barrier", async () => {
    const finished: number[] = [];
    const slow: Array<() => void> = [];
    let started = 0;
    const pool = runRollingIndexPool({
      concurrency: 2,
      claimNext: async () => {
        if (started >= 4) return null;
        const index = started;
        started += 1;
        return index;
      },
      work: async (index) => {
        if (index === 0) {
          await new Promise<void>((resolve) => slow.push(resolve));
        }
        finished.push(index);
        return index;
      },
    });

    // Index 0 hangs, yet slots keep claiming and finishing 1..3 over it.
    for (let i = 0; i < 100 && finished.length < 3; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(finished).toEqual([1, 2, 3]);
    expect(started).toBe(4);

    for (const resolve of slow) resolve();
    const byIndex = await pool;
    expect(byIndex.get(0)).toBe(0);
    expect(finished).toEqual([1, 2, 3, 0]);
  });

  it("honors shouldStop before each claim and finishes the work in flight", async () => {
    const claims: number[] = [];
    const byIndex = await runRollingIndexPool({
      concurrency: 2,
      shouldStop: () => claims.length >= 1,
      claimNext: async () => {
        if (claims.length >= 4) return null;
        const index = claims.length;
        claims.push(index);
        return index;
      },
      work: async (index) => index,
    });
    expect(byIndex.size).toBe(1);
    expect(claims).toEqual([0]);
  });
});

/**
 * `job 1f0137a1` finished `ready` with section 2 missing and a warning, but the
 * player advanced only when *every* earlier index was ready. On a final book
 * that means playback stops at the last good section and waits forever for a
 * section that will never render — so the listener hears a hole either way, but
 * with this rule they lose the rest of the book too.
 */
describe("advancing past a permanent hole on a finished book", () => {
  it("skips an unavailable section once the book is final", () => {
    const segments = [ready(0), ready(1), ready(3), ready(4)];
    // While it could still render, order is preserved and 3 is not reachable.
    expect(nextPlayableIndex(segments, 1, { skipUnavailable: false })).toBeNull();
    // Once `ready`, 2 will never appear: 3 is the next thing to hear.
    expect(nextPlayableIndex(segments, 1, { skipUnavailable: true })).toBe(3);
  });

  it("still refuses to jump ahead while the book is unfinished", () => {
    // A section that is merely still rendering must not be skipped: jumping
    // past it would play the book out of order.
    const segments = [ready(0), ready(1), { ...ready(2), status: "retry" }, ready(3)];
    expect(nextPlayableIndex(segments, 1, { skipUnavailable: false })).toBeNull();
  });

  it("returns null at the end of a finished book", () => {
    const segments = [ready(0), ready(1)];
    expect(nextPlayableIndex(segments, 1, { skipUnavailable: true })).toBeNull();
  });

  it("returns the next index when nothing is missing", () => {
    const segments = [ready(0), ready(1), ready(2)];
    expect(nextPlayableIndex(segments, 0, { skipUnavailable: true })).toBe(1);
    expect(nextPlayableIndex(segments, 0, { skipUnavailable: false })).toBe(1);
  });
});

describe("removed modal pin stored takes", () => {
  it("does not need synthesis when a retry or failure still has its raw take", () => {
    const segments: JobSegment[] = [
      {
        index: 0,
        path: "",
        status: "retry",
        rawPath: "audiobooks/job/raw/0000.mp3",
      },
    ];
    expect(modalPinNeedsSynthesis(segments, 1)).toBe(false);
    expect(restoreModalStoredTakes(segments)).toEqual({
      changed: true,
      segments: [
        {
          index: 0,
          path: "",
          status: "mastering",
          rawPath: "audiobooks/job/raw/0000.mp3",
        },
      ],
    });
  });

  it("still needs synthesis when a failed section has no stored audio", () => {
    expect(
      modalPinNeedsSynthesis(
        [{ index: 0, path: "", status: "failed" }],
        1
      )
    ).toBe(true);
  });
});
