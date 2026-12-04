import { describe, expect, it, vi } from "vitest";
import { chainOmniVoiceBatches, splitOmniVoicePending } from "@/lib/tts/omnivoice-dispatch";
import { LeaseLostError } from "@/lib/tts/process-job";

describe("OmniVoice cache split", () => {
  const hit = (index: number) => index === 0 || index === 1 || index === 5;

  it("keeps the cached prefix off the GPU and out of a later index", () => {
    expect(splitOmniVoicePending([0, 1, 2, 3, 4, 5], hit, 6)).toEqual({
      leading: [0, 1],
      misses: [2, 3, 4],
    });
  });

  it("sends section 0 alone when it is not cached", () => {
    expect(splitOmniVoicePending([0, 1, 2], () => false, 6)).toEqual({
      leading: [],
      misses: [0],
    });
  });

  it("publishes a fully cached book without a GPU call", () => {
    expect(splitOmniVoicePending([0, 1], () => true, 6)).toEqual({
      leading: [0, 1],
      misses: [],
    });
  });
});

describe("OmniVoice batch dispatch", () => {
  it("starts the next batch before publishing the one that just returned", async () => {
    const events: string[] = [];
    let remaining = 3;
    const result = await chainOmniVoiceBatches({
      stage: async () => {
        const batch = remaining;
        events.push(`stage-${batch}`);
        remaining -= 1;
        if (batch <= 0) return null;
        return { staged: [batch] };
      },
      staged: (value) => (value && "staged" in value ? value.staged : null),
      publish: async (indexes) => {
        events.push(`publish-${indexes.join(",")}`);
        await new Promise((resolve) => setTimeout(resolve, 15));
        events.push("publish-done");
      },
    });

    expect(result).toBeNull();
    expect(events.indexOf("stage-2")).toBeLessThan(events.indexOf("publish-3"));
    expect(events).toContain("publish-2");
    expect(events).toContain("publish-1");
    expect(events.indexOf("publish-2")).toBeLessThan(events.indexOf("stage-0"));
    expect(events).toContain("stage-1");
    expect(events).toContain("stage-0");
  });

  it("does not dispatch another batch when the first one fails", async () => {
    let calls = 0;
    const result = await chainOmniVoiceBatches({
      stage: async () => {
        calls += 1;
        return "park" as const;
      },
      staged: () => null,
      publish: async () => {
        throw new Error("publish should not run");
      },
    });
    expect(result).toBe("park");
    expect(calls).toBe(1);
  });

  it("does not start another batch after publish fails", async () => {
    let calls = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = chainOmniVoiceBatches({
      stage: async () => {
        calls += 1;
        if (calls === 1) return { staged: [0] };
        await gate;
        return { staged: [calls] };
      },
      staged: (value) =>
        value && typeof value === "object" && "staged" in value ? value.staged : null,
      publish: async () => {
        throw new Error("lease lost");
      },
    });
    const failed = expect(run).rejects.toThrow("lease lost");
    await vi.waitUntil(() => calls >= 2);
    release();
    await failed;
    expect(calls).toBe(2);
  });

  it("keeps the follow-up call off the sections this publish is mastering", async () => {
    const publishing = new Set<number>();
    const posted: number[][] = [];
    await chainOmniVoiceBatches({
      stage: async () => {
        const pending = [0, 1, 2, 3].filter((index) => !publishing.has(index));
        posted.push(pending);
        if (pending.length === 0) return null;
        return { staged: pending.slice(0, 2) };
      },
      staged: (value) =>
        value && typeof value === "object" && "staged" in value ? value.staged : null,
      reserve: (indexes) => {
        for (const index of indexes) publishing.add(index);
      },
      release: (indexes) => {
        for (const index of indexes) publishing.delete(index);
      },
      publish: async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      },
    });
    expect(posted[0]).toEqual([0, 1, 2, 3]);
    // The call that overlaps the first publish must not include those sections.
    expect(posted[1]).toEqual([2, 3]);
  });

  it("starts the next call when the body is in, before the stage returns", async () => {
    const events: string[] = [];
    let n = 0;
    await chainOmniVoiceBatches({
      stage: async (hooks) => {
        const id = n;
        n += 1;
        if (id > 1) return null;
        await Promise.resolve();
        hooks.onResponse(200, [id]);
        events.push(`body-${id}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
        events.push(`local-${id}`);
        return { staged: [id] };
      },
      staged: (value) =>
        value && typeof value === "object" && "staged" in value ? value.staged : null,
      publish: async () => undefined,
    });
    expect(events.indexOf("body-1")).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("body-1")).toBeLessThan(events.indexOf("local-0"));
  });

  it("keeps a follow-up lease loss on that job", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      let started = 0;
      let releaseParent: () => void = () => {};
      const parentGate = new Promise<void>((resolve) => {
        releaseParent = resolve;
      });
      const run = chainOmniVoiceBatches({
        stage: async (hooks) => {
          const id = started;
          started += 1;
          if (id === 0) {
            hooks.onResponse(200, [0]);
            await parentGate;
            return { staged: [0] };
          }
          throw new LeaseLostError("job-1");
        },
        staged: (value) =>
          value && typeof value === "object" && "staged" in value ? value.staged : null,
        publish: async () => undefined,
      });
      await vi.waitUntil(() => started >= 2);
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      releaseParent();
      await expect(run).rejects.toBeInstanceOf(LeaseLostError);
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("waits out a follow-up already started when the same sections come back", async () => {
    let calls = 0;
    const result = await chainOmniVoiceBatches({
      stage: async (hooks) => {
        const id = calls;
        calls += 1;
        if (id === 0) {
          hooks.onResponse(200, [0]);
          return { staged: [0] };
        }
        return { staged: [0] };
      },
      staged: (value) =>
        value && typeof value === "object" && "staged" in value ? value.staged : null,
      publish: async () => undefined,
    });
    expect(result).toEqual({ staged: [0] });
    expect(calls).toBe(2);
  });
});
