/**
 * Nobody should reach Stripe without an account to grant the plan to, and a
 * portal must not open a new customer for someone who never paid. Those two
 * refusals sit in front of the network, so they are cheap to pin here.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execute } from "@/lib/turso";
import { ensureBillingSchema } from "@/lib/billing/store";
import { resetDatabase, buildRequest } from "@/test/harness";

const USER = "user_" + "a".repeat(32);
const ANON = "anon_" + "b".repeat(32);

beforeEach(async () => {
  process.env.STRIPE_SECRET_KEY = "sk_test_dummy";
  process.env.STRIPE_PRICE_GO = "price_go_test";
  process.env.STRIPE_PRICE_PREMIUM = "price_premium_test";
  await resetDatabase();
});

afterEach(() => {
  delete process.env.STRIPE_SECRET_KEY;
  delete process.env.STRIPE_PRICE_GO;
  delete process.env.STRIPE_PRICE_PREMIUM;
});

async function seedUser(customerId: string | null) {
  await ensureBillingSchema();
  await execute(
    `INSERT INTO users (id, google_sub, email, name, email_verified, billing_customer_id)
     VALUES (?, ?, ?, ?, 1, ?)`,
    [USER, `sub-${USER}`, "ada@example.com", "Ada", customerId]
  );
}

describe("POST /api/billing/checkout", () => {
  it("refuses an anonymous session", async () => {
    const { POST } = await import("./checkout/route");
    const response = await POST(
      await buildRequest("http://localhost/api/billing/checkout", {
        userId: ANON,
        body: { plan: "go" },
      })
    );
    expect(response.status).toBe(401);
  });

  it("refuses a plan it does not sell before calling Stripe", async () => {
    await seedUser(null);
    const { POST } = await import("./checkout/route");
    const response = await POST(
      await buildRequest("http://localhost/api/billing/checkout", {
        userId: USER,
        body: { plan: "platinum" },
      })
    );
    expect(response.status).toBe(400);
  });

  it("is a 503 when no Stripe key is configured", async () => {
    await seedUser(null);
    delete process.env.STRIPE_SECRET_KEY;
    const { POST } = await import("./checkout/route");
    const response = await POST(
      await buildRequest("http://localhost/api/billing/checkout", {
        userId: USER,
        body: { plan: "go" },
      })
    );
    expect(response.status).toBe(503);
  });
});

describe("POST /api/billing/portal", () => {
  it("refuses an anonymous session", async () => {
    const { POST } = await import("@/app/api/billing/portal/route");
    const response = await POST(
      await buildRequest("http://localhost/api/billing/portal", { userId: ANON, body: {} })
    );
    expect(response.status).toBe(401);
  });

  it("does not open a customer for someone with no subscription", async () => {
    await seedUser(null);
    const { POST } = await import("@/app/api/billing/portal/route");
    const response = await POST(
      await buildRequest("http://localhost/api/billing/portal", { userId: USER, body: {} })
    );
    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe("NO_BILLING_ACCOUNT");
  });
});
