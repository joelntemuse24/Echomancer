import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { AppError, handleApiError } from "@/lib/errors";
import { requireSession } from "@/lib/auth/guard";
import { isDurableUserId } from "@/lib/auth/session";
import { getBillingAccount } from "@/lib/billing/store";
import {
  billingApiError,
  billingReturnOrigin,
  createBillingCheckoutUrl,
  createCustomerPortalUrl,
  isDodoCustomerId,
  liveDodoSubscription,
  missingDodoCustomer,
  PAID_PLAN_IDS,
} from "@/lib/billing/dodo";

export const runtime = "nodejs";

const bodySchema = z.object({ plan: z.enum(PAID_PLAN_IDS) });

function noBillingAccount() {
  return new AppError("NO_BILLING_ACCOUNT", "Choose a plan to set up billing.", 400);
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
    if (!account) throw new AppError("SIGN_IN_REQUIRED", "Sign in to choose a plan.", 401);
    const origin = billingReturnOrigin();

    // A user who already has a live Dodo subscription manages it in the
    // customer portal instead of opening a second checkout. Only a stored
    // Dodo customer id can be queried; an older Polar UUID cannot.
    if (isDodoCustomerId(account.customerId)) {
      let live = null;
      try {
        live = await liveDodoSubscription(account.customerId);
      } catch (error) {
        if (!missingDodoCustomer(error)) throw error;
      }
      if (live) {
        try {
          const url = await createCustomerPortalUrl({
            customerId: account.customerId,
            returnUrl: `${origin}/pricing`,
          });
          return NextResponse.json({ url });
        } catch (error) {
          if (missingDodoCustomer(error)) throw noBillingAccount();
          throw error;
        }
      }
    }

    const url = await createBillingCheckoutUrl({
      plan: parsed.data.plan,
      userId: session.userId,
      email: account.email,
      name: account.name,
      origin,
    });
    return NextResponse.json({ url });
  } catch (error) {
    return handleApiError(billingApiError(error));
  }
}
