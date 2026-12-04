import { describe, expect, it, vi } from "vitest";
import { TakehomeWorkerLoop } from "@/worker/takehome-loop";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("TakehomeWorkerLoop", () => {
  it("redispatches queued cpu tasks on the drain", async () => {
    const redispatchCpuTasks = vi.fn(async () => 1);
    const loop = new TakehomeWorkerLoop({
      concurrency: 1,
      budgetMs: 1000,
      runner: {
        runUntilSettled: vi.fn(async () => ({ status: "ready" })),
        listDrainable: vi.fn(async () => []),
        releaseExpired: vi.fn(async () => 0),
        redispatchCpuTasks,
      },
      log: { info: () => {}, error: () => {} },
    });
    await loop.drain();
    expect(redispatchCpuTasks).toHaveBeenCalledTimes(1);
  });

  it("never runs the same job twice and caps concurrency", async () => {
    const started: string[] = [];
    const finished = new Set<string>();
    const gates = new Map<string, ReturnType<typeof deferred<{ status: string }>>>();
    const runner = {
      runUntilSettled: vi.fn(async (jobId: string) => {
        started.push(jobId);
        const gate = deferred<{ status: string }>();
        gates.set(jobId, gate);
        const result = await gate.promise;
        finished.add(jobId);
        return result;
      }),
      listDrainable: vi.fn(async () =>
        ["a", "b", "c"].filter((id) => !finished.has(id))
      ),
      releaseExpired: vi.fn(async () => 0),
    };
    const loop = new TakehomeWorkerLoop({
      concurrency: 2,
      budgetMs: 1000,
      runner,
      log: { info: () => {}, error: () => {} },
    });

    expect(loop.enqueue("a")).toBe(true);
    expect(loop.enqueue("a")).toBe(false);
    expect(loop.enqueue("b")).toBe(true);
    expect(loop.enqueue("c")).toBe(false);
    expect(loop.inflightCount).toBe(2);
    expect(started).toEqual(["a", "b"]);

    const drain = await loop.drain();
    expect(drain.started).toEqual([]);
    expect(runner.runUntilSettled).toHaveBeenCalledTimes(2);

    gates.get("a")!.resolve({ status: "ready" });
    await vi.waitFor(() => expect(loop.isInflight("c")).toBe(true));
    expect(started).toEqual(["a", "b", "c"]);

    loop.stop();
    gates.get("b")!.resolve({ status: "ready" });
    gates.get("c")!.resolve({ status: "cancelled" });
    await loop.waitIdle(1_000);
  });

  it("gives a deferred job one more run when drain overlaps it", async () => {
    const gate = deferred<void>();
    let calls = 0;
    const runner = {
      runUntilSettled: vi.fn(async () => {
        calls += 1;
        if (calls === 1) {
          await gate.promise;
          return { status: "deferred" };
        }
        return { status: "ready" };
      }),
      listDrainable: vi.fn(async () => (calls >= 2 ? [] : ["book"])),
      releaseExpired: vi.fn(async () => 0),
    };
    const loop = new TakehomeWorkerLoop({
      concurrency: 1,
      budgetMs: 500,
      runner,
      log: { info: () => {}, error: () => {} },
    });

    expect(loop.enqueue("book")).toBe(true);
    await vi.waitFor(() => expect(calls).toBe(1));
    const overlapped = await loop.drain();
    expect(overlapped.started).toEqual([]);
    expect(calls).toBe(1);

    gate.resolve();
    await vi.waitFor(() => expect(calls).toBe(2));
    loop.stop();
    await loop.waitIdle(1_000);
  });

  it("starts the next job after one yields its wave", async () => {
    const started: string[] = [];
    const runner = {
      runUntilSettled: vi.fn(async (jobId: string) => {
        started.push(jobId);
        return { status: "yielded" as const };
      }),
      listDrainable: vi.fn(async () => {
        if (started.includes("short")) return [];
        if (started.includes("long")) return ["short"];
        return ["long"];
      }),
      releaseExpired: vi.fn(async () => 0),
    };
    const loop = new TakehomeWorkerLoop({
      concurrency: 1,
      budgetMs: 500,
      runner,
      log: { info: () => {}, error: () => {} },
    });

    expect(loop.enqueue("long")).toBe(true);
    await vi.waitFor(() => expect(started).toEqual(["long", "short"]));
    loop.stop();
    await loop.waitIdle(1_000);
  });

  it("drain releases expired leases then starts queued ids", async () => {
    const runner = {
      runUntilSettled: vi.fn(async () => ({ status: "ready" })),
      listDrainable: vi.fn(async () => ["j1"]),
      releaseExpired: vi.fn(async () => 2),
    };
    const loop = new TakehomeWorkerLoop({
      concurrency: 1,
      budgetMs: 500,
      runner,
      log: { info: () => {}, error: () => {} },
    });
    const result = await loop.drain();
    expect(result.released).toBe(2);
    expect(result.started).toEqual(["j1"]);
    expect(runner.releaseExpired).toHaveBeenCalled();
    loop.stop();
    await loop.waitIdle(1_000);
  });

  it("does not start the same job twice when drain overlaps", async () => {
    const started: string[] = [];
    const gate = deferred<{ status: string }>();
    let releaseHold!: () => void;
    const holdRelease = new Promise<void>((res) => {
      releaseHold = res;
    });
    const runner = {
      runUntilSettled: vi.fn((jobId: string) => {
        started.push(jobId);
        return gate.promise;
      }),
      listDrainable: vi.fn(async () => ["only"]),
      releaseExpired: vi.fn(async () => {
        await holdRelease;
        return 0;
      }),
    };
    const loop = new TakehomeWorkerLoop({
      concurrency: 2,
      budgetMs: 500,
      runner,
      log: { info: () => {}, error: () => {} },
    });
    const first = loop.drain();
    const second = loop.drain();
    releaseHold();
    const [a, b] = await Promise.all([first, second]);
    expect(started).toEqual(["only"]);
    expect(a).toEqual(b);
    expect(a.started).toEqual(["only"]);
    loop.stop();
    gate.resolve({ status: "ready" });
    await loop.waitIdle(1_000);
  });

  it("keeps polling after a Turso 502 and does not hide a real bug", async () => {
    const gateway = Object.assign(new Error("Server returned HTTP status 502"), { status: 502 });
    const errors: unknown[] = [];
    let now = 1_000_000;
    let calls = 0;
    const runner = {
      runUntilSettled: vi.fn(async () => ({ status: "ready" })),
      listDrainable: vi.fn(async () => ["j1"]),
      releaseExpired: vi.fn(async () => {
        calls += 1;
        if (calls === 1) throw gateway;
        return 1;
      }),
    };
    const loop = new TakehomeWorkerLoop({
      concurrency: 1,
      budgetMs: 500,
      backoffMs: 5_000,
      now: () => now,
      runner,
      log: { info: () => {}, error: (...args) => errors.push(args[0]) },
    });

    const paused = await loop.drain();
    expect(paused).toEqual({ started: [], released: 0 });
    expect(errors).toEqual(["[takehome-worker] drain paused after a transient database error"]);
    expect(runner.runUntilSettled).not.toHaveBeenCalled();

    const held = await loop.drain();
    expect(held).toEqual({ started: [], released: 0 });
    expect(runner.releaseExpired).toHaveBeenCalledTimes(1);

    now += 5_000;
    const resumed = await loop.drain();
    expect(resumed.released).toBe(1);
    expect(resumed.started).toEqual(["j1"]);

    loop.stop();
    await loop.waitIdle(1_000);

    const broken = new TakehomeWorkerLoop({
      concurrency: 1,
      budgetMs: 500,
      runner: {
        runUntilSettled: async () => ({ status: "ready" }),
        listDrainable: async () => [],
        releaseExpired: async () => {
          throw new TypeError("releaseExpired is not a function");
        },
      },
      log: { info: () => {}, error: () => {} },
    });
    await expect(broken.drain()).rejects.toThrow(TypeError);
  });

  it("waits minutes on Turso BLOCKED instead of throwing", async () => {
    const blocked = Object.assign(
      new Error("BLOCKED: SQL read operations are forbidden"),
      { code: "BLOCKED" }
    );
    const wrapped = new Error("query failed");
    (wrapped as Error & { cause?: unknown }).cause = blocked;
    const errors: unknown[] = [];
    let now = 1_000_000;
    let calls = 0;
    const runner = {
      runUntilSettled: vi.fn(async () => ({ status: "ready" })),
      listDrainable: vi.fn(async () => ["j1"]),
      releaseExpired: vi.fn(async () => {
        calls += 1;
        if (calls === 1) throw wrapped;
        return 1;
      }),
    };
    const loop = new TakehomeWorkerLoop({
      concurrency: 1,
      budgetMs: 500,
      backoffMs: 5_000,
      quotaBackoffMs: 5 * 60_000,
      now: () => now,
      runner,
      log: { info: () => {}, error: (...args) => errors.push(args[0]) },
    });

    await expect(loop.drain()).resolves.toEqual({ started: [], released: 0 });
    expect(errors).toEqual([
      "[takehome-worker] Turso read quota is blocked; drain paused",
    ]);
    expect(runner.runUntilSettled).not.toHaveBeenCalled();

    now += 5_000;
    await loop.drain();
    expect(runner.releaseExpired).toHaveBeenCalledTimes(1);

    now += 5 * 60_000;
    const resumed = await loop.drain();
    expect(resumed.released).toBe(1);
    expect(resumed.started).toEqual(["j1"]);
    loop.stop();
    await loop.waitIdle(1_000);
  });

  it("waits out a bounded backoff before restarting a lease loser", async () => {
    let now = 1_000;
    let calls = 0;
    const runner = {
      runUntilSettled: vi.fn(async () => {
        calls += 1;
        if (calls > 25) return { status: "deferred" };
        return { status: "busy" };
      }),
      listDrainable: vi.fn(async () => ["book"]),
      releaseExpired: vi.fn(async () => 0),
    };
    const loop = new TakehomeWorkerLoop({
      concurrency: 1,
      budgetMs: 500,
      now: () => now,
      contentionBackoffMs: () => 1_000,
      runner,
      log: { info: () => {}, error: () => {} },
    });
    try {
      expect(loop.enqueue("book")).toBe(true);
      await vi.waitFor(() => expect(loop.inflightCount).toBe(0));
      expect(calls).toBe(1);
      await loop.drain();
      expect(calls).toBe(1);
      now += 1_000;
      await loop.drain();
      await vi.waitFor(() => expect(calls).toBe(2));
    } finally {
      loop.stop();
      await loop.waitIdle(1_000);
    }
  });

  it("drops an abandoned lease from inflight so the job can be reclaimed", async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    const signals: AbortSignal[] = [];
    let heldChecks = 0;
    const runner = {
      runUntilSettled: vi.fn(
        async (_jobId: string, _budget: number, signal?: AbortSignal) => {
          signals.push(signal!);
          if (signals.length === 1) {
            await first.promise;
            return { status: "abandoned" };
          }
          await second.promise;
          return { status: "ready" };
        }
      ),
      listDrainable: vi.fn(async () => ["book"]),
      releaseExpired: vi.fn(async () => 1),
      leaseHeld: vi.fn(async () => {
        heldChecks += 1;
        return heldChecks > 1;
      }),
    };
    const loop = new TakehomeWorkerLoop({
      concurrency: 1,
      budgetMs: 1_000,
      runner,
      log: { info: () => {}, error: () => {} },
    });
    expect(loop.enqueue("book")).toBe(true);
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    expect(loop.inflightCount).toBe(1);
    const drain = await loop.drain();
    expect(signals[0]!.aborted).toBe(true);
    expect(drain.started).toEqual(["book"]);
    expect(runner.runUntilSettled).toHaveBeenCalledTimes(2);
    expect(loop.inflightCount).toBe(1);
    expect(signals[1]!.aborted).toBe(false);
    first.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(loop.inflightCount).toBe(1);
    loop.stop();
    second.resolve();
    await loop.waitIdle(1_000);
    expect(loop.inflightCount).toBe(0);
  });
});
