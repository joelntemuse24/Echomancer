/**
 * Paid tiers, modelled as data.
 *
 * Every enforcement point asks `resolvePlan` the same question, so a limit
 * cannot be remembered in one place and forgotten in another. The numbers
 * live in `PLANS`, not in conditionals, so changing the product is a row edit.
 */

export type PlanId = "standard" | "go" | "premium";

export interface Plan {
  id: PlanId;
  name: string;
  /** Generation hours included each month. `null` means no measured limit. */
  monthlyHours: number | null;
  /** Multi-reader Studio access. */
  studio: boolean;
}

export const PLANS: Record<PlanId, Plan> = {
  standard: {
    id: "standard",
    name: "Standard",
    monthlyHours: 25,
    studio: false,
  },
  go: {
    id: "go",
    name: "Go",
    monthlyHours: 120,
    studio: false,
  },
  premium: {
    id: "premium",
    name: "Premium",
    monthlyHours: null,
    studio: true,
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
}

export type LimitRefusal = { type: "hours"; limit: number; used: number };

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

/** Studio is the paid feature that is not measured in hours. */
export function studioAllowed(plan: Plan): boolean {
  return plan.studio;
}

/**
 * Whether a stored subscription status still entitles (or still owes a
 * renewal attempt). Terminal statuses — Dodo's cancelled, failed, expired,
 * plus the earlier provider's terminal values — are the only ones that do not.
 */
export function isLiveSubscriptionStatus(status: string | null | undefined): boolean {
  return Boolean(
    status &&
      ![
        "canceled",
        "incomplete_expired",
        "trial_ended",
        "ended",
        "cancelled",
        "failed",
        "expired",
      ].includes(status)
  );
}
