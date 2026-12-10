/**
 * A quota that disagrees with the price of the book, or a lapsed subscription
 * that keeps premium features, is a billing bug a listener feels. These pin
 * the arithmetic and the expiry rule.
 */

import { describe, expect, it } from "vitest";
import {
  CHARS_PER_AUDIO_HOUR,
  PLANS,
  audioHoursForChars,
  cloneRefusal,
  clonesAvailable,
  hoursRefusal,
  resolvePlan,
  studioAllowed,
} from "@/lib/billing/plans";

const NOW = 1_700_000_000_000;

describe("resolvePlan", () => {
  it("is Standard with no row and with an unknown plan", () => {
    expect(resolvePlan(null, NOW).id).toBe("standard");
    expect(resolvePlan({}, NOW).id).toBe("standard");
    expect(resolvePlan({ planId: "platinum" }, NOW).id).toBe("standard");
  });

  it("grants a paid plan while the renewal is in the future", () => {
    const renewsAt = Math.floor(NOW / 1000) + 3600;
    expect(resolvePlan({ planId: "premium", planRenewsAt: renewsAt }, NOW).id).toBe("premium");
    expect(resolvePlan({ planId: "go", planRenewsAt: renewsAt }, NOW).id).toBe("go");
  });

  it("falls back to Standard once the renewal has passed", () => {
    const renewsAt = Math.floor(NOW / 1000) - 1;
    expect(resolvePlan({ planId: "premium", planRenewsAt: renewsAt }, NOW).id).toBe("standard");
  });

  it("treats a paid plan with no renewal date as lapsed", () => {
    // A row without a date cannot be trusted to still be paid for.
    expect(resolvePlan({ planId: "premium" }, NOW).id).toBe("standard");
  });

  it("keeps Standard at Standard whatever the renewal says", () => {
    expect(resolvePlan({ planId: "standard", planRenewsAt: 1 }, NOW).id).toBe("standard");
  });
});

describe("hours", () => {
  it("counts an hour the same way the price estimator does", () => {
    expect(audioHoursForChars(CHARS_PER_AUDIO_HOUR)).toBe(1);
    expect(audioHoursForChars(0)).toBe(0);
    expect(audioHoursForChars(-5)).toBe(0);
    expect(audioHoursForChars(Number.NaN)).toBe(0);
  });

  it("lets a Standard book in under the limit and refuses one over it", () => {
    const plan = PLANS.standard;
    expect(hoursRefusal(plan, 24.9, 0.05)).toBeNull();
    const refused = hoursRefusal(plan, 24.9, 1);
    expect(refused).toEqual({ type: "hours", limit: 25, used: 24.9 });
  });

  it("never measures Premium", () => {
    expect(PLANS.premium.monthlyHours).toBeNull();
    expect(hoursRefusal(PLANS.premium, 10_000, 500)).toBeNull();
  });
});

describe("clones and coins", () => {
  it("spends the plan allowance before coins", () => {
    const plan = PLANS.premium;
    // Nothing owned yet: two free slots plus twenty coins.
    expect(clonesAvailable(plan, 0, 20)).toBe(22);
    // Allowance used: the free slots are gone, so only the coins remain.
    expect(clonesAvailable(plan, 2, 20)).toBe(20);
    // Everything spent.
    expect(clonesAvailable(plan, 22, 0)).toBe(0);
  });

  it("refuses a clone only when the allowance and the coins are both gone", () => {
    const plan = PLANS.standard;
    expect(cloneRefusal(plan, 1, 0)).toBeNull();
    expect(cloneRefusal(plan, 2, 0)).toEqual({ type: "clones", limit: 2, used: 2 });
    // A coin buys the third clone.
    expect(cloneRefusal(plan, 2, 1)).toBeNull();
  });

  it("gives Go no more clones than Standard, so paying more never buys less", () => {
    expect(PLANS.go.clonesMax).toBe(PLANS.standard.clonesMax);
    expect(PLANS.go.monthlyCoins).toBe(0);
    expect(PLANS.premium.monthlyCoins).toBeGreaterThan(0);
  });

  it("keeps Studio on Premium only", () => {
    expect(studioAllowed(PLANS.premium)).toBe(true);
    expect(studioAllowed(PLANS.go)).toBe(false);
    expect(studioAllowed(PLANS.standard)).toBe(false);
  });
});
