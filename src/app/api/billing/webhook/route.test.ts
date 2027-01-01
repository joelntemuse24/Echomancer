/**
 * The webhook is the only thing that turns money into a plan, and Stripe calls
 * it more than once. These go through the real handler with a real signature,
 * against a shared in-memory database, so the ordering rule and the signature wall
 * are both exercised where they run.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Stripe from "stripe";
import { closeTursoClient, execute, queryOne } from "@/lib/turso";
import { bindBillingCustomer, clearBillingCustomer, ensureBillingSchema, getBillingAccount, getPlan, getPlanIdNoMigrate } from "@/lib/billing/store";
import { resetDatabase, buildRequest } from "@/test/harness";

const SECRET = "whsec_test_secret";
const GO_PRICE = "price_go_test";
const USER = "user_" + "a".repeat(32);
const CUSTOMER = "cus_test";

const stripe = new Stripe("sk_test_dummy");
const databaseUrl = process.env.TURSO_DATABASE_URL;

beforeEach(async () => {
  // libSQL opens a new connection for each interactive transaction.
  process.env.TURSO_DATABASE_URL = "file::memory:?cache=shared";
  process.env.STRIPE_SECRET_KEY = "sk_test_dummy";
  process.env.STRIPE_WEBHOOK_SECRET = SECRET;
  process.env.STRIPE_PRICE_GO = GO_PRICE;
  process.env.STRIPE_PRICE_PREMIUM = "price_premium_test";
  await resetDatabase();
  await ensureBillingSchema();
  await execute("DROP TRIGGER IF EXISTS fail_billing");
  for (const table of ["billing_events", "billing_retired_subscriptions", "billing_retired_customers", "users"]) {
    await execute(`DELETE FROM ${table}`);
  }
  await execute(
    `INSERT INTO users (id, google_sub, email, name, email_verified)
     VALUES (?, ?, ?, ?, 1)`,
    [USER, `sub-${USER}`, "ada@example.com", "Ada"]
  );
});

afterEach(async () => {
  await closeTursoClient();
  if (databaseUrl === undefined) delete process.env.TURSO_DATABASE_URL;
  else process.env.TURSO_DATABASE_URL = databaseUrl;
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.STRIPE_WEBHOOK_SECRET;
  delete process.env.STRIPE_PRICE_GO;
  delete process.env.STRIPE_PRICE_PREMIUM;
});

function subscriptionEvent(
  type: string,
  opts: { status?: string; periodEnd?: number; created?: number; subscriptionId?: string; customer?: string; price?: string; live?: boolean } = {}
) {
  return {
    id: `evt_${type}_${opts.created ?? 0}_${opts.subscriptionId ?? "sub_1"}`,
    livemode: opts.live ?? false,
    type,
    created: opts.created ?? 1_700_000_000,
    data: {
      object: {
        id: opts.subscriptionId ?? "sub_1",
        object: "subscription",
        customer: opts.customer ?? CUSTOMER,
        status: opts.status ?? "active",
        metadata: { user_id: USER },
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

async function deliver(event: unknown, signature?: string) {
  const payload = JSON.stringify({ livemode: false, ...(event as object) }, null, 2);
  const header =
    signature ??
    stripe.webhooks.generateTestHeaderString({ payload, secret: SECRET });
  const { POST } = await import("./route");
  return POST(
    await buildRequest("http://localhost/api/billing/webhook", {
      method: "POST",
      headers: { "stripe-signature": header, "content-type": "application/json" },
      rawBody: payload,
    })
  );
}

async function planRow() {
  return queryOne<{
    plan_id: string | null;
    plan_renews_at: number | null;
    billing_customer_id: string | null;
  }>(
    `SELECT plan_id, plan_renews_at, billing_customer_id FROM users WHERE id = ?`,
    [USER]
  );
}

describe("POST /api/billing/webhook", () => {
  it("writes the plan and the renewal onto the account", async () => {
    const response = await deliver(subscriptionEvent("customer.subscription.created"));
    expect(response.status).toBe(200);
    expect(await planRow()).toMatchObject({
      plan_id: "go",
      plan_renews_at: 1_700_086_400,
      billing_customer_id: CUSTOMER,
    });
  });

  it("applies a replayed event once, with the same result", async () => {
    const event = subscriptionEvent("customer.subscription.created");
    await deliver(event);
    const first = await planRow();
    await deliver(event);
    expect(await planRow()).toEqual(first);
  });

  it("clears the plan when the subscription is deleted", async () => {
    await deliver(subscriptionEvent("customer.subscription.created"));
    const response = await deliver(
      subscriptionEvent("customer.subscription.deleted", { created: 1_700_001_000 })
    );
    expect(response.status).toBe(200);
    expect(await planRow()).toMatchObject({ plan_id: null, billing_customer_id: CUSTOMER });
  });

  it("does not let an older update re-grant a cancelled plan", async () => {
    // Stripe can deliver out of order. A late `updated` from before the
    // cancellation must not restore Premium.
    await deliver(subscriptionEvent("customer.subscription.deleted", { created: 1_700_002_000 }));
    await deliver(subscriptionEvent("customer.subscription.updated", { created: 1_700_001_000 }));
    expect((await planRow())?.plan_id).toBeNull();

    // The retired subscription cannot be restored by a later event.
    await deliver(subscriptionEvent("customer.subscription.updated", { created: 1_700_003_000 }));
    expect((await planRow())?.plan_id).toBeNull();
  });

  it("keeps the plan when checkout arrives after the subscription", async () => {
    // Both are created seconds apart and either can be delivered first. A
    // later checkout timestamp must not be able to hide the plan.
    await deliver(subscriptionEvent("customer.subscription.created", { created: 1_700_000_000 }));
    const checkout = {
      id: "evt_checkout",
      type: "checkout.session.completed",
      created: 1_700_000_500,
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
    expect((await deliver(checkout)).status).toBe(200);
    expect(await planRow()).toMatchObject({
      plan_id: "go",
      billing_customer_id: CUSTOMER,
    });
  });

  it("rejects a bad signature without touching the account", async () => {
    const response = await deliver(
      subscriptionEvent("customer.subscription.created"),
      "t=1700000000,v1=deadbeef"
    );
    expect(response.status).toBe(400);
    expect(await planRow()).toMatchObject({ plan_id: null, billing_customer_id: null });
  });

  it("rejects a payload signed with the wrong secret", async () => {
    const payload = JSON.stringify(subscriptionEvent("customer.subscription.created"), null, 2);
    const header = stripe.webhooks.generateTestHeaderString({
      payload,
      secret: "whsec_wrong",
    });
    const response = await deliver(JSON.parse(payload), header);
    expect(response.status).toBe(400);
    expect((await planRow())?.plan_id).toBeNull();
  });

  it("is a 503 when the webhook secret is not configured", async () => {
    delete process.env.STRIPE_WEBHOOK_SECRET;
    const response = await deliver(subscriptionEvent("customer.subscription.created"));
    expect(response.status).toBe(503);
  });

  it("answers 2xx for an event it does not handle, so Stripe stops retrying", async () => {
    const response = await deliver({
      id: "evt_other",
      type: "customer.created",
      created: 1_700_000_000,
      data: { object: { id: "cus_1", object: "customer" } },
    });
    expect(response.status).toBe(200);
    expect((await planRow())?.plan_id).toBeNull();
  });

  it("answers 2xx when the customer belongs to no account here", async () => {
    const event = subscriptionEvent("customer.subscription.created");
    (event.data.object as Record<string, unknown>).metadata = {};
    (event.data.object as Record<string, unknown>).customer = "cus_someone_else";
    const response = await deliver(event);
    expect(response.status).toBe(200);
    expect((await planRow())?.plan_id).toBeNull();
  });

  it("lets same-second cancellation supersede an active event", async () => {
    const created = 1_700_005_000;
    const active = subscriptionEvent("customer.subscription.created", { created });
    const deleted = subscriptionEvent("customer.subscription.deleted", { created });
    await deliver(active);
    expect((await planRow())?.plan_id).toBe("go");
    await deliver(deleted);
    await deliver(active);
    expect((await planRow())?.plan_id).toBeNull();

  });

  it("keeps a cancellation delivered first even when the active event shares its timestamp", async () => {
    const created = 1_700_005_000;
    await deliver(subscriptionEvent("customer.subscription.deleted", { created }));
    await deliver(subscriptionEvent("customer.subscription.created", { created }));
    expect((await planRow())?.plan_id).toBeNull();
  });

  it("grants the plan to the metadata account only when a customer is shared", async () => {
    // Two rows bound to one customer id must not both receive the plan:
    // metadata names the account, the customer is only a fallback.
    const OTHER = "user_" + "c".repeat(32);
    await execute(
      `INSERT INTO users (id, google_sub, email, name, email_verified, billing_customer_id)
       VALUES (?, ?, ?, ?, 1, ?)`,
      [OTHER, `sub-${OTHER}`, "other@example.com", "Other", CUSTOMER]
    );
    await deliver(subscriptionEvent("customer.subscription.created", { created: 1_700_006_000 }));
    expect((await planRow())?.plan_id).toBe("go");
    const other = await queryOne<{ plan_id: string | null }>(
      `SELECT plan_id FROM users WHERE id = ?`,
      [OTHER]
    );
    expect(other?.plan_id).toBeNull();
  });

  it("binds the customer to the metadata account only", async () => {
    const OTHER = "user_" + "d".repeat(32);
    await execute(
      `INSERT INTO users (id, google_sub, email, name, email_verified, billing_customer_id)
       VALUES (?, ?, ?, ?, 1, ?)`,
      [OTHER, `sub-${OTHER}`, "other2@example.com", "Other2", "cus_shared"]
    );
    const checkout = {
      id: "evt_checkout_bind",
      type: "checkout.session.completed",
      created: 1_700_007_000,
      data: {
        object: {
          id: "cs_9",
          object: "checkout.session",
          customer: "cus_shared",
          client_reference_id: USER,
          metadata: { user_id: USER },
        },
      },
    };
    await deliver(checkout);
    expect((await planRow())?.billing_customer_id).toBe("cus_shared");
    const other = await queryOne<{ billing_customer_id: string | null }>(
      `SELECT billing_customer_id FROM users WHERE id = ?`,
      [OTHER]
    );
    expect(other?.billing_customer_id).toBe("cus_shared");
  });

  it("keeps the stored renewal when a set event carries no period end", async () => {
    await deliver(
      subscriptionEvent("customer.subscription.created", {
        created: 1_700_008_000,
        periodEnd: 1_700_086_400,
      })
    );
    const noPeriod = subscriptionEvent("customer.subscription.updated", {
      created: 1_700_009_000,
    });
    const item = (noPeriod.data.object as { items: { data: Record<string, unknown>[] } })
      .items.data[0]!;
    delete item.current_period_end;
    await deliver(noPeriod);
    expect(await planRow()).toMatchObject({
      plan_id: "go",
      plan_renews_at: 1_700_086_400,
    });
  });

  it("ignores other-mode events before deduplication", async () => {
    const live = subscriptionEvent("customer.subscription.created", { live: true });
    expect(await (await deliver(live)).json()).toMatchObject({ ignored: true });
    expect((await planRow())?.plan_id).toBeNull();
    expect(await queryOne("SELECT event_id FROM billing_events")).toBeNull();
    await deliver({ ...live, livemode: false });
    expect((await planRow())?.plan_id).toBe("go");
  });

  it("keeps missing owners replayable and does not warn for stale or duplicate events", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const missing = subscriptionEvent("customer.subscription.created", { customer: "cus_unknown", created: 1 });
      (missing.data.object as Record<string, unknown>).metadata = {};
      expect((await deliver(missing)).status).toBe(200);
      expect(await queryOne("SELECT event_id FROM billing_events WHERE event_id = ?", [missing.id])).toBeNull();
      await execute("UPDATE users SET billing_customer_id = ? WHERE id = ?", ["cus_unknown", USER]);
      expect((await deliver(missing)).status).toBe(200);
      expect((await planRow())?.plan_id).toBe("go");
      await execute("UPDATE users SET billing_customer_id = ? WHERE id = ?", [CUSTOMER, USER]);
      const present = subscriptionEvent("customer.subscription.created", { created: 3 });
      await deliver(present);
      await deliver(present);
      await deliver(subscriptionEvent("customer.subscription.updated", { created: 2 }));
      await deliver(subscriptionEvent("customer.subscription.updated", { customer: "cus_wrong", created: 4 }));
      expect(warn.mock.calls.filter(([msg]) => String(msg).includes("NO_MATCH"))).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("rolls back the event ledger when the account write fails", async () => {
    const event = subscriptionEvent("customer.subscription.created");
    await execute("CREATE TRIGGER fail_billing BEFORE UPDATE ON users BEGIN SELECT RAISE(ABORT, 'write failed'); END");
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect((await deliver(event)).status).toBe(500);
    } finally {
      log.mockRestore();
    }
    expect(await queryOne("SELECT event_id FROM billing_events")).toBeNull();
    await execute("DROP TRIGGER fail_billing");
    expect((await deliver(event)).status).toBe(200);
    expect((await planRow())?.plan_id).toBe("go");
    await deliver(event);
    expect((await planRow())?.plan_id).toBe("go");
  });

  it("keeps paid-through access during collection problems and restores it on payment", async () => {
    const at = 1_700_000_000;
    const end = at + 1000;
    await deliver(subscriptionEvent("customer.subscription.created", { created: at, periodEnd: end }));
    const invoice = (type: string, created: number) => ({ id: type, type, created, data: { object: {
      customer: CUSTOMER, subscription: "sub_1", lines: { data: [{ price: GO_PRICE, period: { end: end + 1000 } }] },
    } } });
    for (const [index, type] of ["invoice.payment_failed", "invoice.payment_action_required"].entries()) {
      await deliver(invoice(type, at + 1 + index));
      expect(await getBillingAccount(USER)).toMatchObject({ planId: "go", renewsAt: end, paymentFailed: true });
    }
    await deliver(subscriptionEvent("customer.subscription.updated", { created: at + 3, status: "past_due", periodEnd: end + 1000 }));
    await deliver(subscriptionEvent("customer.subscription.updated", { created: at + 4, periodEnd: end + 1000 }));
    expect(await getBillingAccount(USER)).toMatchObject({ planId: "go", renewsAt: end, paymentFailed: true });
    expect((await getPlan(USER, end * 1000 - 1)).id).toBe("go");
    expect((await getPlan(USER, end * 1000)).id).toBe("standard");
    await deliver(invoice("invoice.paid", at + 4));
    expect(await getBillingAccount(USER)).toMatchObject({ planId: "go", renewsAt: end + 1000, paymentFailed: false });
  });

  it("handles upgrades, downgrades, explicit and period-end cancellation, pause and resume", async () => {
    const at = 1_700_000_000;
    const end = at + 1000;
    await deliver(subscriptionEvent("customer.subscription.created", { created: at, periodEnd: end }));
    await deliver(subscriptionEvent("customer.subscription.updated", { created: at + 1, periodEnd: end, price: "price_premium_test" }));
    expect((await getPlan(USER, at * 1000)).id).toBe("premium");
    const downgrade = subscriptionEvent("customer.subscription.updated", { created: at + 2, periodEnd: end });
    Object.assign(downgrade.data.object, { cancel_at: end - 100 });
    await deliver(downgrade);
    expect(await getBillingAccount(USER)).toMatchObject({ planId: "go", renewsAt: end, cancelAt: end - 100 });
    expect(await getPlanIdNoMigrate(USER, (end - 100) * 1000)).toBe("standard");
    const periodEnd = subscriptionEvent("customer.subscription.updated", { created: at + 3, periodEnd: end });
    Object.assign(periodEnd.data.object, { cancel_at_period_end: true });
    await deliver(periodEnd);
    expect(await getBillingAccount(USER)).toMatchObject({ cancelAt: end });
    await deliver(subscriptionEvent("customer.subscription.paused", { created: at + 4, periodEnd: end }));
    expect(await getBillingAccount(USER)).toMatchObject({ planId: null, status: "paused" });
    await deliver(subscriptionEvent("customer.subscription.resumed", { created: at + 5, periodEnd: end }));
    expect(await getBillingAccount(USER)).toMatchObject({ planId: "go", status: "active", cancelAt: null });
  });

  it("preserves manual grants through checkout, termination and stale customer replacement", async () => {
    const at = 1_700_000_000;
    await execute("UPDATE users SET plan_id = 'premium', plan_renews_at = ? WHERE id = ?", [at + 500, USER]);
    await bindBillingCustomer(USER, 0, CUSTOMER);
    expect(await getBillingAccount(USER)).toMatchObject({ planId: null, customerId: CUSTOMER });
    await deliver(subscriptionEvent("customer.subscription.created", { created: at, periodEnd: at + 1000 }));
    expect(await getPlanIdNoMigrate(USER, at * 1000)).toBe("premium");
    expect((await getPlan(USER, (at + 500) * 1000)).id).toBe("go");
    await deliver(subscriptionEvent("customer.subscription.deleted", { created: at + 1 }));
    expect(await getPlanIdNoMigrate(USER, at * 1000)).toBe("premium");
    await execute("UPDATE users SET billing_checkout_attempt = 'old', billing_checkout_plan = 'go', billing_checkout_origin = 'old', billing_checkout_session_id = 'old' WHERE id = ?", [USER]);
    await clearBillingCustomer(USER, CUSTOMER);
    expect(await getBillingAccount(USER)).toMatchObject({ customerId: null, customerGeneration: 1, subscriptionId: null, planId: null, renewsAt: null, status: null, cancelAt: null, paymentFailed: false, checkoutAttempt: null, checkoutPlan: null, checkoutOrigin: null, checkoutSessionId: null });
    await deliver(subscriptionEvent("customer.subscription.updated", { created: at + 2 }));
    await bindBillingCustomer(USER, 0, "cus_new");
    expect((await getBillingAccount(USER))?.customerId).toBeNull();
    await bindBillingCustomer(USER, 1, "cus_new");
    await deliver(subscriptionEvent("customer.subscription.created", { created: at + 3, subscriptionId: "sub_new", customer: "cus_new" }));
    await deliver(subscriptionEvent("customer.subscription.deleted", { created: at + 4 }));
    expect(await getBillingAccount(USER)).toMatchObject({ subscriptionId: "sub_new", customerId: "cus_new", planId: "go" });
    expect(await getPlanIdNoMigrate(USER, at * 1000)).toBe("premium");
  });

  it("rejects events from superseded checkout attempts and customer generations", async () => {
    await bindBillingCustomer(USER, 0, CUSTOMER);
    await execute("UPDATE users SET billing_checkout_attempt = 'current' WHERE id = ?", [USER]);
    for (const [index, generation, attempt] of [
      [1, "0", "old"], [2, "1", "current"], [3, "0", "current"],
    ] as const) {
      const event = subscriptionEvent("customer.subscription.created", { created: index });
      Object.assign(event.data.object.metadata, {
        billing_customer_generation: generation,
        billing_checkout_attempt: attempt,
      });
      const response = await deliver(event);
      expect(response.status).toBe(200);
      expect((await planRow())?.plan_id).toBe(index === 3 ? "go" : null);
    }
  });

  it("replaces stale Polar customer and subscription ids despite their old clock", async () => {
    await execute(
      `UPDATE users SET billing_customer_id = ?, billing_subscription_id = ?,
         billing_status = 'active', plan_id = 'premium', plan_renews_at = ?,
         billing_event_at = ? WHERE id = ?`,
      ["11111111-2222-4333-8444-555555555555", "22222222-3333-4444-8555-666666666666",
       1_800_000_000, 1_800_000_000_000, USER]
    );
    const response = await deliver(subscriptionEvent("customer.subscription.created", {
      customer: "cus_new", subscriptionId: "sub_new", created: 1_700_000_000,
    }));
    expect(response.status).toBe(200);
    expect(await getBillingAccount(USER)).toMatchObject({
      customerId: "cus_new", subscriptionId: "sub_new", planId: "go", status: "active",
    });
  });

  it("rejects a newer update for a retired subscription on the same customer", async () => {
    await deliver(subscriptionEvent("customer.subscription.created", { created: 100 }));
    await deliver(subscriptionEvent("customer.subscription.deleted", { created: 101 }));
    await deliver(subscriptionEvent("customer.subscription.created", { created: 102, subscriptionId: "sub_new" }));
    await deliver(subscriptionEvent("customer.subscription.updated", { created: 103, price: "price_premium_test" }));
    expect(await getBillingAccount(USER)).toMatchObject({ subscriptionId: "sub_new", planId: "go" });
  });
});
