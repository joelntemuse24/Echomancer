import { afterEach, describe, expect, it, vi } from "vitest";
import { resetDatabase } from "@/test/harness";
import { holdProviderSlot } from "@/lib/tts/provider-slots";
import {
  beginSlotHold,
  beginSlotWait,
  fairClaimAllowed,
  resetSlotFairnessForTests,
} from "@/lib/tts/slot-fairness";

describe("provider slot fairness", () => {
  afterEach(() => {
    resetSlotFairnessForTests();
    vi.unstubAllGlobals();
  });

  it("gives a new job the next slot ahead of a big job's backlog", () => {
    const release: Array<() => void> = [];
    for (let i = 0; i < 4; i++) release.push(beginSlotHold("kokoro", "big-book"));
    const endWait = beginSlotWait("kokoro", "fresh-book");
    expect(fairClaimAllowed("kokoro", "big-book", 4, 4)).toBe(false);
    expect(fairClaimAllowed("kokoro", "fresh-book", 4, 0)).toBe(true);
    endWait();
    for (const done of release) done();
  });

  it("still lets the long book take a slot once the new book has started", () => {
    for (let i = 0; i < 4; i++) beginSlotHold("kokoro", "big-book")();
    beginSlotHold("kokoro", "fresh-book")();
    beginSlotHold("kokoro", "fresh-book")();
    const endWait = beginSlotWait("kokoro", "fresh-book");
    expect(fairClaimAllowed("kokoro", "big-book", 4, 0)).toBe(true);
    endWait();
  });

  it("keeps the new book's second slot when the backlog job holds none", () => {
    for (let i = 0; i < 4; i++) beginSlotHold("kokoro", "big-book")();
    beginSlotHold("kokoro", "fresh-book");
    beginSlotWait("kokoro", "big-book");
    beginSlotWait("kokoro", "fresh-book");
    expect(fairClaimAllowed("kokoro", "fresh-book", 4, 1)).toBe(true);
    expect(fairClaimAllowed("kokoro", "big-book", 4, 0)).toBe(false);
  });

  it("lets one job keep the whole cap", () => {
    const release = beginSlotHold("kokoro", "big-book");
    expect(fairClaimAllowed("kokoro", "big-book", 4, 4)).toBe(true);
    release();
  });

  it("acquires the free slot for the new job while the big job is waiting", async () => {
    await resetDatabase();
    const queue: Array<{ who: string; resume: () => void }> = [];
    const sleep = (who: string) => () =>
      new Promise<void>((resolve) => {
        queue.push({ who, resume: resolve });
      });

    const held = [];
    for (let i = 0; i < 4; i++) {
      const slot = await holdProviderSlot({
        provider: "kokoro",
        cap: 4,
        ownerToken: `big-${i}`,
        jobId: "big-book",
        ttlSeconds: 30,
        maxWaitMs: 0,
      });
      expect(slot).not.toBeNull();
      held.push(slot!);
    }

    const bigNext = holdProviderSlot(
      {
        provider: "kokoro",
        cap: 4,
        ownerToken: "big-next",
        jobId: "big-book",
        ttlSeconds: 30,
        maxWaitMs: 5_000,
      },
      undefined,
      sleep("big")
    );
    const fresh = holdProviderSlot(
      {
        provider: "kokoro",
        cap: 4,
        ownerToken: "fresh-0",
        jobId: "fresh-book",
        ttlSeconds: 30,
        maxWaitMs: 5_000,
      },
      undefined,
      sleep("fresh")
    );
    await vi.waitUntil(() => queue.length >= 2);

    await held[0]!.release();
    const bigSleep = queue.shift();
    expect(bigSleep?.who).toBe("big");
    bigSleep!.resume();
    await vi.waitUntil(() => queue.some((entry) => entry.who === "big"));

    const freshSleep = queue.find((entry) => entry.who === "fresh");
    freshSleep!.resume();
    const got = await Promise.race([
      fresh,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 500)),
    ]);
    expect(got).not.toBeNull();

    await got!.release();
    await held[1]!.release();
    for (const entry of queue.splice(0)) entry.resume();
    const bigGot = await Promise.race([
      bigNext,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 500)),
    ]);
    expect(bigGot).not.toBeNull();
    await bigGot!.release();
    for (const slot of held.slice(2)) await slot.release();
  });
});
