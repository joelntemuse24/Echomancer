import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { AppError, handleApiError } from "@/lib/errors";
import { requireSession } from "@/lib/auth/guard";
import { isDurableUserId } from "@/lib/auth/session";
import { getBillingAccount } from "@/lib/billing/store";
import {
  billingApiError,
  billingReturnOrigin,
  createCustomerPortalUrl,
  isDodoCustomerId,
  missingDodoCustomer,
} from "@/lib/billing/dodo";

export const runtime = "nodejs";

// Accepted for compatibility with the pricing page's plan-change buttons
// and the account page's Manage billing link. The customer portal has no
// per-action deep links, so every flow opens it.
const portalBody = z.object({
  flow: z.enum(["payment_method_update", "subscription_update", "subscription_cancel"]).optional(),
});

function noBillingAccount() {
  return new AppError("NO_BILLING_ACCOUNT", "Choose a plan to set up billing.", 400);
}

export async function POST(request: NextRequest) {
  try {
    const session = await requireSession(request);
    if (!isDurableUserId(session.userId)) {
      throw new AppError("SIGN_IN_REQUIRED", "Sign in to manage billing.", 401);
    }
    const text = await request.text();
    const parsed = portalBody.safeParse(text ? JSON.parse(text) as unknown : {});
    if (!parsed.success) throw new AppError("INVALID_BODY", "Choose a billing action.", 400);

    const account = await getBillingAccount(session.userId);
    if (!account) throw noBillingAccount();
    // Dodo's portal needs a real Dodo customer id. A missing id or an older
    // Polar UUID cannot be resolved by an external id here, so do not call
    // Dodo with it.
    if (!isDodoCustomerId(account.customerId)) throw noBillingAccount();

    try {
      const url = await createCustomerPortalUrl({
        customerId: account.customerId,
        returnUrl: `${billingReturnOrigin()}/pricing`,
      });
      return NextResponse.json({ url });
    } catch (error) {
      if (missingDodoCustomer(error)) throw noBillingAccount();
      throw error;
    }
  } catch (error) {
    return handleApiError(error instanceof SyntaxError
      ? new AppError("INVALID_BODY", "Choose a billing action.", 400)
      : billingApiError(error));
  }
}
