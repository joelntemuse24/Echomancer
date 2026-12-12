/**
 * The webhook is the only thing that turns money into a plan, and Stripe calls
 * it more than once. These go through the real handler with a real signature,
 * against the in-memory database, so the ordering rule and the signature wall
 * are both exercised where they run.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Stripe from "stripe";
import { execute, queryOne } from "@/lib/turso";
import { ensureBillingSchema } from "@/lib/billing/store";
import { resetDatabase, buildRequest } from "@/test/harness";

const SECRET = "whsec_test_secret";
const GO_PRICE = "price_go_test";
const USER = "user_" + "a".repeat(32);
const CUSTOMER = "cus_test";

const stripe = new Stripe("sk_test_dummy");

beforeEach(async () => {
  process.env.STRIPE_SECRET_KEY = "sk_test_dummy";
  process.env.STRIPE_WEBHOOK_SECRET = SECRET;
  process.env.STRIPE_PRICE_GO = GO_PRICE;
  process.env.STRIPE_PRICE_PREMIUM = "price_premium_test";
  await resetDatabase();
  await ensureBillingSchema();
  await execute(
    `INSERT INTO users (id, google_sub, email, name, email_verified)
     VALUES (?, ?, ?, ?, 1)`,
    [USER, `sub-${USER}`, "ada@example.com", "Ada"]
  );
});

afterEach(() => {
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.STRIPE_WEBHOOK_SECRET;
  delete process.env.STRIPE_PRICE_GO;
  delete process.env.STRIPE_PRICE_PREMIUM;
});

function subscriptionEvent(
  type: string,
  opts: { status?: string; periodEnd?: number; created?: number } = {}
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
        metadata: { user_id: USER },
        items: {
          data: [
            {
              id: "si_1",
              object: "subscription_item",
              current_period_end: opts.periodEnd ?? 1_700_086_400,
              price: { id: GO_PRICE, object: "price" },
            },
          ],
        },
      },
    },
  };
}

async function deliver(event: unknown, signature?: string) {
  const payload = JSON.stringify(event);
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

    // A genuinely newer one does restore it.
    await deliver(subscriptionEvent("customer.subscription.updated", { created: 1_700_003_000 }));
    expect((await planRow())?.plan_id).toBe("go");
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
    const payload = JSON.stringify(subscriptionEvent("customer.subscription.created"));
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

  it("lets the first same-second event win, so a replay cannot undo a deletion", async () => {
    // Stripe's `created` is second-granularity and one purchase produces
    // several events in the same second, delivered in any order. A deleted
    // event and a replayed active update sharing that second must not
    // see-saw the plan.
    const at = 1_700_005_000;
    await deliver(subscriptionEvent("customer.subscription.created", { created: at }));
    expect((await planRow())?.plan_id).toBe("go");
    await deliver(subscriptionEvent("customer.subscription.deleted", { created: at }));
    expect((await planRow())?.plan_id).toBe("go");
    await deliver(subscriptionEvent("customer.subscription.updated", { created: at + 1 }));
    expect((await planRow())?.plan_id).toBe("go");
    await deliver(subscriptionEvent("customer.subscription.deleted", { created: at + 2 }));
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
});
