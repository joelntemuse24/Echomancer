/**
 * Whether this account may create one more cloned voice.
 *
 * A clone costs either the plan's allowance or one coin. The allowance goes
 * first, so a person does not spend a coin while a free slot is still open.
 *
 * The refusal is a value, not an exception, so the route decides the status
 * code and the caller can show the numbers.
 */

import {
  cloneRefusal,
  clonesAvailable,
  nextCloneCostsCoin,
  type Plan,
} from "@/lib/billing/plans";

export interface CloneGrant {
  allowed: boolean;
  /** True when this clone must be paid for with a coin. */
  costsCoin: boolean;
  /** Coins left after this clone, or now, when it is free. */
  coinsLeft: number;
  refusal: {
    message: string;
    code: "PLAN_CLONE_LIMIT";
    plan: string;
    limit: number;
    owned: number;
  } | null;
}

export function grantForClone(input: {
  plan: Plan;
  ownedClones: number;
  coins: number;
}): CloneGrant {
  const available = clonesAvailable(input.plan, input.ownedClones, input.coins);
  if (available <= 0) {
    return {
      allowed: false,
      costsCoin: false,
      coinsLeft: input.coins,
      refusal: {
        message: `${input.plan.name} includes ${input.plan.clonesMax} cloned voices. A coin buys another.`,
        code: "PLAN_CLONE_LIMIT",
        plan: input.plan.id,
        limit: input.plan.clonesMax,
        owned: input.ownedClones,
      },
    };
  }
  // Free while inside the allowance; after that, one coin per clone. Coins
  // already spent are not counted here, because the caller passes the balance.
  const costsCoin = nextCloneCostsCoin(input.plan, input.ownedClones);
  return {
    allowed: true,
    costsCoin,
    coinsLeft: costsCoin ? input.coins - 1 : input.coins,
    refusal: null,
  };
}

/** Kept for callers that only need the yes/no, not the price. */
export function mayClone(input: {
  plan: Plan;
  ownedClones: number;
  coins: number;
}): boolean {
  return cloneRefusal(input.plan, input.ownedClones, input.coins) === null;
}
