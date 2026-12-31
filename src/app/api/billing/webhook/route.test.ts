/**
 * The webhook is the only thing that turns money into a plan, and Polar
 * calls it more than once. These go through the real handler with a real
 * standard-webhooks signature, against a shared in-memory database, so the
 * ordering rule and the signature wall are both exercised where they run.
 */

import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeTursoClient, execute, queryOne } from "@/lib/turso";
import { ensureBillingSchema, getBillingAccount, getPlan, getPlanIdNoMigrate } from "@/lib/billing/store";
import { resetDatabase, buildRequest } from "@/test/harness";

const SECRET = "whsec_test_webhook_secret";
const GO_PRODUCT = "product-go-test";
const PREMIUM_PRODUCT = "product-premium-test";
const USER = "user_" + "a".repeat(32);
const CUSTOMER = "polar-customer-1";
const SUBSCRIPTION = "polar-subscription-1";
const BASE_MS = 1_700_000_000_000;

const databaseUrl = process.env.TURSO_DATABASE_URL;

beforeEach(async () => {
  process.env.TURSO_DATABASE_URL = "file::memory:?cache=shared";
  process.env.POLAR_ACCESS_TOKEN = "test-token";
  process.env.POLAR_WEBHOOK_SECRET = SECRET;
  process.env.POLAR_PRODUCT_GO = GO_PRODUCT;
  process.env.POLAR_PRODUCT_PREMIUM = PREMIUM_PRODUCT;
  await resetDatabase();
  await ensureBillingSchema();
  await execute("DROP TRIGGER IF EXISTS fail_billing");
  for (const table of ["billing_events", "billing_retired_subscriptions", "users"]) {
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
  delete process.env.POLAR_ACCESS_TOKEN;
  delete process.env.POLAR_WEBHOOK_SECRET;
  delete process.env.POLAR_PRODUCT_GO;
  delete process.env.POLAR_PRODUCT_PREMIUM;
});

function subscriptionPayload(
  type: string,
  opts: {
    status?: string;
    product?: string;
    atMs?: number;
    periodEndMs?: number;
    cancelAtPeriodEnd?: boolean;
    endsAtMs?: number | null;
    customerId?: string;
    externalId?: string | null;
    subscriptionId?: string;
    modifiedAtMs?: number | null;
  } = {}
) {
  const atMs = opts.atMs ?? BASE_MS;
  const customerId = opts.customerId ?? CUSTOMER;
  return {
    type,
    timestamp: new Date(atMs).toISOString(),
    api_version: "2026-10",
    data: {
      id: opts.subscriptionId ?? SUBSCRIPTION,
      modified_at:
        opts.modifiedAtMs == null ? null : new Date(opts.modifiedAtMs).toISOString(),
      status: opts.status ?? "active",
      current_period_start: new Date(atMs).toISOString(),
      current_period_end: new Date(opts.periodEndMs ?? atMs + 86_400_000).toISOString(),
      cancel_at_period_end: opts.cancelAtPeriodEnd ?? false,
      canceled_at: null,
      ends_at: opts.endsAtMs == null ? null : new Date(opts.endsAtMs).toISOString(),
      ended_at: null,
      customer_id: customerId,
      product_id: opts.product ?? GO_PRODUCT,
      metadata: { user_id: USER },
      customer: {
        id: customerId,
        external_id: opts.externalId === undefined ? USER : opts.externalId,
        email: "ada@example.com",
        metadata: {},
      },
    },
  };
}

function sign(body: string, deliveryId: string, secret: string, timestampSec: number): string {
  const signature = createHmac("sha256", secret)
    .update(`${deliveryId}.${timestampSec}.${body}`)
    .digest("base64");
  return `v1,${signature}`;
}

let deliveryCounter = 0;

async function deliver(
  payload: unknown,
  opts: { deliveryId?: string; secret?: string; signed?: boolean } = {}
) {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
  const deliveryId = opts.deliveryId ?? `wh_delivery_${++deliveryCounter}`;
  const timestampSec = Math.floor(Date.now() / 1000);
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.signed !== false) {
    headers["webhook-id"] = deliveryId;
    headers["webhook-timestamp"] = String(timestampSec);
    headers["webhook-signature"] = sign(body, deliveryId, opts.secret ?? SECRET, timestampSec);
  }
  const { POST } = await import("./route");
  return POST(
    await buildRequest("http://localhost/api/billing/webhook", {
      method: "POST",
      headers,
      rawBody: body,
    })
  );
}

