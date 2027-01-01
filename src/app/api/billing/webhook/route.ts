import { NextRequest, NextResponse } from "next/server";
import { AppError, handleApiError } from "@/lib/errors";
import { applySubscriptionState } from "@/lib/billing/store";
import {
  billingApiError,
  isDodoWebhookVerificationError,
  verifyDodoWebhook,
} from "@/lib/billing/dodo";
import { subscriptionStateFromDodoEvent } from "@/lib/billing/dodo-events";

export const runtime = "nodejs";

export async function POST(request: NextRequest) {
  try {
    const body = await request.text();
    const headers: Record<string, string> = {};
    request.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });

    let payload: unknown;
    try {
      payload = verifyDodoWebhook(body, headers);
    } catch (error) {
      if (isDodoWebhookVerificationError(error)) {
        throw new AppError("INVALID_WEBHOOK_SIGNATURE", "Invalid webhook signature.", 403);
      }
      if (error instanceof SyntaxError) {
        throw new AppError("INVALID_BODY", "Invalid webhook payload.", 400);
      }
      throw error;
    }

    const deliveryId = request.headers.get("webhook-id");
    const state = subscriptionStateFromDodoEvent(payload, deliveryId);
    if (!state) return NextResponse.json({ received: true });

    let result;
    try {
      result = await applySubscriptionState(state);
    } catch (error) {
      // A 5xx makes Dodo retry the delivery.
      throw new AppError("BILLING_WEBHOOK_FAILED", billingApiError(error).message, 500);
    }
    if (result === "no_match") {
      const type =
        payload && typeof payload === "object" && "type" in payload
          ? String((payload as { type?: unknown }).type)
          : "?";
      console.warn(
        `[billing] NO_MATCH ${deliveryId ?? "?"} ${type} customer=${state.customerId} user=${state.userId ?? "?"}`
      );
    }
    return NextResponse.json({ received: true });
  } catch (error) {
    return handleApiError(error instanceof AppError ? error : billingApiError(error));
  }
}
