import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetDatabase } from "@/test/harness";
import { resetSlotFairnessForTests } from "@/lib/tts/slot-fairness";
import { holdProviderSlot } from "@/lib/tts/provider-slots";
import {
  CPU_MASTER_SLOT,
  masterSlotCap,
  noteCpuMasterWarm,
  resetCpuMasterWarmForTests,
  runWithMasterSlots,
} from "@/lib/cpu/master-slots";
import { availableParallelism } from "node:os";

describe("parallel section masters", () => {
  afterEach(async () => {
    delete process.env.CPU_MASTER_CONCURRENCY;
    delete process.env.CPU_RUNNER;
    resetCpuMasterWarmForTests();
    resetSlotFairnessForTests();
    await resetDatabase();
  });

  it("bounds Modal mastering dispatch to the host core count", () => {
    process.env.CPU_RUNNER = "modal";
    expect(masterSlotCap()).toBe(Math.max(1, availableParallelism()));
    expect(Number.isFinite(masterSlotCap())).toBe(true);
    process.env.CPU_MASTER_CONCURRENCY = "6";
    expect(masterSlotCap()).toBe(6);
  });

  it("masters one section at a time until a master has finished", async () => {
    const order: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const running = runWithMasterSlots(
      "cold",
      [0, 1],
      async (index) => {
        order.push(`start-${index}`);
        await gate;
        order.push(`end-${index}`);
      },
      4
    );
    await vi.waitFor(() => expect(order).toEqual(["start-0"]));
    expect(order).not.toContain("start-1");
    release();
    await running;
    expect(order).toContain("start-1");
  });

  it("starts a book's ready masters together and holds the rest at the cap", async () => {
    noteCpuMasterWarm();
    const order: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const running = runWithMasterSlots(
      "book",
      [0, 1, 2],
      async (index) => {
        order.push(`start-${index}`);
        if (index < 2) await gate;
        order.push(`end-${index}`);
      },
      2
    );
    await vi.waitFor(() =>
      expect(order.filter((entry) => entry.startsWith("start-"))).toEqual([
        "start-0",
        "start-1",
      ])
    );
    expect(order).not.toContain("start-2");
    release();
    await running;
    const beforeThird = order.slice(0, order.indexOf("start-2"));
    expect(beforeThird.some((entry) => entry.startsWith("end-"))).toBe(true);
    expect(order).toContain("end-2");
  });

  it("gives a new book's master the next free slot ahead of a backlog", async () => {
    noteCpuMasterWarm();
    let releaseBig: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseBig = resolve;
    });
    const started: string[] = [];
    const big = runWithMasterSlots(
      "big",
      [0, 1, 2],
      async (index) => {
        started.push(`big-${index}`);
        await gate;
      },
      2
    );
    await vi.waitFor(() =>
      expect(started.filter((entry) => entry.startsWith("big-"))).toHaveLength(2)
    );
    const fresh = runWithMasterSlots(
      "fresh",
      [0],
      async () => {
        started.push("fresh");
      },
      2
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(started).not.toContain("fresh");
    releaseBig();
    await fresh;
    await big;
    expect(started.indexOf("fresh")).toBeGreaterThanOrEqual(0);
    expect(started.indexOf("fresh")).toBeLessThan(started.indexOf("big-2"));
  });

  it("does not start more masters than the host cap", async () => {
    noteCpuMasterWarm();
    const started: number[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const indexes = Array.from({ length: 12 }, (_, index) => index);
    const running = runWithMasterSlots(
      "wide",
      indexes,
      async (index) => {
        started.push(index);
        await gate;
      },
      4
    );
    await vi.waitFor(() => expect(started).toHaveLength(4));
    expect(started).toHaveLength(4);
    release();
    await running;
    expect(started).toHaveLength(12);
  });

  it("does not start a master when the fleet cap is already taken", async () => {
    noteCpuMasterWarm();
    const held = await Promise.all(
      [0, 1].map(() =>
        holdProviderSlot({
          provider: CPU_MASTER_SLOT,
          cap: 2,
          ownerToken: randomUUID().replace(/-/g, ""),
          jobId: "big",
          ttlSeconds: 120,
          maxWaitMs: 0,
        })
      )
    );
    expect(held.every((slot) => slot !== null)).toBe(true);
    const started: number[] = [];
    const skipped = await runWithMasterSlots(
      "fresh",
      [0, 1],
      async (index) => {
        started.push(index);
      },
      2,
      0
    );
    expect(started).toEqual([]);
    expect([...skipped].sort()).toEqual([0, 1]);
    await Promise.all(held.map((slot) => slot?.release()));
  });
});
