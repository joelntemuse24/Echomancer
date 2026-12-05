import { describe, expect, it } from "vitest";
import { smoothedLabelFor, type EtaPrevMap } from "./use-smoothed-eta";

const estimate = { id: "j", eta_seconds: 10, eta_state: "live", last_section_at: 100 };

describe("smoothedLabelFor", () => {
  it("withdraws an exhausted estimate until the job publishes more audio", () => {
    const previous: EtaPrevMap = new Map();
    expect(smoothedLabelFor(previous, estimate, 100)).toBe("under a minute");
    expect(smoothedLabelFor(previous, estimate, 110)).toBeNull();
    expect(smoothedLabelFor(previous, { ...estimate, last_section_at: 111 }, 111)).toBe("under a minute");
  });

  it("discards the smoothing anchor when the server withdraws a countdown", () => {
    const previous: EtaPrevMap = new Map();
    smoothedLabelFor(previous, estimate, 100);
    expect(smoothedLabelFor(previous, { ...estimate, eta_state: "estimating", eta_label: "~22 min" }, 104)).toBeNull();
    expect(previous.has(estimate.id)).toBe(false);
  });
});
