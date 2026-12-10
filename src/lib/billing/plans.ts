/**
 * Paid tiers, modelled as data.
 *
 * Every enforcement point asks `resolvePlan` the same question, so a limit
 * cannot be remembered in one place and forgotten in another. The numbers
 * live in `PLANS`, not in conditionals, so changing the product is a row edit.
 *
 * Premium's coin grant is per month and buys a cloned voice. Go keeps the
 * Standard clone allowance plus coins, because the alternative reading (Go
 * unlimited, Premium twenty) would mean paying more buys fewer clones.
 */

export type PlanId = "standard" | "go" | "premium";

export interface Plan {
  id: PlanId;
  name: string;
  /** Generation hours included each month. `null` means no measured limit. */
  monthlyHours: number | null;
  /** Cloned voices included each month, beyond the coins below. */
  clonesMax: number;
  /** Coins granted on each renewal. One coin buys one cloned voice. */
  monthlyCoins: number;
  /** Multi-reader Studio access. */
  studio: boolean;
  priceEur: number | null;
  priceUsd: number | null;
}

export const PLANS: Record<PlanId, Plan> = {
  standard: {
    id: "standard",
    name: "Standard",
    monthlyHours: 25,
    clonesMax: 2,
    monthlyCoins: 0,
    studio: false,
    priceEur: null,
    priceUsd: null,
  },
  go: {
    id: "go",
    name: "Go",
    monthlyHours: 100,
    clonesMax: 2,
    monthlyCoins: 0,
    studio: false,
    priceEur: 8,
    priceUsd: 8,
  },
  premium: {
    id: "premium",
    name: "Premium",
    monthlyHours: null,
    clonesMax: 2,
    monthlyCoins: 20,
    studio: true,
    priceEur: 20,
    priceUsd: 20,
  },
};

/** A person with no row, or an expired one, is on Standard. */
export const DEFAULT_PLAN_ID: PlanId = "standard";

export interface PlanState {
  planId?: string | null;
  /** Unix seconds. A renewal in the future keeps the paid plan. */
  planRenewsAt?: number | null;
}

/**
 * The plan a person is actually entitled to right now.
 *
 * An expired paid plan falls back to Standard without deleting the row, so a
 * late renewal restores it and a lapsed one cannot keep premium features.
 */
export function resolvePlan(state: PlanState | null | undefined, now = Date.now()): Plan {
  if (!state?.planId) return PLANS[DEFAULT_PLAN_ID];
  const known = PLANS[state.planId as PlanId];
  if (!known) return PLANS[DEFAULT_PLAN_ID];
  if (known.id === DEFAULT_PLAN_ID) return known;
  const renewsAt = Number(state.planRenewsAt ?? 0);
  if (!(renewsAt > 0) || renewsAt * 1000 <= now) return PLANS[DEFAULT_PLAN_ID];
  return known;
}

/**
 * Hours a book consumes. Same constant the price estimator uses, so a quota
 * and an estimate never disagree about what an hour is.
 */
export const CHARS_PER_AUDIO_HOUR = 54_000;

export function audioHoursForChars(charCount: number): number {
  if (!Number.isFinite(charCount) || charCount <= 0) return 0;
  return charCount / CHARS_PER_AUDIO_HOUR;
}

export interface UsageThisMonth {
  hours: number;
  coinsSpent: number;
  coinsGranted: number;
}

export type LimitRefusal =
  | { type: "hours"; limit: number; used: number }
  | { type: "clones"; limit: number; used: number };

/**
 * Whether one more book fits this month's hours. `null` limit is unlimited.
 * The refusal names the plan and the numbers so the UI does not have to guess.
 */
export function hoursRefusal(
  plan: Plan,
  usedHours: number,
  nextBookHours: number
): LimitRefusal | null {
  if (plan.monthlyHours == null) return null;
  if (usedHours + nextBookHours <= plan.monthlyHours) return null;
  return { type: "hours", limit: plan.monthlyHours, used: usedHours };
}

/**
 * Clones available now.
 *
 * `coins` is the current balance, and a clone already made with a coin has
 * also reduced that balance. So the honest headroom is the plan's allowance
 * minus what is owned inside it, plus whatever coins are still unspent.
 */
export function clonesAvailable(plan: Plan, ownedClones: number, coins: number): number {
  const usedFromAllowance = Math.min(ownedClones, plan.clonesMax);
  const freeSlots = Math.max(0, plan.clonesMax - usedFromAllowance);
  return freeSlots + Math.max(0, coins);
}

/**
 * Whether the next clone is free or must be paid for with a coin. Past the
 * plan's own allowance, every clone costs a coin.
 */
export function nextCloneCostsCoin(plan: Plan, ownedClones: number): boolean {
  return ownedClones >= plan.clonesMax;
}

export function cloneRefusal(
  plan: Plan,
  ownedClones: number,
  coins: number
): LimitRefusal | null {
  if (clonesAvailable(plan, ownedClones, coins) > 0) return null;
  return { type: "clones", limit: plan.clonesMax, used: ownedClones };
}

/** Studio is the paid feature that is not measured in hours. */
export function studioAllowed(plan: Plan): boolean {
  return plan.studio;
}
