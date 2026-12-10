/**
 * A clone is either inside the plan's allowance or paid for with a coin.
 * Two things must not happen: a person spending a coin while a free slot is
 * open, and a third clone on Standard with no coins behind it.
 */

import { describe, expect, it } from "vitest";
import { grantForClone, mayClone } from "@/lib/billing/clone-grant";
import { PLANS, clonesAvailable } from "@/lib/billing/plans";

describe("grantForClone", () => {
  it("uses the allowance before a coin", () => {
    const grant = grantForClone({ plan: PLANS.standard, ownedClones: 0, coins: 5 });
    expect(grant.allowed).toBe(true);
    expect(grant.costsCoin).toBe(false);
    expect(grant.coinsLeft).toBe(5);
  });

  it("charges a coin once the allowance is used", () => {
    const grant = grantForClone({ plan: PLANS.standard, ownedClones: 2, coins: 1 });
    expect(grant.allowed).toBe(true);
    expect(grant.costsCoin).toBe(true);
    expect(grant.coinsLeft).toBe(0);
  });

  it("refuses a clone with no allowance and no coins", () => {
    const grant = grantForClone({ plan: PLANS.standard, ownedClones: 2, coins: 0 });
    expect(grant.allowed).toBe(false);
    expect(grant.costsCoin).toBe(false);
    expect(grant.refusal).toMatchObject({
      code: "PLAN_CLONE_LIMIT",
      plan: "standard",
      limit: 2,
      owned: 2,
    });
    // The words name the plan so nobody has to decode a number.
    expect(grant.refusal?.message).toContain("Standard");
  });

  it("gives Premium twenty extra clones through its coins", () => {
    // Two included plus twenty coins.
    expect(clonesAvailable(PLANS.premium, 0, 20)).toBe(22);
    // 21 owned with 1 coin left is the last slot.
    expect(grantForClone({ plan: PLANS.premium, ownedClones: 21, coins: 1 }).allowed).toBe(true);
    // 21 owned with no coins is spent, because the two included are gone too.
    expect(grantForClone({ plan: PLANS.premium, ownedClones: 21, coins: 0 }).allowed).toBe(false);
    expect(grantForClone({ plan: PLANS.premium, ownedClones: 22, coins: 0 }).allowed).toBe(false);
  });

  it("never makes Go buy fewer clones than Standard", () => {
    const standardSecond = grantForClone({ plan: PLANS.standard, ownedClones: 1, coins: 0 });
    const goSecond = grantForClone({ plan: PLANS.go, ownedClones: 1, coins: 0 });
    expect(goSecond.allowed).toBe(standardSecond.allowed);
  });

  it("agrees with mayClone", () => {
    for (const plan of Object.values(PLANS)) {
      for (const owned of [0, 1, 2, 5]) {
        for (const coins of [0, 1, 20]) {
          expect(grantForClone({ plan, ownedClones: owned, coins }).allowed).toBe(
            mayClone({ plan, ownedClones: owned, coins })
          );
        }
      }
    }
  });
});
