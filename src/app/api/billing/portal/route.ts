/**
 * The Billing Portal: change a card, see invoices, cancel.
 *
 * It needs the customer the account already has. Opening a new customer here
 * would show an empty portal and hide the subscription the person is paying
 * for, so no stored customer is a 400 rather than a create.
 */

import { NextRequest, NextResponse } from "next/server";
import { AppError, handleApiError } from "@/lib/errors";
import { requireSession } from "@/lib/auth/guard";
import { isDurableUserId } from "@/lib/auth/session";
import { getBillingAccount } from "@/lib/billing/store";
import { stripeClient } from "@/lib/billing/stripe";

export const runtime = "nodejs";

export async function POST(request: NextRequest) {
  try {
    const session = await requireSession(request);
    if (!isDurableUserId(session.userId)) {
      throw new AppError("SIGN_IN_REQUIRED", "Sign in to manage a subscription.", 401);
    }

    const account = await getBillingAccount(session.userId);
    if (!account?.customerId) {
      throw new AppError(
        "NO_BILLING_ACCOUNT",
        "There is no subscription to manage.",
        400
      );
    }

    const portal = await stripeClient().billingPortal.sessions.create({
      customer: account.customerId,
      return_url: `${request.nextUrl.origin}/pricing`,
    });
    return NextResponse.json({ url: portal.url });
  } catch (error) {
    return handleApiError(error);
  }
}
