import type Stripe from "stripe";
import { priceIdForPlan, stripeClient, type PaidPlanId } from "@/lib/billing/stripe";
import { AppError } from "@/lib/errors";

export type DisplayPrice = { amount: string; interval: string };

const LOCAL_PRICES: Record<PaidPlanId, DisplayPrice> = {
  go: { amount: "€8", interval: "per month" },
  premium: { amount: "€16", interval: "per month" },
};

const ZERO_DECIMAL = new Set([
  "BIF", "CLP", "DJF", "GNF", "JPY", "KMF", "KRW", "MGA",
  "PYG", "RWF", "VND", "VUV", "XAF", "XOF", "XPF",
]);

function formatPrice(price: Stripe.Price): DisplayPrice | null {
  const { recurring } = price;
  const minorAmount = price.unit_amount_decimal ?? price.unit_amount;
  if (!price.active || price.type !== "recurring" || !recurring ||
      price.billing_scheme !== "per_unit" || recurring.usage_type !== "licensed" ||
      price.transform_quantity || minorAmount == null) return null;

  const minor = Number(minorAmount);
  if (!Number.isFinite(minor) || minor < 0) return null;
  const currency = price.currency.toUpperCase();
  // Stripe uses two-decimal charge amounts for ISK and UGX despite ISO's zero decimals.
  const digits = ZERO_DECIMAL.has(currency) ? 0 : ["BHD", "JOD", "KWD", "OMR", "TND"].includes(currency) ? 3 : 2;
  const divisor = 10 ** digits;
  const fraction = String(minorAmount).split(".")[1]?.replace(/0+$/, "").length ?? 0;
  const formatter = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    minimumFractionDigits: minor % divisor === 0 ? 0 : digits,
    maximumFractionDigits: digits + fraction,
  });
  const { interval, interval_count: count } = recurring;
  return {
    amount: formatter.format(minor / divisor),
    interval: count === 1 ? `per ${interval}` : `every ${count} ${interval}s`,
  };
}

export async function displayPriceForPlan(plan: PaidPlanId): Promise<DisplayPrice | null> {
  let stripe: Stripe;
  let priceId: string;
  try {
    priceId = priceIdForPlan(plan);
    stripe = stripeClient();
  } catch (error) {
    return error instanceof AppError && error.code === "STRIPE_NOT_CONFIGURED"
      ? LOCAL_PRICES[plan]
      : null;
  }
  try {
    return formatPrice(await stripe.prices.retrieve(priceId));
  } catch {
    return null;
  }
}
