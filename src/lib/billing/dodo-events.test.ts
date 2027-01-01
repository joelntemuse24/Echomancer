/**
 * The event -> row-fields mapping is where a subscription becomes an
 * entitlement. A wrong branch grants Premium to someone who cancelled, or
 * silently keeps charging for nothing, so each rule is pinned here rather
 * than discovered through a live webhook.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isLiveSubscriptionStatus } from "@/lib/billing/plans";
import { subscriptionStateFromDodoEvent } from "@/lib/billing/dodo-events";

const GO_PRODUCT = "pdt_go_test";
const PREMIUM_PRODUCT = "pdt_premium_test";
const USER = "user_" + "a".repeat(32);
const CUSTOMER = "cus_test_customer";
const SUBSCRIPTION = "sub_test_subscription";
const AT_MS = 1_700_000_000_000;
const PERIOD_END_MS = AT_MS + 86_400_000;

beforeEach(() => {
  process.env.DODO_PRODUCT_GO = GO_PRODUCT;
  process.env.DODO_PRODUCT_PREMIUM = PREMIUM_PRODUCT;
});

afterEach(() => {
  delete process.env.DODO_PRODUCT_GO;
  delete process.env.DODO_PRODUCT_PREMIUM;
});

function payload(
  type: string,
  opts: {
    status?: string | null;
    product?: string | null;
    atMs?: number;
    periodEndMs?: number;
    expiresAtMs?: number | null;
    cancelAtNextBillingDate?: boolean;
    customerId?: string;
    subscriptionId?: string;
    metadata?: Record<string, unknown>;
    customerMetadata?: Record<string, unknown>;
  } = {}
) {
  const atMs = opts.atMs ?? AT_MS;
  const customerId = opts.customerId ?? CUSTOMER;
  const data: Record<string, unknown> = {
    subscription_id: opts.subscriptionId ?? SUBSCRIPTION,
    product_id: opts.product === undefined ? GO_PRODUCT : opts.product,
    next_billing_date: new Date(opts.periodEndMs ?? PERIOD_END_MS).toISOString(),
    cancel_at_next_billing_date: opts.cancelAtNextBillingDate ?? false,
    metadata: opts.metadata ?? { user_id: USER },
    customer: {
      customer_id: customerId,
      email: "ada@example.com",
      name: "Ada",
      metadata: opts.customerMetadata ?? {},
    },
  };
  if (opts.status !== null) data.status = opts.status ?? "active";
  if (opts.expiresAtMs !== undefined) {
    data.expires_at = opts.expiresAtMs == null ? null : new Date(opts.expiresAtMs).toISOString();
  }
  if (data.product_id == null) delete data.product_id;
  return {
    type,
    business_id: "bus_test",
    timestamp: new Date(atMs).toISOString(),
    data,
  };
}

function state(event: unknown, deliveryId: string | null = "wh_test_1") {
  return subscriptionStateFromDodoEvent(event, deliveryId);
}

describe("subscription events", () => {
  it("sets Go on an active subscription", () => {
    expect(state(payload("subscription.active"))).toMatchObject({
      kind: "set",
      eventId: "wh_test_1",
      eventAt: AT_MS,
      userId: USER,
      customerId: CUSTOMER,
      subscriptionId: SUBSCRIPTION,
      planId: "go",
      renewsAt: PERIOD_END_MS / 1000,
      status: "active",
      cancelAt: null,
      paymentFailed: false,
    });
  });

  it("sets Premium from the premium product, not the plan name", () => {
    expect(state(payload("subscription.updated", { product: PREMIUM_PRODUCT })))
      .toMatchObject({ kind: "set", planId: "premium" });
  });

  it("uses the event type when the subscription payload has no status", () => {
    expect(state(payload("subscription.active", { status: null })))
      .toMatchObject({ kind: "set", planId: "go", status: "active" });
  });

  it("holds a pending subscription without granting anything or marking a failure", () => {
    expect(state(payload("subscription.active", { status: "pending" })))
      .toMatchObject({ kind: "hold", status: "pending", paymentFailed: false });
  });

  it("keeps paid-through access on past_due and marks the failed payment", () => {
    for (const type of ["subscription.past_due", "subscription.updated"]) {
      expect(state(payload(type, { status: "past_due" }))).toMatchObject({
        kind: "hold", status: "past_due", paymentFailed: true, userId: USER, customerId: CUSTOMER,
      });
    }
  });

  it("holds on on_hold as a failed renewal", () => {
    expect(state(payload("subscription.on_hold", { status: "on_hold" })))
      .toMatchObject({ kind: "hold", status: "on_hold", paymentFailed: true });
  });

  it("clears failed subscriptions even with a stale active status or unknown product", () => {
    expect(state(payload("subscription.failed", { status: "active", product: "pdt_other" })))
      .toMatchObject({
        kind: "clear",
        status: "failed",
        paymentFailed: true,
        subscriptionId: SUBSCRIPTION,
      });
  });

  it("clears expired subscriptions even when the product is no longer configured", () => {
    expect(state(payload("subscription.expired", { product: "pdt_other" })))
      .toMatchObject({ kind: "clear", status: "expired", paymentFailed: false });
  });

  it("clears a cancelled subscription", () => {
    expect(state(payload("subscription.cancelled", { status: "cancelled" })))
      .toMatchObject({ kind: "clear", status: "cancelled" });
  });

  it("clears while paused", () => {
    expect(state(payload("subscription.paused", { status: "paused" })))
      .toMatchObject({ kind: "clear", status: "paused" });
  });

  it("records the scheduled end when cancellation is at the next billing date", () => {
    // A scheduled cancellation keeps the subscription active with
    // cancel_at_next_billing_date true, so access runs to next_billing_date.
    expect(state(payload("subscription.updated", {
      status: "active",
      cancelAtNextBillingDate: true,
      periodEndMs: PERIOD_END_MS,
    }))).toMatchObject({
      kind: "set",
      status: "active",
      cancelAt: PERIOD_END_MS / 1000,
    });
  });

  it("keeps active scheduled cancellation semantics when the event is subscription.cancelled", () => {
    expect(state(payload("subscription.cancelled", {
      status: "active",
      cancelAtNextBillingDate: true,
      periodEndMs: PERIOD_END_MS,
    }))).toMatchObject({
      kind: "set",
      status: "active",
      cancelAt: PERIOD_END_MS / 1000,
    });
  });

  it("clears the scheduled cancellation on reactivated and unpaused", () => {
    expect(state(payload("subscription.reactivated", { cancelAtNextBillingDate: false })))
      .toMatchObject({ kind: "set", cancelAt: null });
    expect(state(payload("subscription.unpaused", { cancelAtNextBillingDate: false })))
      .toMatchObject({ kind: "set", cancelAt: null });
  });

  it("ignores a product this app does not sell", () => {
    // Another product on the same Dodo account must not grant a plan.
    expect(state(payload("subscription.active", { product: "pdt_other" }))).toBeNull();
    expect(state(payload("subscription.updated", { status: "past_due", product: "pdt_other" }))).toBeNull();
  });

  it("ignores event types it does not handle", () => {
    expect(state({
      type: "payment.succeeded",
      timestamp: new Date(AT_MS).toISOString(),
      data: { id: "pay_1" },
    })).toBeNull();
    expect(state({
      type: "customer.created",
      timestamp: new Date(AT_MS).toISOString(),
      data: { id: "cus_1" },
    })).toBeNull();
    expect(state(null)).toBeNull();
    expect(state(payload("subscription.active"), null)).toBeNull();
  });

  it("falls back to the customer metadata when the subscription has no user id", () => {
    expect(state(payload("subscription.active", {
      metadata: {},
      customerMetadata: { user_id: USER },
    }))).toMatchObject({ kind: "set", userId: USER });
  });

  it("identifies by customer when no metadata names a user", () => {
    expect(state(payload("subscription.active", { metadata: {}, customerMetadata: {} })))
      .toMatchObject({ kind: "set", userId: null, customerId: CUSTOMER });
  });

  it("uses the payload event id when no delivery id is passed", () => {
    const event = { ...payload("subscription.active"), event_id: "evt_from_body" };
    expect(subscriptionStateFromDodoEvent(event)).toMatchObject({ eventId: "evt_from_body" });
  });

  it("uses expires_at when the subscription has no next billing date", () => {
    const event = payload("subscription.active", { expiresAtMs: PERIOD_END_MS });
    delete (event.data as Record<string, unknown>).next_billing_date;
    expect(state(event)).toMatchObject({ kind: "set", renewsAt: PERIOD_END_MS / 1000 });
  });

  it("renews on subscription.renewed with the new period end", () => {
    const later = PERIOD_END_MS + 86_400_000;
    expect(state(payload("subscription.renewed", { atMs: PERIOD_END_MS, periodEndMs: later })))
      .toMatchObject({ kind: "set", renewsAt: later / 1000 });
  });

  it("moves plans on subscription.plan_changed", () => {
    expect(state(payload("subscription.plan_changed", { product: PREMIUM_PRODUCT })))
      .toMatchObject({ kind: "set", planId: "premium" });
  });
});

describe("isLiveSubscriptionStatus", () => {
  it("counts every Dodo status that still entitles or can recover", () => {
    for (const status of ["active", "pending", "past_due", "on_hold", "paused"]) {
      expect(isLiveSubscriptionStatus(status)).toBe(true);
    }
  });

  it("lets a subscription that is over be replaced", () => {
    for (const status of ["cancelled", "failed", "expired"]) {
      expect(isLiveSubscriptionStatus(status)).toBe(false);
    }
  });

  it("treats a missing status as not live", () => {
    expect(isLiveSubscriptionStatus(null)).toBe(false);
    expect(isLiveSubscriptionStatus(undefined)).toBe(false);
  });
});