async function planRow() {
  return queryOne<{
    plan_id: string | null;
    plan_renews_at: number | null;
    billing_customer_id: string | null;
    billing_subscription_id: string | null;
    billing_status: string | null;
    billing_cancel_at: number | null;
    billing_payment_failed: number;
  }>(
    `SELECT plan_id, plan_renews_at, billing_customer_id, billing_subscription_id,
            billing_status, billing_cancel_at, billing_payment_failed FROM users WHERE id = ?`,
    [USER]
  );
}

describe("POST /api/billing/webhook", () => {
  it("writes the plan and the renewal onto the account", async () => {
    const response = await deliver(subscriptionPayload("subscription.active"));
    expect(response.status).toBe(200);
    expect(await planRow()).toMatchObject({
      plan_id: "go",
      plan_renews_at: (BASE_MS + 86_400_000) / 1000,
      billing_customer_id: CUSTOMER,
      billing_subscription_id: SUBSCRIPTION,
      billing_status: "active",
    });
  });

  it("applies a replayed delivery once, with the same result", async () => {
    const payload = subscriptionPayload("subscription.active");
    await deliver(payload, { deliveryId: "wh_duplicate" });
    const first = await planRow();
    await deliver(payload, { deliveryId: "wh_duplicate" });
    expect(await planRow()).toEqual(first);
    expect(await queryOne("SELECT event_id FROM billing_events WHERE event_id = 'wh_duplicate'")).toBeTruthy();
  });

  it("upgrades to the premium product on an updated subscription", async () => {
    await deliver(subscriptionPayload("subscription.active"));
    await deliver(
      subscriptionPayload("subscription.updated", { product: PREMIUM_PRODUCT, atMs: BASE_MS + 1000 })
    );
    expect((await getPlan(USER, BASE_MS)).id).toBe("premium");
  });

  it("rejects an unsigned POST without touching the account", async () => {
    const response = await deliver(subscriptionPayload("subscription.active"), { signed: false });
    expect(response.status).toBe(403);
    expect(await planRow()).toMatchObject({ plan_id: null, billing_customer_id: null });
  });

  it("rejects a payload signed with the wrong secret", async () => {
    const response = await deliver(subscriptionPayload("subscription.active"), { secret: "whsec_wrong_secret" });
    expect(response.status).toBe(403);
    expect((await planRow())?.plan_id).toBeNull();
  });

  it("is a 503 when the webhook secret is not configured", async () => {
    delete process.env.POLAR_WEBHOOK_SECRET;
    const response = await deliver(subscriptionPayload("subscription.active"));
    expect(response.status).toBe(503);
  });

  it("answers 2xx for an event it does not handle, so Polar stops retrying", async () => {
    const response = await deliver({
      type: "order.paid",
      timestamp: new Date(BASE_MS).toISOString(),
      api_version: "2026-10",
      data: { id: "order_1" },
    });
    expect(response.status).toBe(200);
    expect((await planRow())?.plan_id).toBeNull();
  });

  it("answers 2xx when the customer belongs to no account here", async () => {
    const response = await deliver(
      subscriptionPayload("subscription.active", {
        customerId: "polar-customer-else",
        externalId: "user_" + "z".repeat(32),
      })
    );
    expect(response.status).toBe(200);
    expect((await planRow())?.plan_id).toBeNull();
  });

  it("keeps access until the period end on a scheduled cancellation, then uncancels", async () => {
    const endMs = BASE_MS + 86_400_000;
    await deliver(subscriptionPayload("subscription.active"));
    await deliver(
      subscriptionPayload("subscription.canceled", {
        cancelAtPeriodEnd: true,
        endsAtMs: endMs,
        atMs: BASE_MS + 1000,
      })
    );
    expect(await getBillingAccount(USER)).toMatchObject({
      planId: "go",
      cancelAt: endMs / 1000,
    });
    expect((await getPlan(USER, endMs - 1)).id).toBe("go");
    expect((await getPlan(USER, endMs)).id).toBe("standard");
    await deliver(
      subscriptionPayload("subscription.uncanceled", { atMs: BASE_MS + 2000 })
    );
    expect(await getBillingAccount(USER)).toMatchObject({ planId: "go", cancelAt: null });
  });

  it("removes the plan when the subscription is revoked", async () => {
    await deliver(subscriptionPayload("subscription.active"));
    const response = await deliver(
      subscriptionPayload("subscription.revoked", { status: "canceled", atMs: BASE_MS + 1000 })
    );
    expect(response.status).toBe(200);
    expect(await planRow()).toMatchObject({
      plan_id: null,
      billing_customer_id: CUSTOMER,
      billing_subscription_id: SUBSCRIPTION,
    });
  });

  it("does not let an older active event re-grant a revoked subscription", async () => {
    await deliver(subscriptionPayload("subscription.revoked", { status: "canceled", atMs: BASE_MS + 2000 }));
    await deliver(subscriptionPayload("subscription.active", { atMs: BASE_MS + 1000 }));
    expect((await planRow())?.plan_id).toBeNull();
    // The retired subscription cannot be restored by a later event either.
    await deliver(subscriptionPayload("subscription.active", { atMs: BASE_MS + 3000 }));
    expect((await planRow())?.plan_id).toBeNull();
  });

  it("keeps paid-through access while past due and restores it on recovery", async () => {
    const endSec = (BASE_MS + 86_400_000) / 1000;
    await deliver(subscriptionPayload("subscription.active"));
    await deliver(
      subscriptionPayload("subscription.past_due", { status: "past_due", atMs: BASE_MS + 1000 })
    );
    expect(await getBillingAccount(USER)).toMatchObject({
      planId: "go", renewsAt: endSec, paymentFailed: true, status: "past_due",
    });
    expect((await getPlan(USER, endSec * 1000 - 1)).id).toBe("go");
    expect((await getPlan(USER, endSec * 1000)).id).toBe("standard");
    await deliver(
      subscriptionPayload("subscription.active", {
        atMs: BASE_MS + 2000,
        periodEndMs: BASE_MS + 2 * 86_400_000,
      })
    );
    expect(await getBillingAccount(USER)).toMatchObject({
      planId: "go", renewsAt: (BASE_MS + 2 * 86_400_000) / 1000, paymentFailed: false,
    });
  });

  it("applies an active recovery delivered at the same timestamp as past_due", async () => {
    const atMs = BASE_MS + 1000;
    await deliver(subscriptionPayload("subscription.active"));
    await deliver(subscriptionPayload("subscription.past_due", { status: "past_due", atMs }));
    expect(await getBillingAccount(USER)).toMatchObject({
      status: "past_due", paymentFailed: true,
    });
    await deliver(
      subscriptionPayload("subscription.active", {
        atMs,
        periodEndMs: BASE_MS + 2 * 86_400_000,
      })
    );
    expect(await getBillingAccount(USER)).toMatchObject({
      planId: "go",
      renewsAt: (BASE_MS + 2 * 86_400_000) / 1000,
      status: "active",
      paymentFailed: false,
      cancelAt: null,
    });
  });

  it("does not let a stale past_due at the same or an older timestamp regress a recovery", async () => {
    const atMs = BASE_MS + 1000;
    await deliver(subscriptionPayload("subscription.active"));
    await deliver(subscriptionPayload("subscription.past_due", { status: "past_due", atMs }));
    await deliver(subscriptionPayload("subscription.active", { atMs }));
    expect(await getBillingAccount(USER)).toMatchObject({ status: "active", paymentFailed: false });
    // Same timestamp, delivered after the recovery: still the stale snapshot.
    await deliver(subscriptionPayload("subscription.past_due", { status: "past_due", atMs }));
    expect(await getBillingAccount(USER)).toMatchObject({ status: "active", paymentFailed: false });
    // An older timestamp cannot regress it either.
    await deliver(
      subscriptionPayload("subscription.past_due", { status: "past_due", atMs: BASE_MS + 500 })
    );
    expect(await getBillingAccount(USER)).toMatchObject({ status: "active", paymentFailed: false });
  });

  it("applies an uncancel delivered at the same timestamp as a period-end cancellation", async () => {
    const atMs = BASE_MS + 1000;
    const endMs = BASE_MS + 86_400_000;
    await deliver(subscriptionPayload("subscription.active"));
    await deliver(
      subscriptionPayload("subscription.canceled", { atMs, cancelAtPeriodEnd: true, endsAtMs: endMs })
    );
    expect(await getBillingAccount(USER)).toMatchObject({ cancelAt: endMs / 1000 });
    await deliver(subscriptionPayload("subscription.uncanceled", { atMs }));
    expect(await getBillingAccount(USER)).toMatchObject({
      planId: "go", status: "active", cancelAt: null, paymentFailed: false,
    });
  });

  it("does not let a stale period-end cancellation at the same or an older timestamp regress an uncancel", async () => {
    const atMs = BASE_MS + 1000;
    const endMs = BASE_MS + 86_400_000;
    await deliver(subscriptionPayload("subscription.active"));
    await deliver(
      subscriptionPayload("subscription.canceled", { atMs, cancelAtPeriodEnd: true, endsAtMs: endMs })
    );
    await deliver(subscriptionPayload("subscription.uncanceled", { atMs }));
    expect(await getBillingAccount(USER)).toMatchObject({ cancelAt: null });
    // Same timestamp, delivered after the uncancel: still the stale snapshot.
    await deliver(
      subscriptionPayload("subscription.canceled", { atMs, cancelAtPeriodEnd: true, endsAtMs: endMs })
    );
    expect(await getBillingAccount(USER)).toMatchObject({ planId: "go", cancelAt: null });
    // An older timestamp cannot regress it either.
    await deliver(
      subscriptionPayload("subscription.canceled", {
        atMs: BASE_MS + 500,
        cancelAtPeriodEnd: true,
        endsAtMs: endMs,
      })
    );
    expect(await getBillingAccount(USER)).toMatchObject({ planId: "go", cancelAt: null });
  });

  // `modified_at` is nullable in Polar's Subscription model, so ordering by
  // it when present compares different clocks for mixed payloads: a degraded
  // snapshot carrying `modified_at` stores a later clock than a recovery at
  // the same payload timestamp without it, and the recovery would be dropped
  // as older before the priority tie-break. Ordering uses the payload
  // timestamp only; ties are settled by lifecycle priority.
  it("applies a recovery without modified_at over a past_due carrying it at the same timestamp", async () => {
    const atMs = BASE_MS + 1000;
    const endSec = (BASE_MS + 86_400_000) / 1000;
    await deliver(subscriptionPayload("subscription.active"));
    await deliver(
      subscriptionPayload("subscription.past_due", {
        status: "past_due",
        atMs,
        modifiedAtMs: atMs + 5,
      })
    );
    expect(await getBillingAccount(USER)).toMatchObject({
      status: "past_due", paymentFailed: true, renewsAt: endSec,
    });
    // Same payload timestamp, no `modified_at`: the recovery must apply.
    await deliver(
      subscriptionPayload("subscription.active", {
        atMs,
        periodEndMs: BASE_MS + 2 * 86_400_000,
      })
    );
    expect(await getBillingAccount(USER)).toMatchObject({
      planId: "go",
      renewsAt: (BASE_MS + 2 * 86_400_000) / 1000,
      status: "active",
      paymentFailed: false,
      cancelAt: null,
    });
  });

  it("does not let a stale past_due carrying modified_at regress a recovery without it at the same timestamp", async () => {
    const atMs = BASE_MS + 1000;
    const newEndSec = (BASE_MS + 2 * 86_400_000) / 1000;
    await deliver(subscriptionPayload("subscription.active"));
    // Reverse arrival order: the recovery (no `modified_at`) lands first.
    await deliver(
      subscriptionPayload("subscription.active", {
        atMs,
        periodEndMs: BASE_MS + 2 * 86_400_000,
      })
    );
    expect(await getBillingAccount(USER)).toMatchObject({
      status: "active", paymentFailed: false, renewsAt: newEndSec,
    });
    // The stale degraded snapshot arrives second, at the same payload
    // timestamp but carrying `modified_at`: it must not regress the recovery.
    await deliver(
      subscriptionPayload("subscription.past_due", {
        status: "past_due",
        atMs,
        modifiedAtMs: atMs + 5,
      })
    );
    expect(await getBillingAccount(USER)).toMatchObject({
      planId: "go", status: "active", paymentFailed: false, renewsAt: newEndSec,
    });
  });

  it("applies an uncancel without modified_at over a period-end cancellation carrying it at the same timestamp", async () => {
    const atMs = BASE_MS + 1000;
    const endMs = BASE_MS + 86_400_000;
    await deliver(subscriptionPayload("subscription.active"));
    await deliver(
      subscriptionPayload("subscription.canceled", {
        atMs,
        cancelAtPeriodEnd: true,
        endsAtMs: endMs,
        modifiedAtMs: atMs + 5,
      })
    );
    expect(await getBillingAccount(USER)).toMatchObject({ cancelAt: endMs / 1000 });
    // Same payload timestamp, no `modified_at`: the uncancel must apply.
    await deliver(subscriptionPayload("subscription.uncanceled", { atMs }));
    expect(await getBillingAccount(USER)).toMatchObject({
      planId: "go", status: "active", cancelAt: null, paymentFailed: false,
    });
  });

  it("applies a genuinely later past_due after a recovery", async () => {
    const atMs = BASE_MS + 1000;
    await deliver(subscriptionPayload("subscription.active"));
    await deliver(
      subscriptionPayload("subscription.past_due", {
        status: "past_due",
        atMs,
        modifiedAtMs: atMs + 5,
      })
    );
    await deliver(
      subscriptionPayload("subscription.active", {
        atMs,
        periodEndMs: BASE_MS + 2 * 86_400_000,
      })
    );
    expect(await getBillingAccount(USER)).toMatchObject({ status: "active", paymentFailed: false });
    // A later payload timestamp wins outright, whatever `modified_at` says.
    await deliver(
      subscriptionPayload("subscription.past_due", {
        status: "past_due",
        atMs: BASE_MS + 2000,
      })
    );
    expect(await getBillingAccount(USER)).toMatchObject({
      status: "past_due", paymentFailed: true,
    });
  });

  it("removes paid access while paused and restores it on resume", async () => {
    await deliver(subscriptionPayload("subscription.active"));
    await deliver(subscriptionPayload("subscription.paused", { status: "paused", atMs: BASE_MS + 1000 }));
    expect(await getBillingAccount(USER)).toMatchObject({ planId: null, status: "paused" });
    expect((await getPlan(USER, BASE_MS)).id).toBe("standard");
    await deliver(subscriptionPayload("subscription.resumed", { atMs: BASE_MS + 2000 }));
    expect(await getBillingAccount(USER)).toMatchObject({ planId: "go", status: "active" });
  });

  it("ignores a subscription for a product this app does not sell", async () => {
    const response = await deliver(
      subscriptionPayload("subscription.active", { product: "product-other-test" })
    );
    expect(response.status).toBe(200);
    expect((await planRow())?.plan_id).toBeNull();
  });

  it("applies a Polar subscription over a stale previous-provider customer", async () => {
    await execute(
      `UPDATE users SET billing_customer_id = 'cus_stale_old', billing_subscription_id = 'sub_stale_old',
         billing_status = 'active', plan_id = 'premium', plan_renews_at = ? WHERE id = ?`,
      [Math.floor(Date.now() / 1000) + 3600, USER]
    );
    const response = await deliver(subscriptionPayload("subscription.active"));
    expect(response.status).toBe(200);
    expect(await planRow()).toMatchObject({
      plan_id: "go",
      billing_customer_id: CUSTOMER,
      billing_subscription_id: SUBSCRIPTION,
    });
  });

  it("preserves a manual grant through subscription termination", async () => {
    const atSec = BASE_MS / 1000;
    await execute("UPDATE users SET plan_id = 'premium', plan_renews_at = ? WHERE id = ?", [atSec + 500, USER]);
    await deliver(subscriptionPayload("subscription.active", { periodEndMs: BASE_MS + 86_400_000 }));
    // The grant captured the legacy plan, so Premium still wins inside its window.
    expect((await getPlan(USER, BASE_MS)).id).toBe("premium");
    expect((await getPlan(USER, (atSec + 500) * 1000)).id).toBe("go");
    await deliver(
      subscriptionPayload("subscription.revoked", { status: "canceled", atMs: BASE_MS + 1000 })
    );
    expect((await getPlan(USER, BASE_MS)).id).toBe("premium");
    expect(await getPlanIdNoMigrate(USER, BASE_MS)).toBe("premium");
  });

  it("rolls back the event ledger when the account write fails", async () => {
    const payload = subscriptionPayload("subscription.active");
    await execute("CREATE TRIGGER fail_billing BEFORE UPDATE ON users BEGIN SELECT RAISE(ABORT, 'write failed'); END");
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect((await deliver(payload, { deliveryId: "wh_rollback" })).status).toBe(500);
    } finally {
      log.mockRestore();
    }
    expect(await queryOne("SELECT event_id FROM billing_events")).toBeNull();
    await execute("DROP TRIGGER fail_billing");
    expect((await deliver(payload, { deliveryId: "wh_rollback" })).status).toBe(200);
    expect((await planRow())?.plan_id).toBe("go");
    await deliver(payload, { deliveryId: "wh_rollback" });
    expect((await planRow())?.plan_id).toBe("go");
  });
});
