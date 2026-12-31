import { Webhooks } from "@polar-sh/nextjs";
import { NextRequest } from "next/server";
import { AppError, handleApiError } from "@/lib/errors";
import { applySubscriptionState } from "@/lib/billing/store";
import { billingApiError, polarClient } from "@/lib/billing/polar";
import { subscriptionStateFromPolarEvent } from "@/lib/billing/polar-events";

export const runtime = "nodejs";

export async function POST(request: NextRequest) {
  try {
    const secret = process.env.POLAR_WEBHOOK_SECRET?.trim();
    if (!secret) {
      // Fail closed: without a signing secret no delivery is accepted.
      throw new AppError(
        "POLAR_NOT_CONFIGURED",
        "Billing isn't available right now.",
        503
      );
    }
    // Built before verification so a missing access token is a 503, not a
    // bad signature. Neither failure logs the body or the secret.
    polarClient();

    const deliveryId = request.headers.get("webhook-id");
    const handler = Webhooks({
      webhookSecret: secret,
      onPayload: async (payload) => {
        const state = subscriptionStateFromPolarEvent(payload, deliveryId);
        if (!state) return;
        let result;
        try {
          result = await applySubscriptionState(state);
        } catch (error) {
          // A 5xx makes Polar retry the delivery.
          throw new AppError("BILLING_WEBHOOK_FAILED", billingApiError(error).message, 500);
        }
        if (result === "no_match") {
          console.warn(
            `[billing] NO_MATCH ${deliveryId ?? "?"} ${payload.type} customer=${state.customerId} user=${state.userId ?? "?"}`
          );
        }
      },
    });
    return await handler(request);
  } catch (error) {
    return handleApiError(error instanceof AppError ? error : billingApiError(error));
  }
}
