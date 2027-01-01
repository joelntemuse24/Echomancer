import type { PaidPlanId } from "@/lib/billing/stripe";

export type DisplayPrice = { amount: string; interval: string };

const LOCAL_PRICES: Record<PaidPlanId, DisplayPrice> = {
  go: { amount: "€8", interval: "per month" },
  premium: { amount: "€16", interval: "per month" },
};

export async function displayPriceForPlan(plan: PaidPlanId): Promise<DisplayPrice | null> {
  return LOCAL_PRICES[plan];
}
