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
  livePolarSubscription,
  missingPolarCustomer,
  PAID_PLAN_IDS,
} from "@/lib/billing/polar";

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

    // A user who already has a live subscription manages it in the customer
    // portal instead of opening a second checkout.
    let live = null;
    try {
      live = await livePolarSubscription(session.userId);
    } catch (error) {
      if (!missingPolarCustomer(error)) throw error;
    }
    if (live) {
      // A live subscription was just found by external customer id, so a
      // missing-customer error (404, or Polar's 422 "Customer does not
      // exist.") for the stored customer id means that id is stale rather
      // than that no customer exists: retry once by external customer id.
      // Still missing there is the portal route's NO_BILLING_ACCOUNT, not a 502.
      let url: string;
      try {
        url = await createCustomerPortalUrl({
          userId: session.userId,
          customerId: account.customerId,
          returnUrl: `${origin}/pricing`,
        });
      } catch (error) {
        if (!missingPolarCustomer(error)) throw error;
        try {
          url = await createCustomerPortalUrl({
            userId: session.userId,
            customerId: null,
            returnUrl: `${origin}/pricing`,
          });
        } catch (retryError) {
          if (missingPolarCustomer(retryError)) throw noBillingAccount();
          throw retryError;
        }
      }
      return NextResponse.json({ url });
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
