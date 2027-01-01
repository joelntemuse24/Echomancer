import { randomUUID } from "node:crypto";
import type Stripe from "stripe";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { AppError, handleApiError } from "@/lib/errors";
import { requireSession } from "@/lib/auth/guard";
import { isDurableUserId } from "@/lib/auth/session";
import { execute } from "@/lib/turso";
import {
  bindBillingCustomer,
  clearBillingCustomer,
  getBillingAccount,
  type BillingAccount,
} from "@/lib/billing/store";
import {
  billingApiError,
  billingReturnOrigin,
  isStaleCustomerId,
  liveBillingSubscription,
  missingStripeCustomer,
  PAID_PLAN_IDS,
  priceIdForPlan,
  stripeClient,
  stripeLivemode,
  type PaidPlanId,
} from "@/lib/billing/stripe";

export const runtime = "nodejs";

const bodySchema = z.object({ plan: z.enum(PAID_PLAN_IDS) });

async function readAccount(userId: string): Promise<BillingAccount> {
  const account = await getBillingAccount(userId);
  if (!account) throw new AppError("SIGN_IN_REQUIRED", "Sign in to choose a plan.", 401);
  return account;
}

async function reserveCheckout(account: BillingAccount, plan: PaidPlanId, origin: string) {
  await execute(
    `UPDATE users SET billing_checkout_attempt = ?, billing_checkout_plan = ?,
       billing_checkout_origin = ?, billing_checkout_session_id = NULL
     WHERE id = ? AND billing_customer_id = ? AND billing_checkout_attempt IS ?`,
    [randomUUID(), plan, origin, account.userId, account.customerId, account.checkoutAttempt]
  );
}

async function expireCheckout(stripe: Stripe, id: string) {
  try {
    await stripe.checkout.sessions.expire(id);
  } catch (error) {
    // Another request may have expired it, or the customer may have paid.
    if ((await stripe.checkout.sessions.retrieve(id)).status === "open") throw error;
  }
}

