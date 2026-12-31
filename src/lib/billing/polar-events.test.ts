/**
 * The event -> row-fields mapping is where a subscription becomes an
 * entitlement. A wrong branch grants Premium to someone who cancelled, or
 * silently keeps charging for nothing, so each rule is pinned here rather
 * than discovered through a live webhook.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isLiveSubscriptionStatus } from "@/lib/billing/plans";
import { subscriptionStateFromPolarEvent } from "@/lib/billing/polar-events";

const GO_PRODUCT = "product-go-test";
const PREMIUM_PRODUCT = "product-premium-test";
const USER = "user_" + "a".repeat(32);
const CUSTOMER = "polar-customer-1";
const SUBSCRIPTION = "polar-subscription-1";
const AT_MS = 1_700_000_000_000;
const PERIOD_END_MS = AT_MS + 86_400_000;

beforeEach(() => {
  process.env.POLAR_PRODUCT_GO = GO_PRODUCT;
  process.env.POLAR_PRODUCT_PREMIUM = PREMIUM_PRODUCT;
});

afterEach(() => {
  delete process.env.POLAR_PRODUCT_GO;
  delete process.env.POLAR_PRODUCT_PREMIUM;
});

function payload(
  type: string,
  opts: {
    status?: string;
    product?: string;
    atMs?: number;
    periodEndMs?: number;
    cancelAtPeriodEnd?: boolean;
    endsAtMs?: number | null;
    externalId?: string | null;
    metadataUserId?: string;
    modifiedAtMs?: number | null;
  } = {}
) {
  return {
    type,
    timestamp: new Date(opts.atMs ?? AT_MS).toISOString(),
    api_version: "2026-10",
    data: {
      id: SUBSCRIPTION,
      modified_at:
        opts.modifiedAtMs === undefined
          ? null
          : opts.modifiedAtMs === null
            ? null
            : new Date(opts.modifiedAtMs).toISOString(),
      status: opts.status ?? "active",
      current_period_start: new Date(opts.atMs ?? AT_MS).toISOString(),
      current_period_end: new Date(opts.periodEndMs ?? PERIOD_END_MS).toISOString(),
      cancel_at_period_end: opts.cancelAtPeriodEnd ?? false,
      canceled_at: null,
      ends_at: opts.endsAtMs === undefined ? null : opts.endsAtMs === null ? null : new Date(opts.endsAtMs).toISOString(),
      ended_at: null,
      customer_id: CUSTOMER,
      product_id: opts.product ?? GO_PRODUCT,
      metadata: { user_id: opts.metadataUserId ?? USER },
      customer: {
        id: CUSTOMER,
        external_id: opts.externalId === undefined ? USER : opts.externalId,
        email: "ada@example.com",
        metadata: {},
      },
    },
  };
}

function state(event: unknown, deliveryId: string | null = "wh_test_1") {
  return subscriptionStateFromPolarEvent(event, deliveryId);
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

  it("treats a trial as paid", () => {
    expect(state(payload("subscription.created", { status: "trialing" })))
      .toMatchObject({ kind: "set", planId: "go", status: "trialing" });
  });

  it("keeps paid-through access on past_due and marks the failed payment", () => {
    for (const type of ["subscription.past_due", "subscription.updated"]) {
      expect(state(payload(type, { status: "past_due" }))).toMatchObject({
        kind: "hold", status: "past_due", paymentFailed: true, userId: USER, customerId: CUSTOMER,
      });
    }
  });

  it("holds (without a payment failure) on an incomplete subscription", () => {
    expect(state(payload("subscription.created", { status: "incomplete" })))
      .toMatchObject({ kind: "hold", status: "incomplete", paymentFailed: false });
  });

  it("clears terminal unpaid subscriptions and records the payment problem", () => {
    expect(state(payload("subscription.updated", { status: "unpaid" })))
      .toMatchObject({ kind: "clear", status: "unpaid", paymentFailed: true });
  });

  it("clears on revocation even when the product is no longer configured", () => {
    expect(state(payload("subscription.revoked", { status: "canceled", product: "product_other" })))
      .toMatchObject({ kind: "clear", status: "canceled", subscriptionId: SUBSCRIPTION });
  });

  it("clears while paused", () => {
    expect(state(payload("subscription.paused", { status: "paused" })))
      .toMatchObject({ kind: "clear", status: "paused" });
  });

  it("records the scheduled end when cancellation is at period end", () => {
    // The subscription.canceled event still reports status active; access
    // runs to `ends_at` (here the period end).
    expect(state(payload("subscription.canceled", { cancelAtPeriodEnd: true, endsAtMs: PERIOD_END_MS })))
      .toMatchObject({ kind: "set", status: "active", cancelAt: PERIOD_END_MS / 1000 });
  });

  it("clears the scheduled cancellation on uncanceled", () => {
    expect(state(payload("subscription.uncanceled"))).toMatchObject({
      kind: "set", cancelAt: null,
    });
  });

  it("ignores a product this app does not sell", () => {
    // Another product on the same Polar account must not grant a plan.
    expect(state(payload("subscription.active", { product: "product_other" }))).toBeNull();
    expect(state(payload("subscription.updated", { status: "past_due", product: "product_other" }))).toBeNull();
  });

  it("ignores event types it does not handle", () => {
    expect(state({ type: "order.paid", timestamp: new Date(AT_MS).toISOString(), data: { id: "order_1" } })).toBeNull();
    expect(state({ type: "customer.created", timestamp: new Date(AT_MS).toISOString(), data: { id: "cus_1" } })).toBeNull();
    expect(state(null)).toBeNull();
    expect(state(payload("subscription.active"), null)).toBeNull();
  });

  it("falls back to the subscription metadata when the customer has no external id", () => {
    expect(state(payload("subscription.active", { externalId: null })))
      .toMatchObject({ kind: "set", userId: USER });
  });

  it("identifies by customer when neither external id nor metadata names a user", () => {
    const event = payload("subscription.active", { externalId: null, metadataUserId: "" });
    (event.data.metadata as Record<string, unknown>) = {};
    expect(state(event)).toMatchObject({ kind: "set", userId: null, customerId: CUSTOMER });
  });

  it("uses the payload event id when no delivery id is passed", () => {
    const event = { ...payload("subscription.active"), event_id: "evt_from_body" };
    expect(subscriptionStateFromPolarEvent(event)).toMatchObject({ eventId: "evt_from_body" });
  });

  it("does not carry modified_at: only the payload timestamp orders", () => {
    // `modified_at` is nullable in Polar's model, so ordering by it when
    // present would compare different clocks for mixed payloads. The state
    // must not expose it, and the payload timestamp is the ordering clock.
    const withModified = state(payload("subscription.active", { modifiedAtMs: AT_MS + 500 }));
    const withoutModified = state(payload("subscription.active", { modifiedAtMs: null }));
    expect(withModified).not.toHaveProperty("modifiedAt");
    expect(withoutModified).not.toHaveProperty("modifiedAt");
    expect(withModified).toMatchObject({ eventAt: AT_MS });
    expect(withoutModified).toMatchObject({ eventAt: AT_MS });
    expect(withModified).toEqual(withoutModified);
  });

  it("renews on cycled with the new period end", () => {
    const later = PERIOD_END_MS + 86_400_000;
    expect(state(payload("subscription.cycled", { atMs: PERIOD_END_MS, periodEndMs: later })))
      .toMatchObject({ kind: "set", renewsAt: later / 1000 });
  });
});

describe("isLiveSubscriptionStatus", () => {
  it("counts every status that still owes or entitles", () => {
    for (const status of ["active", "trialing", "past_due", "unpaid", "incomplete", "paused"]) {
      expect(isLiveSubscriptionStatus(status)).toBe(true);
    }
  });

  it("lets a subscription that is over be replaced", () => {
    for (const status of ["canceled", "incomplete_expired", "trial_ended", "ended"]) {
      expect(isLiveSubscriptionStatus(status)).toBe(false);
    }
  });

  it("treats a missing status as not live", () => {
    expect(isLiveSubscriptionStatus(null)).toBe(false);
    expect(isLiveSubscriptionStatus(undefined)).toBe(false);
  });
});
