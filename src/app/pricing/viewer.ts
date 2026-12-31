import { cookies } from "next/headers";
import { SESSION_COOKIE, isDurableUserId, verifySessionToken } from "@/lib/auth/session";
import { PLANS, isLiveSubscriptionStatus, resolvePlan } from "@/lib/billing/plans";
import { isStaleCustomerId } from "@/lib/billing/polar";
import { getBillingAccount, getPlan, type BillingAccount } from "@/lib/billing/store";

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

/**
 * The subscription state comes from the stored billing columns alone; the
 * pricing page makes no provider call. A stored status decides live vs
 * none. Without one, a paid row (a subscription id, or a go/premium plan)
 * is a subscription this page cannot confirm — `legacy`, which keeps the
 * generic portal action — and a bare customer id is `unknown`.
 *
 * A stored id from before the Polar switch (`cus_…`) names no Polar
 * customer or subscription, so it is treated like no customer at all: the
 * page offers Polar checkout for another plan instead of a portal session
 * Polar would refuse, while `getPlan` still reports any granted or legacy
 * entitlement those columns carry.
 */
function subscriptionFor(account: BillingAccount | null): Subscription {
  if (!account?.customerId || isStaleCustomerId(account.customerId)) return NO_SUBSCRIPTION;
  const { status, renewsAt, cancelAt, paymentFailed } = account;
  if (status) {
    return {
      state: isLiveSubscriptionStatus(status) ? "live" : "none",
      status, renewsAt, cancelAt, paymentFailed,
    };
  }
  const hadSubscription = account.subscriptionId || account.planId === "go" || account.planId === "premium";
  return {
    state: hadSubscription ? "legacy" : "unknown",
    status, renewsAt, cancelAt, paymentFailed,
  };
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
    : subscriptionFor(account);
  // `hasCustomer` gates the portal links, so it counts only a stored Polar
  // customer id — a stale `cus_…` id has no Polar customer behind it.
  return {
    plan, signedIn: true,
    hasCustomer: Boolean(account?.customerId && !isStaleCustomerId(account.customerId)),
    subscription,
    renewsInFuture: (subscription.renewsAt ?? 0) * 1000 > now,
    cancelsInFuture: (subscription.cancelAt ?? 0) * 1000 > now,
  };
}
