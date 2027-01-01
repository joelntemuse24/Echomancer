import { cookies } from "next/headers";
import { SESSION_COOKIE, isDurableUserId, verifySessionToken } from "@/lib/auth/session";
import { PLANS, isLiveSubscriptionStatus, resolvePlan } from "@/lib/billing/plans";
import { isStaleCustomerId } from "@/lib/billing/stripe";
import { getBillingAccount, getPlan, type BillingAccount } from "@/lib/billing/store";

/** What the plan cards need to know about a paid subscription. */
export type SubscriptionState = "live" | "none" | "unknown";

/**
 * The subscription state comes from the stored billing columns alone; the
 * pricing page makes no provider call. A live stored status decides the
 * portal; every other stored row, including a paid row with no status and a
 * bare customer id left by an abandoned Checkout, is `none` so the page
 * offers Checkout. The checkout route then reuses a Stripe customer and
 * sends it to the portal if Stripe confirms a live subscription.
 *
 * A stored id from another provider (Polar used UUIDs rather than `cus_…`)
 * names no Stripe customer or subscription, so it is treated like no customer
 * at all: the page offers Stripe checkout for another plan instead of a
 * portal session Stripe would refuse, while `getPlan` still reports any
 * granted or legacy entitlement those columns carry.
 */
function subscriptionStateFor(account: BillingAccount | null): SubscriptionState {
  if (!account?.customerId || isStaleCustomerId(account.customerId)) return "none";
  return account.status && isLiveSubscriptionStatus(account.status) ? "live" : "none";
}

export async function pricingViewer() {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  const session = await verifySessionToken(token).catch(() => null);
  if (!session || !isDurableUserId(session.userId)) {
    return { plan: PLANS.standard, signedIn: false, subscriptionState: "none" as SubscriptionState };
  }
  const now = Date.now();
  const [plan, account] = await Promise.all([
    getPlan(session.userId, now).catch(() => resolvePlan(null, now)),
    getBillingAccount(session.userId).catch(() => undefined),
  ]);
  return {
    plan,
    signedIn: true,
    subscriptionState: (account === undefined ? "unknown" : subscriptionStateFor(account)) as SubscriptionState,
  };
}
