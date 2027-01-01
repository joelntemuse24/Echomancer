/**
 * The Stripe client and the two price ids.
 *
 * Configuration is read at call time, not import time, so a test can set a
 * key after the module is loaded and a missing key is a 503 at the route
 * rather than a crash during a build.
 */

import Stripe from "stripe";
import { AppError } from "@/lib/errors";

export type PaidPlanId = "go" | "premium";

export const PAID_PLAN_IDS: PaidPlanId[] = ["go", "premium"];

const PRICE_ENV: Record<PaidPlanId, string> = {
  go: "STRIPE_PRICE_GO",
  premium: "STRIPE_PRICE_PREMIUM",
};

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new AppError(
      "STRIPE_NOT_CONFIGURED",
      "Billing isn't available right now.",
      503
    );
  }
  return value;
}

let client: Stripe | null = null;
let clientKey: string | null = null;

/** One client per secret key, so a test that swaps keys is not reused. */
export function stripeClient(): Stripe {
  const key = required("STRIPE_SECRET_KEY");
  if (!client || clientKey !== key) {
    client = new Stripe(key);
    clientKey = key;
  }
  return client;
}

export function billingReturnOrigin(): string {
  const configured = process.env.AUTH_URL?.trim() || process.env.NEXT_PUBLIC_APP_URL?.trim();
  if (configured) {
    try {
      const url = new URL(configured);
      if (url.protocol === "https:" || url.protocol === "http:") return url.origin;
    } catch {
      // Fail closed when a deployment supplies an invalid origin.
    }
  } else if (process.env.NODE_ENV !== "production") {
    return "http://localhost:3000";
  }
  throw new AppError("BILLING_ORIGIN_NOT_CONFIGURED", "Billing isn't available right now.", 503);
}

export function stripeLivemode(): boolean {
  return /^(sk|rk)_live_/.test(required("STRIPE_SECRET_KEY"));
}

export function priceIdForPlan(plan: PaidPlanId): string {
  return required(PRICE_ENV[plan]);
}

export async function liveBillingSubscription(customer: string, stripe = stripeClient()): Promise<Stripe.Subscription | null> {
  for await (const subscription of stripe.subscriptions.list({ customer, status: "all" })) {
    if (!["canceled", "incomplete_expired"].includes(subscription.status)) return subscription;
  }
  return null;
}

export function missingStripeCustomer(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, param } = error as { code?: string; param?: string };
  return code === "resource_missing" && (param == null || param === "customer" || param === "id");
}

/** Stripe customer ids always start with `cus_`; anything else is another provider's id. */
export function isStripeCustomerId(customerId: string | null | undefined): customerId is string {
  return typeof customerId === "string" && customerId.startsWith("cus_");
}

/**
 * A stored customer id from another provider (Polar used UUIDs) names no
 * Stripe customer. Callers treat it as no billing account so a new Stripe
 * checkout creates a real customer instead of sending that id to Stripe.
 */
export function isStaleCustomerId(customerId: string | null | undefined): boolean {
  return customerId != null && !isStripeCustomerId(customerId);
}

export function billingApiError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  // Log only the error name and provider status: never the message, body or
  // any credential-bearing detail a provider error might carry.
  const name = error instanceof Error ? error.name : "UnknownError";
  const status =
    error && typeof error === "object"
      ? (error as { statusCode?: unknown; status?: unknown }).statusCode ??
        (error as { status?: unknown }).status
      : undefined;
  console.error(
    `[billing] Billing request failed (${name}${typeof status === "number" ? ` status=${status}` : ""})`
  );
  return new AppError("BILLING_UNAVAILABLE", "Billing isn't available right now. Try again.", 502);
}

/**
 * The plan a price id buys. `null` for a price this app did not create, so an
 * unrelated product on the same account is ignored instead of guessed at.
 */
export function planForPriceId(priceId: string | null | undefined): PaidPlanId | null {
  if (!priceId) return null;
  for (const plan of PAID_PLAN_IDS) {
    const configured = process.env[PRICE_ENV[plan]]?.trim();
    if (configured && configured === priceId) return plan;
  }
  return null;
}
