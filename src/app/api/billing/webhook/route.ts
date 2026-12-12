/**
 * Stripe's only writer.
 *
 * The signature is checked against the raw body, so the handler reads text
 * rather than JSON. Everything else is a single conditional update, keyed on
 * the event's own timestamp so a retried event is a no-op and an older one
 * cannot undo a newer one.
 */

import type Stripe from "stripe";
import { NextRequest, NextResponse } from "next/server";
import { AppError, handleApiError } from "@/lib/errors";
import { applySubscriptionState } from "@/lib/billing/store";
import { stripeClient } from "@/lib/billing/stripe";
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

    const state = subscriptionStateFromEvent(event);
    if (!state) {
      // An event type or a price this app does not sell. A 2xx stops the
      // retry; there is nothing to apply.
      return NextResponse.json({ received: true, ignored: true });
    }

    const changed = await applySubscriptionState(state);
    if (changed === 0) {
      // No account owns this customer — a paid plan with nowhere to land.
      // Answered 2xx so Stripe does not retry forever, but kept loud:
      // serverless logs are easy to lose, so the identifiers ride in the
      // message itself, not only in the structured fields.
      console.warn(
        `[billing] NO_MATCH ${event.id} ${event.type} customer=${state.customerId ?? "?"} user=${state.userId ?? "?"}`
      );
    }
    return NextResponse.json({ received: true });
  } catch (error) {
    return handleApiError(error);
  }
}
