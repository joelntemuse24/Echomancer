import type Stripe from "stripe";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { AppError, handleApiError } from "@/lib/errors";
import { requireSession } from "@/lib/auth/guard";
import { isDurableUserId } from "@/lib/auth/session";
import { clearBillingCustomer, getBillingAccount } from "@/lib/billing/store";
import {
  billingApiError,
  billingReturnOrigin,
  isStaleCustomerId,
  liveBillingSubscription,
  missingStripeCustomer,
  stripeClient,
} from "@/lib/billing/stripe";

export const runtime = "nodejs";

const portalBody = z.object({
  flow: z.enum(["payment_method_update", "subscription_update", "subscription_cancel"]).optional(),
});

function noBillingAccount() {
  return new AppError("NO_BILLING_ACCOUNT", "Choose a plan to set up billing.", 400);
}

function isFlowRejection(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { type, param } = error as { type?: string; param?: string };
  return type === "StripeInvalidRequestError" &&
    (param == null || param === "flow_data" || param.startsWith("flow_data[") || param.startsWith("flow_data."));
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
    if (!account?.customerId) throw noBillingAccount();
    const customer = account.customerId;
    // Polar customer ids were UUIDs and must never be sent to Stripe. There
    // is no Stripe portal for that account until a new Checkout creates one.
    if (isStaleCustomerId(customer)) throw noBillingAccount();
    const stripe = stripeClient();
    const returnUrl = `${billingReturnOrigin()}/pricing`;
    const flow = parsed.data.flow;
    let flowData: Stripe.BillingPortal.SessionCreateParams.FlowData | undefined;

    try {
      const stripeCustomer = await stripe.customers.retrieve(customer);
      if (stripeCustomer.deleted) throw noBillingAccount();
      if (flow === "payment_method_update") {
        flowData = { type: flow };
      } else if (flow) {
        const subscription = await liveBillingSubscription(customer, stripe);
        if (subscription && ["active", "trialing"].includes(subscription.status)) {
          flowData = flow === "subscription_update"
            ? { type: flow, subscription_update: { subscription: subscription.id } }
            : { type: flow, subscription_cancel: { subscription: subscription.id } };
        }
      }
    } catch (error) {
      if (!missingStripeCustomer(error) && !(error instanceof AppError && error.code === "NO_BILLING_ACCOUNT")) throw error;
      await clearBillingCustomer(session.userId, customer);
      throw noBillingAccount();
    }

    const params = { customer, return_url: returnUrl };
    try {
      const portal = await stripe.billingPortal.sessions.create({
        ...params,
        ...(flowData ? { flow_data: flowData } : {}),
      });
      return NextResponse.json({ url: portal.url });
    } catch (error) {
      if (missingStripeCustomer(error)) {
        await clearBillingCustomer(session.userId, customer);
        throw noBillingAccount();
      }
      // The portal decides whether the subscription is eligible for a deep link.
      if (!flowData || !isFlowRejection(error)) throw error;
      const portal = await stripe.billingPortal.sessions.create(params);
      return NextResponse.json({ url: portal.url });
    }
  } catch (error) {
    return handleApiError(error instanceof SyntaxError
      ? new AppError("INVALID_BODY", "Choose a billing action.", 400)
      : billingApiError(error));
  }
}
