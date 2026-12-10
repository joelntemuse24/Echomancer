/**
 * The one place that decides whether an account may create another book.
 *
 * Kept out of the route so the order (refuse before insert) is a property of
 * a function a test can call, not of a long request handler.
 */

import {
  audioHoursForChars,
  hoursRefusal,
  type Plan,
  type UsageThisMonth,
} from "@/lib/billing/plans";

export interface PlanRefusal {
  message: string;
  code: "PLAN_HOURS_EXHAUSTED";
  plan: string;
  limitHours: number;
  usedHours: number;
}

/**
 * Null when the book fits. A refused request must be refused before the job
 * row exists, so an over-limit tap cannot leave a parked book behind.
 */
export function refusalForBook(input: {
  plan: Plan;
  usage: UsageThisMonth;
  charCount: number;
}): PlanRefusal | null {
  const nextHours = audioHoursForChars(input.charCount);
  const refusal = hoursRefusal(input.plan, input.usage.hours, nextHours);
  if (!refusal) return null;
  return {
    message: `${input.plan.name} includes ${refusal.limit} hours a month and this month is used up. Upgrade to keep creating.`,
    code: "PLAN_HOURS_EXHAUSTED",
    plan: input.plan.id,
    limitHours: refusal.limit,
    usedHours: Number(refusal.used.toFixed(2)),
  };
}
