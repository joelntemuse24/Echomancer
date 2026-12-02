import { describe, expect, it } from "vitest";
import { chainOmniVoiceBatches } from "@/lib/tts/omnivoice-dispatch";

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
});
