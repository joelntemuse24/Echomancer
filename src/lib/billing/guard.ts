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
function exhaustedRefusal(plan: Plan, usedHours: number, limit: number): PlanRefusal {
  return {
    message: `${plan.name} includes ${limit} hours a month and this month is used up. Upgrade to keep creating.`,
    code: "PLAN_HOURS_EXHAUSTED",
    plan: plan.id,
    limitHours: limit,
    usedHours: Number(usedHours.toFixed(2)),
  };
}

export function refusalForBook(input: {
  plan: Plan;
  usage: UsageThisMonth;
  charCount: number;
  /** False while extract has not stored a size yet. A 0-hour check must not admit a book once the month is full. */
  sizeKnown?: boolean;
}): PlanRefusal | null {
  const sizeKnown = input.sizeKnown ?? input.charCount > 0;
  if (!sizeKnown) {
    if (input.plan.monthlyHours == null) return null;
    if (input.usage.hours < input.plan.monthlyHours) return null;
    return exhaustedRefusal(input.plan, input.usage.hours, input.plan.monthlyHours);
  }
  const nextHours = audioHoursForChars(input.charCount);
  const refusal = hoursRefusal(input.plan, input.usage.hours, nextHours);
  if (!refusal) return null;
  return exhaustedRefusal(input.plan, refusal.used, refusal.limit);
}
