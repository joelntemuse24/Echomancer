/**
 * Start a subscription checkout.
 *
 * A plan is written onto the `users` row by the webhook, so only a signed-in
 * durable account can buy: an anonymous session has no row to grant, and
 * taking money for nothing is the one outcome this route must not have.
 *
 * It also refuses to open a second subscription for someone who already has
 * one. The portal is where a plan is changed; a fresh checkout there would
 * bill the same person twice, and Stripe has no reason to stop us.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { AppError, handleApiError } from "@/lib/errors";
import { requireSession } from "@/lib/auth/guard";
import { isDurableUserId } from "@/lib/auth/session";
import { getBillingAccount } from "@/lib/billing/store";
import {
  PAID_PLAN_IDS,
  priceIdForPlan,
  stripeClient,
  type PaidPlanId,
} from "@/lib/billing/stripe";
import { isLiveSubscriptionStatus } from "@/lib/billing/stripe-events";

export const runtime = "nodejs";

const bodySchema = z.object({ plan: z.enum(PAID_PLAN_IDS) });

/** The statuses Stripe bills for; a second one of these is double billing. */
async function hasLiveSubscription(customerId: string): Promise<boolean> {
  // Page through every subscription: a fixed limit would miss a live one
  // hiding behind ten dead ones and open the double billing this prevents.
  let startingAfter: string | undefined;
  for (;;) {
    const page = await stripeClient().subscriptions.list({
      customer: customerId,
      status: "all",
      limit: 100,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    });
    if (page.data.some((subscription) => isLiveSubscriptionStatus(subscription.status))) {
      return true;
    }
    if (!page.has_more || page.data.length === 0) return false;
    startingAfter = page.data[page.data.length - 1]?.id;
    if (!startingAfter) return false;
  }
}

/**
 * The customer this checkout bills.
 *
 * Reuse the stored customer when there is one. Otherwise create it here,
 * tagged with the account id, and pass it explicitly: `customer_email`
 * would let Stripe mint a second customer whenever the bind webhook had
 * not landed yet, and that second customer is invisible to the live-
 * subscription check above and to the portal. One account, one customer.
 */
async function customerForCheckout(account: {
  userId: string;
  customerId: string | null;
  email: string | null;
}): Promise<string> {
  if (account.customerId) return account.customerId;
  const created = await stripeClient().customers.create({
    ...(account.email ? { email: account.email } : {}),
    metadata: { user_id: account.userId },
  });
  return created.id;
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

    const account = await getBillingAccount(session.userId);
    if (!account) {
      throw new AppError("SIGN_IN_REQUIRED", "Sign in to choose a plan.", 401);
    }

    if (account.customerId && (await hasLiveSubscription(account.customerId))) {
      throw new AppError(
        "ALREADY_SUBSCRIBED",
        "You already have a subscription. Manage it to change plans.",
        409
      );
    }

    const origin = request.nextUrl.origin;
    const plan: PaidPlanId = parsed.data.plan;
    const customer = await customerForCheckout(account);
    const checkout = await stripeClient().checkout.sessions.create(
      {
        mode: "subscription",
        line_items: [{ price: priceIdForPlan(plan), quantity: 1 }],
        customer,
        client_reference_id: account.userId,
        metadata: { user_id: account.userId },
        // The subscription, not the session, carries the plan, so its metadata
        // is what the webhook reads.
        subscription_data: { metadata: { user_id: account.userId } },
        success_url: `${origin}/dashboard?upgraded=1`,
        cancel_url: `${origin}/pricing`,
      },
      // A double-tap (or a retry) must open one session, not two
      // subscriptions. Stripe dedupes on this key for 24h; the plan is part
      // of it so switching tiers after cancelling is not stuck behind one.
      { idempotencyKey: `checkout-${account.userId}-${plan}` }
    );

    if (!checkout.url) {
      throw new AppError("CHECKOUT_FAILED", "Checkout could not be opened.", 502);
    }
    return NextResponse.json({ url: checkout.url });
  } catch (error) {
    return handleApiError(error);
  }
}
