import { cookies } from "next/headers";
import { SESSION_COOKIE, isDurableUserId, verifySessionToken } from "@/lib/auth/session";
import { PLANS, resolvePlan } from "@/lib/billing/plans";
import { getBillingAccount, getPlan, type BillingAccount } from "@/lib/billing/store";
import { liveBillingSubscription, missingStripeCustomer, planForPriceId } from "@/lib/billing/stripe";
import { isLiveSubscriptionStatus } from "@/lib/billing/stripe-events";

type Subscription = {
  state: "live" | "none" | "legacy" | "unknown";
  status: string | null;
  renewsAt: number | null;
  cancelAt: number | null;
  paymentFailed: boolean;
};

const NO_SUBSCRIPTION: Subscription = {
  state: "none", status: null, renewsAt: null, cancelAt: null, paymentFailed: false,
};

async function subscriptionFor(account: BillingAccount | null): Promise<Subscription> {
  if (!account?.customerId) return NO_SUBSCRIPTION;
  const { status, renewsAt, cancelAt, paymentFailed } = account;
  if (status) {
    return {
      state: isLiveSubscriptionStatus(status) ? "live" : "none",
      status, renewsAt, cancelAt, paymentFailed,
    };
  }

  try {
    const live = await liveBillingSubscription(account.customerId);
    if (!live) return NO_SUBSCRIPTION;
    const items = live.items.data;
    const item = items.find(({ price }) => planForPriceId(price.id)) ?? items[0];
    const periodEnd = item?.current_period_end ?? renewsAt;
    return {
      state: "live",
      status: live.status,
      renewsAt: periodEnd,
      cancelAt: live.cancel_at ?? (live.cancel_at_period_end ? periodEnd : null),
      paymentFailed,
    };
  } catch (error) {
    if (missingStripeCustomer(error)) return NO_SUBSCRIPTION;
    // A legacy paid row suggests a subscription, but only Stripe can confirm its state.
    const hadSubscription = account.subscriptionId || account.planId === "go" || account.planId === "premium";
    return { ...NO_SUBSCRIPTION, state: hadSubscription ? "legacy" : "unknown" };
  }
}

export async function pricingViewer() {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  const session = await verifySessionToken(token).catch(() => null);
  if (!session || !isDurableUserId(session.userId)) {
    return { plan: PLANS.standard, signedIn: false, hasCustomer: false, subscription: NO_SUBSCRIPTION, renewsInFuture: false, cancelsInFuture: false };
  }
  const now = Date.now();
  const [plan, account] = await Promise.all([
    getPlan(session.userId, now).catch(() => resolvePlan(null, now)),
    getBillingAccount(session.userId).catch(() => undefined),
  ]);
  const subscription = account === undefined
    ? { ...NO_SUBSCRIPTION, state: "unknown" as const }
    : await subscriptionFor(account);
  return {
    plan, signedIn: true, hasCustomer: Boolean(account?.customerId), subscription,
    renewsInFuture: (subscription.renewsAt ?? 0) * 1000 > now,
    cancelsInFuture: (subscription.cancelAt ?? 0) * 1000 > now,
  };
}
