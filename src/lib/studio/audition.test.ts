import { describe, expect, it } from "vitest";
import { dbToGain } from "@/lib/studio/audition";

describe("dbToGain", () => {
  it("maps 0 dB to unity and clamps extreme values", () => {
    expect(dbToGain(0)).toBe(1);
    expect(dbToGain(-6)).toBeCloseTo(0.501, 2);
    expect(dbToGain(40)).toBe(4);
    expect(dbToGain(-80)).toBeCloseTo(0.0001, 6);
  });
});
