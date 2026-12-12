/**
 * Start a subscription checkout.
 *
 * A plan is written onto the `users` row by the webhook, so only a signed-in
 * durable account can buy: an anonymous session has no row to grant, and
 * taking money for nothing is the one outcome this route must not have.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { AppError, handleApiError } from "@/lib/errors";
import { requireSession } from "@/lib/auth/guard";
import { isDurableUserId } from "@/lib/auth/session";
import { getBillingAccount } from "@/lib/billing/store";
import { PAID_PLAN_IDS, priceIdForPlan, stripeClient } from "@/lib/billing/stripe";

export const runtime = "nodejs";

const bodySchema = z.object({ plan: z.enum(PAID_PLAN_IDS) });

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

    const origin = request.nextUrl.origin;
    const checkout = await stripeClient().checkout.sessions.create({
      mode: "subscription",
      line_items: [{ price: priceIdForPlan(parsed.data.plan), quantity: 1 }],
      // A returning customer keeps their payment methods and invoices.
      ...(account.customerId
        ? { customer: account.customerId }
        : account.email
          ? { customer_email: account.email }
          : {}),
      client_reference_id: account.userId,
      metadata: { user_id: account.userId },
      // The subscription, not the session, carries the plan, so its metadata
      // is what the webhook reads.
      subscription_data: { metadata: { user_id: account.userId } },
      success_url: `${origin}/dashboard?upgraded=1`,
      cancel_url: `${origin}/pricing`,
    });

    if (!checkout.url) {
      throw new AppError("CHECKOUT_FAILED", "Checkout could not be opened.", 502);
    }
    return NextResponse.json({ url: checkout.url });
  } catch (error) {
    return handleApiError(error);
  }
}
