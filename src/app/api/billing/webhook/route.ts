import type Stripe from "stripe";
import { NextRequest, NextResponse } from "next/server";
import { AppError, handleApiError } from "@/lib/errors";
import { applySubscriptionState } from "@/lib/billing/store";
import { billingApiError, stripeClient, stripeLivemode } from "@/lib/billing/stripe";
import { subscriptionStateFromEvent } from "@/lib/billing/stripe-events";

export const runtime = "nodejs";

function verifiedEvent(body: string, signature: string | null): Stripe.Event {
  const secret = process.env.STRIPE_WEBHOOK_SECRET?.trim();
  if (!secret) {
    throw new AppError(
      "STRIPE_NOT_CONFIGURED",
      "Billing isn't available right now.",
      503
    );
  }
  // Built before verification so a missing API key is a 503, not a bad
  // signature. Neither failure logs the body or the secret.
  const client = stripeClient();
  try {
    return client.webhooks.constructEvent(body, signature ?? "", secret);
  } catch {
    throw new AppError("INVALID_SIGNATURE", "Invalid signature", 400);
  }
}

export async function POST(request: NextRequest) {
  try {
    const event = verifiedEvent(
      await request.text(),
      request.headers.get("stripe-signature")
    );

    if (event.livemode !== stripeLivemode()) {
      console.warn(`[billing] MODE_MISMATCH ${event.id} ${event.type}`);
      return NextResponse.json({ received: true, ignored: true });
    }
    const state = subscriptionStateFromEvent(event);
    if (!state) return NextResponse.json({ received: true, ignored: true });

    const result = await applySubscriptionState(state);
    if (result === "no_match") {
      console.warn(
        `[billing] NO_MATCH ${event.id} ${event.type} customer=${state.customerId ?? "?"} user=${state.userId ?? "?"}`
      );
    }
    return NextResponse.json({ received: true });
  } catch (error) {
    return handleApiError(error instanceof AppError ? error : new AppError("BILLING_WEBHOOK_FAILED", billingApiError(error).message, 500));
  }
}
