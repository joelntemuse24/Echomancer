/**
 * A book over the month's allowance is refused before its row exists. That
 * order is what stops an over-limit tap from leaving a parked book a worker
 * then claims, so it is asserted rather than assumed.
 */

import { describe, expect, it } from "vitest";
import { refusalForBook } from "@/lib/billing/guard";
import { PLANS } from "@/lib/billing/plans";

const usage = (hours: number) => ({ hours });
const ONE_HOUR = 54_000;

describe("refusalForBook", () => {
  it("lets a Standard book in while the month has room", () => {
    expect(
      refusalForBook({ plan: PLANS.standard, usage: usage(24), charCount: ONE_HOUR })
    ).toBeNull();
  });

  it("refuses the book that would cross the limit", () => {
    const refused = refusalForBook({
      plan: PLANS.standard,
      usage: usage(24.9),
      charCount: ONE_HOUR,
    });
    expect(refused).toMatchObject({
      code: "PLAN_HOURS_EXHAUSTED",
      plan: "standard",
      limitHours: 25,
      usedHours: 24.9,
    });
    // The words name the plan, so nobody has to decode a limit.
    expect(refused?.message).toContain("Standard");
    expect(refused?.message).toContain("25 hours");
  });

  it("names Go's own limit, not Standard's", () => {
    const refused = refusalForBook({
      plan: PLANS.go,
      usage: usage(119.5),
      charCount: ONE_HOUR,
    });
    expect(refused?.limitHours).toBe(120);
    expect(refused?.message).toContain("Go");
  });

  it("never refuses Premium, which is not measured in hours", () => {
    expect(
      refusalForBook({ plan: PLANS.premium, usage: usage(10_000), charCount: ONE_HOUR })
    ).toBeNull();
  });

  it("counts a partly-used month against the next book, not a fresh start", () => {
    // Half an hour left does not admit a two-hour book.
    expect(
      refusalForBook({
        plan: PLANS.standard,
        usage: usage(24.5),
        charCount: ONE_HOUR * 2,
      })
    ).not.toBeNull();
  });

  it("refuses an unknown-size book once the month is already full", () => {
    const refused = refusalForBook({
      plan: PLANS.standard,
      usage: usage(25),
      charCount: 0,
      sizeKnown: false,
    });
    expect(refused).toMatchObject({
      code: "PLAN_HOURS_EXHAUSTED",
      limitHours: 25,
      usedHours: 25,
    });
  });

  it("lets an unknown-size book start while the month still has room", () => {
    expect(
      refusalForBook({
        plan: PLANS.standard,
        usage: usage(24.9),
        charCount: 0,
        sizeKnown: false,
      })
    ).toBeNull();
  });
});