async function checkoutFor(userId: string, plan: PaidPlanId, origin: string) {
  const stripe = stripeClient();
  const price = priceIdForPlan(plan);
  const priceForAttempt = (attemptPlan: PaidPlanId) => attemptPlan === plan ? price : priceIdForPlan(attemptPlan);
  for (;;) {
    const account = await readAccount(userId);
    const customer = account.customerId;
    // A customer id from another provider (Polar used UUIDs) is not a Stripe
    // id: retire it locally instead of sending it to Stripe, then create a
    // real customer below so the person can start a new subscription.
    if (customer && isStaleCustomerId(customer)) {
      await clearBillingCustomer(userId, customer);
      continue;
    }
    if (!customer) {
      const created = await stripe.customers.create({ metadata: { user_id: userId } }, {
        idempotencyKey: `billing-customer-${stripeLivemode()}-${userId}-${account.customerGeneration}`,
      });
      await bindBillingCustomer(userId, account.customerGeneration, created.id);
      continue;
    }

    let subscription;
    try {
      const stripeCustomer = await stripe.customers.retrieve(customer);
      if (stripeCustomer.deleted) {
        await clearBillingCustomer(userId, customer);
        continue;
      }
      subscription = await liveBillingSubscription(customer, stripe);
    } catch (error) {
      if (!missingStripeCustomer(error)) throw error;
      await clearBillingCustomer(userId, customer);
      continue;
    }
    if (subscription) {
      const portal = await stripe.billingPortal.sessions.create({
        customer,
        return_url: `${origin}/pricing`,
      });
      return { url: portal.url };
    }

    const attempt = account.checkoutAttempt;
    const attemptPlan = account.checkoutPlan;
    const attemptOrigin = account.checkoutOrigin;
    if (!attempt || !attemptPlan || !attemptOrigin) {
      await reserveCheckout(account, plan, origin);
      continue;
    }

    // The single database reservation makes concurrent requests use the same
    // Stripe idempotency key. Only replace it once the previous URL is closed.
    let checkout: Stripe.Checkout.Session | null = account.checkoutSessionId
      ? await stripe.checkout.sessions.retrieve(account.checkoutSessionId)
      : null;
    if (!checkout) {
      // Also recover an open session from before the reservation was persisted,
      // including sessions created by the previous version of the app.
      for await (const open of stripe.checkout.sessions.list({ customer, status: "open" })) {
        if (open.mode !== "subscription") continue;
        const lines = await stripe.checkout.sessions.listLineItems(open.id);
        if (lines.data.length !== 1 || lines.data[0]?.price?.id !== priceForAttempt(attemptPlan) ||
            open.success_url !== `${attemptOrigin}/dashboard?upgraded=1` || open.cancel_url !== `${attemptOrigin}/pricing`) {
          await expireCheckout(stripe, open.id);
          continue;
        }
        if (!checkout) checkout = open;
        else await expireCheckout(stripe, open.id);
      }
      if (!checkout) {
        if (attemptOrigin !== origin) {
          await reserveCheckout(account, plan, origin);
          continue;
        }
        // An old session may have completed since the first subscription check.
        if (await liveBillingSubscription(customer, stripe)) continue;
        const metadata = {
          user_id: userId,
          billing_customer_generation: String(account.customerGeneration),
          billing_checkout_attempt: attempt,
        };
        checkout = await stripe.checkout.sessions.create({
          mode: "subscription",
          line_items: [{ price: priceForAttempt(attemptPlan), quantity: 1 }],
          customer,
          client_reference_id: userId,
          metadata,
          subscription_data: { metadata },
          success_url: `${attemptOrigin}/dashboard?upgraded=1`,
          cancel_url: `${attemptOrigin}/pricing`,
          ...(process.env.STRIPE_AUTOMATIC_TAX === "1" ? {
            automatic_tax: { enabled: true },
            billing_address_collection: "required",
            customer_update: { address: "auto", name: "auto" },
            tax_id_collection: { enabled: true },
          } : {}),
        }, { idempotencyKey: `billing-checkout-${attempt}` });
      }
      const saved = await execute(
        `UPDATE users SET billing_checkout_session_id = ? WHERE id = ?
         AND billing_customer_id = ? AND billing_checkout_attempt = ?`,
        [checkout.id, userId, customer, attempt]
      );
      if (!saved.rowsAffected) continue;
    }

    if (checkout.status === "open" && attemptPlan === plan && attemptOrigin === origin) {
      if (!checkout.url) throw new AppError("CHECKOUT_FAILED", "Checkout could not be opened.", 502);
      return { url: checkout.url };
    }
    if (checkout.status === "complete" && checkout.subscription) {
      const completedSubscription = await stripe.subscriptions.retrieve(
        typeof checkout.subscription === "string" ? checkout.subscription : checkout.subscription.id
      );
      if (!["canceled", "incomplete_expired"].includes(completedSubscription.status)) {
        const portal = await stripe.billingPortal.sessions.create({ customer, return_url: `${origin}/pricing` });
        return { url: portal.url };
      }
    }
    if (checkout.status === "open") {
      await expireCheckout(stripe, checkout.id);
      // Re-read the session before releasing the reservation: completion can
      // win the race with Stripe's expire request.
      continue;
    }
    await reserveCheckout(account, plan, origin);
  }
}

export async function POST(request: NextRequest) {
  try {
    const session = await requireSession(request);
    if (!isDurableUserId(session.userId)) {
      throw new AppError("SIGN_IN_REQUIRED", "Sign in to choose a plan.", 401);
    }
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      throw new AppError("INVALID_BODY", 'Send JSON { plan: "go" | "premium" }.', 400);
    }
    return NextResponse.json(await checkoutFor(session.userId, parsed.data.plan, billingReturnOrigin()));
  } catch (error) {
    return handleApiError(billingApiError(error));
  }
}
