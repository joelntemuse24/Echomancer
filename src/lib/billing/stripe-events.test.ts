/**
 * The event → row-fields mapping is where a subscription becomes an
 * entitlement. A wrong branch grants Premium to someone who cancelled, or
 * silently keeps charging for nothing, so each rule is pinned here rather than
 * discovered through a live webhook.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  isLiveSubscriptionStatus,
  subscriptionStateFromEvent,
} from "@/lib/billing/stripe-events";

const GO_PRICE = "price_go_test";
const PREMIUM_PRICE = "price_premium_test";
const USER = "user_" + "a".repeat(32);
const CUSTOMER = "cus_test";

beforeEach(() => {
  process.env.STRIPE_PRICE_GO = GO_PRICE;
  process.env.STRIPE_PRICE_PREMIUM = PREMIUM_PRICE;
});

afterEach(() => {
  delete process.env.STRIPE_PRICE_GO;
  delete process.env.STRIPE_PRICE_PREMIUM;
});

function subscriptionEvent(
  type: string,
  opts: {
    status?: string;
    price?: string;
    periodEnd?: number;
    created?: number;
    metadata?: Record<string, string>;
  } = {}
) {
  return {
    id: "evt_1",
    type,
    created: opts.created ?? 1_700_000_000,
    data: {
      object: {
        id: "sub_1",
        object: "subscription",
        customer: CUSTOMER,
        status: opts.status ?? "active",
        metadata: opts.metadata ?? { user_id: USER },
        items: {
          data: [
            {
              id: "si_1",
              object: "subscription_item",
              current_period_end: opts.periodEnd ?? 1_700_086_400,
              price: { id: opts.price ?? GO_PRICE, object: "price" },
            },
          ],
        },
      },
    },
  };
}

describe("subscription events", () => {
  it("sets Go on an active subscription", () => {
    expect(subscriptionStateFromEvent(subscriptionEvent("customer.subscription.created"))).toMatchObject({
      kind: "set",
      userId: USER,
      customerId: CUSTOMER,
      planId: "go",
      renewsAt: 1_700_086_400,
      eventAt: 1_700_000_000,
    });
  });

  it("sets Premium from the premium price, not the plan name", () => {
    const state = subscriptionStateFromEvent(
      subscriptionEvent("customer.subscription.updated", { price: PREMIUM_PRICE })
    );
    expect(state).toMatchObject({ kind: "set", planId: "premium" });
  });

  it("treats a trial as paid", () => {
    expect(
      subscriptionStateFromEvent(subscriptionEvent("customer.subscription.created", { status: "trialing" }))
    ).toMatchObject({ kind: "set", planId: "go" });
  });

  it("holds paid-through access on a payment problem", () => {
    for (const status of ["past_due", "incomplete"]) {
      expect(
        subscriptionStateFromEvent(subscriptionEvent("customer.subscription.updated", { status }))
      ).toMatchObject({ kind: "hold", userId: USER, customerId: CUSTOMER });
    }
  });

  it("clears terminal unpaid subscriptions and records the payment problem", () => {
    expect(subscriptionStateFromEvent(subscriptionEvent("customer.subscription.updated", { status: "unpaid" })))
      .toMatchObject({ kind: "clear", status: "unpaid", paymentFailed: true });
  });

  it("clears on deletion even when Stripe no longer includes a recognized price", () => {
    expect(subscriptionStateFromEvent(subscriptionEvent("customer.subscription.deleted", { price: "price_other" })))
      .toMatchObject({ kind: "clear", status: "canceled", subscriptionId: "sub_1" });
  });

  it("ignores a price this app does not sell", () => {
    // Another product on the same Stripe account must not grant a plan.
    expect(
      subscriptionStateFromEvent(subscriptionEvent("customer.subscription.updated", { price: "price_other" }))
    ).toBeNull();
  });

  it("ignores event types it does not handle", () => {
    expect(subscriptionStateFromEvent({ id: "evt", type: "customer.created", data: { object: {} } })).toBeNull();
    expect(subscriptionStateFromEvent(null)).toBeNull();
    expect(subscriptionStateFromEvent({ type: "invoice.paid" })).toBeNull();
  });

  it("finds the account by customer when the metadata is gone", () => {
    const state = subscriptionStateFromEvent(subscriptionEvent("customer.subscription.updated", { metadata: {} }));
    expect(state).toMatchObject({ kind: "set", userId: null, customerId: CUSTOMER });
  });

  it("copes with a subscription whose items are missing", () => {
    const event = subscriptionEvent("customer.subscription.updated");
    (event.data.object as Record<string, unknown>).items = {};
    expect(subscriptionStateFromEvent(event)).toBeNull();
  });

  it("reads a period end that arrives on the subscription itself", () => {
    // An endpoint configured for an older API version sends it there.
    const event = subscriptionEvent("customer.subscription.updated");
    const obj = event.data.object as { items: { data: Record<string, unknown>[] } } & Record<string, unknown>;
    obj.items.data[0]!.current_period_end = undefined;
    obj.current_period_end = 1_700_090_000;
    expect(subscriptionStateFromEvent(event)).toMatchObject({ renewsAt: 1_700_090_000 });
  });

  it("reads a period end that arrives as a numeric string", () => {
    // A webhook body is untrusted; the two forms are the same instant.
    const event = subscriptionEvent("customer.subscription.updated");
    const items = (event.data.object as { items: { data: Record<string, unknown>[] } }).items;
    items.data[0]!.current_period_end = "1700086400";
    expect(subscriptionStateFromEvent(event)).toMatchObject({ renewsAt: 1_700_086_400 });
  });
});

describe("isLiveSubscriptionStatus", () => {
  it("counts every status that still owes or entitles", () => {
    for (const status of ["active", "trialing", "past_due", "unpaid", "incomplete", "paused"]) {
      expect(isLiveSubscriptionStatus(status)).toBe(true);
    }
  });

  it("lets a subscription that is over be replaced", () => {
    for (const status of ["canceled", "incomplete_expired", "ended"]) {
      expect(isLiveSubscriptionStatus(status)).toBe(false);
    }
  });

  it("treats a missing status as not live", () => {
    expect(isLiveSubscriptionStatus(null)).toBe(false);
    expect(isLiveSubscriptionStatus(undefined)).toBe(false);
  });
});

describe("checkout.session.completed", () => {
  it("binds the customer from the session", () => {
    const event = {
      id: "evt_checkout",
      type: "checkout.session.completed",
      created: 1_700_000_100,
      data: {
        object: {
          id: "cs_1",
          object: "checkout.session",
          customer: CUSTOMER,
          client_reference_id: USER,
          metadata: { user_id: USER },
        },
      },
    };
    expect(subscriptionStateFromEvent(event)).toMatchObject({
      kind: "bind",
      userId: USER,
      customerId: CUSTOMER,
      eventAt: 1_700_000_100,
    });
  });
});

describe("invoice.paid", () => {
  function invoiceEvent(opts: { price?: string; periodEnd?: number; status?: string; subscriptionMeta?: boolean } = {}) {
    return {
      id: "evt_invoice",
      type: "invoice.paid",
      created: 1_700_000_200,
      data: {
        object: {
          id: "in_1",
          object: "invoice",
          customer: CUSTOMER,
          parent: {
            type: "subscription_details",
            subscription_details: {
              subscription: "sub_1",
              metadata: opts.subscriptionMeta === false ? {} : { user_id: USER },
            },
          },
          lines: {
            data: [
              {
                id: "il_1",
                object: "line_item",
                pricing: { type: "price_details", price_details: { price: opts.price ?? GO_PRICE } },
                period: { start: 1_700_000_000, end: opts.periodEnd ?? 1_700_086_400 },
              },
            ],
          },
        },
      },
    };
  }

  it("renews from the invoice line period", () => {
    expect(subscriptionStateFromEvent(invoiceEvent())).toMatchObject({
      kind: "set",
      userId: USER,
      customerId: CUSTOMER,
      planId: "go",
      renewsAt: 1_700_086_400,
      eventAt: 1_700_000_200,
    });
  });

  it("takes the latest period when an invoice has several lines", () => {
    const event = invoiceEvent();
    const lines = (event.data.object as { lines: { data: unknown[] } }).lines.data;
    lines.push({
      id: "il_2",
      object: "line_item",
      pricing: { type: "price_details", price_details: { price: GO_PRICE } },
      period: { start: 1_700_000_000, end: 1_700_100_000 },
    });
    lines.unshift({
      id: "il_0",
      object: "line_item",
      pricing: { type: "price_details", price_details: { price: GO_PRICE } },
      period: { start: 1_700_000_000, end: 1_700_050_000 },
    });
    expect(subscriptionStateFromEvent(event)).toMatchObject({ renewsAt: 1_700_100_000 });
  });

  it("chooses the billed plan and its period over credits and unrelated lines", () => {
    const event = invoiceEvent();
    const lines = (event.data.object as { lines: { data: unknown[] } }).lines.data;
    lines.push(
      { amount: -100, price: PREMIUM_PRICE, period: { end: 1_700_086_400 } },
      { amount: 200, price: "price_other", period: { end: 1_800_000_000 } },
      { amount: 300, price: PREMIUM_PRICE, subscription: "sub_other", period: { end: 1_900_000_000 } },
    );
    expect(subscriptionStateFromEvent(event)).toMatchObject({ planId: "go", renewsAt: 1_700_086_400 });
  });

  it("ignores an invoice for a price this app does not sell", () => {
    expect(subscriptionStateFromEvent(invoiceEvent({ price: "price_other" }))).toBeNull();
  });

  it("falls back to the customer when the invoice has no user metadata", () => {
    expect(subscriptionStateFromEvent(invoiceEvent({ subscriptionMeta: false }))).toMatchObject({
      kind: "set",
      userId: null,
      customerId: CUSTOMER,
    });
  });

  it("reads the legacy invoice shape (price on the line, subscription object)", () => {
    // An endpoint pinned to an older API version has no `parent` and no
    // `pricing.price_details`; the price sits on the line and the
    // subscription object carries the metadata.
    const event = {
      id: "evt_invoice_legacy",
      type: "invoice.paid",
      created: 1_700_000_300,
      data: {
        object: {
          id: "in_old",
          object: "invoice",
          customer: CUSTOMER,
          subscription: { id: "sub_1", metadata: { user_id: USER } },
          lines: {
            data: [
              {
                id: "il_old",
                object: "line_item",
                price: { id: PREMIUM_PRICE, object: "price" },
                period: { start: 1_700_000_000, end: 1_700_200_000 },
              },
            ],
          },
        },
      },
    };
    expect(subscriptionStateFromEvent(event)).toMatchObject({
      kind: "set",
      planId: "premium",
      renewsAt: 1_700_200_000,
      userId: USER,
    });
  });

  it("takes the plan from the line that ends last on a plan switch", () => {
    // A mid-cycle switch prorates: the old plan's line ends at the switch,
    // the new plan's line ends at the period end. The later end is the
    // subscription now being paid into.
    const event = invoiceEvent();
    const lines = (event.data.object as { lines: { data: unknown[] } }).lines.data;
    lines[0] = {
      id: "il_old",
      object: "line_item",
      pricing: { type: "price_details", price_details: { price: GO_PRICE } },
      period: { start: 1_699_000_000, end: 1_700_010_000 },
    };
    lines.push({
      id: "il_new",
      object: "line_item",
      pricing: { type: "price_details", price_details: { price: PREMIUM_PRICE } },
      period: { start: 1_700_010_000, end: 1_700_086_400 },
    });
    expect(subscriptionStateFromEvent(event)).toMatchObject({
      kind: "set",
      planId: "premium",
      renewsAt: 1_700_086_400,
    });
  });
});

describe("multi-item subscriptions", () => {
  it.each([false, true])("uses the newest recognized item regardless of order (reversed: %s)", (reverse) => {
    for (const [oldPrice, newPrice, expected] of [
      [GO_PRICE, PREMIUM_PRICE, "premium"], [PREMIUM_PRICE, GO_PRICE, "go"],
    ] as const) {
      const event = subscriptionEvent("customer.subscription.updated");
      const items = (event.data.object as { items: { data: Record<string, unknown>[] } }).items;
      items.data = [
        { created: 100, price: { id: oldPrice }, current_period_end: 300 },
        { created: 200, price: { id: newPrice }, current_period_end: 400 },
      ];
      if (reverse) items.data.reverse();
      expect(subscriptionStateFromEvent(event)).toMatchObject({ kind: "set", planId: expected, renewsAt: 400 });
      items.data.forEach((item) => { item.created = 100; });
      expect(subscriptionStateFromEvent(event)).toMatchObject({ kind: "hold", planId: null });
    }
  });

  it("reads the sold price when a second item is present", () => {
    // During a switch an event can briefly hold the old price and its
    // replacement. The sold item decides the plan, not item order.
    const event = subscriptionEvent("customer.subscription.updated", {
      price: "price_other",
    });
    const items = (event.data.object as { items: { data: Record<string, unknown>[] } }).items;
    items.data.push({
      id: "si_2",
      object: "subscription_item",
      current_period_end: 1_700_300_000,
      price: { id: PREMIUM_PRICE, object: "price" },
    });
    expect(subscriptionStateFromEvent(event)).toMatchObject({
      kind: "set",
      planId: "premium",
    });
  });
});
