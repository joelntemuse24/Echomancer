/**
 * Nobody should reach Stripe without an account to grant the plan to, and a
 * portal must not open a new customer for someone who never paid. Those two
 * refusals sit in front of the network, so they are cheap to pin here.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execute } from "@/lib/turso";
import { ensureBillingSchema } from "@/lib/billing/store";
import { resetDatabase, buildRequest } from "@/test/harness";

const stripeStub = vi.hoisted(() => ({
  subscriptions: [] as { status: string }[],
  createdSessions: 0,
}));

vi.mock("@/lib/billing/stripe", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/billing/stripe")>();
  return {
    ...actual,
    // The network is faked, not the configuration: a missing key still has to
    // be the same 503 the real client raises.
    stripeClient: () => {
      if (!process.env.STRIPE_SECRET_KEY?.trim()) return actual.stripeClient();
      return {
        subscriptions: { list: async () => ({ data: stripeStub.subscriptions }) },
        checkout: {
          sessions: {
            create: async () => {
              stripeStub.createdSessions += 1;
              return { url: "https://checkout.stripe.test/session" };
            },
          },
        },
      } as unknown as ReturnType<typeof actual.stripeClient>;
    },
  };
});

const USER = "user_" + "a".repeat(32);
const ANON = "anon_" + "b".repeat(32);

beforeEach(async () => {
  stripeStub.subscriptions = [];
  stripeStub.createdSessions = 0;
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

  it("refuses a second subscription for a customer already being billed", async () => {
    // Stripe would happily create one, and the person would pay twice.
    await seedUser("cus_existing");
    stripeStub.subscriptions = [{ status: "active" }];
    const { POST } = await import("./checkout/route");
    const response = await POST(
      await buildRequest("http://localhost/api/billing/checkout", {
        userId: USER,
        body: { plan: "premium" },
      })
    );
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("ALREADY_SUBSCRIBED");
  });

  it("lets a cancelled customer subscribe again", async () => {
    await seedUser("cus_lapsed");
    stripeStub.subscriptions = [{ status: "canceled" }];
    const { POST } = await import("./checkout/route");
    const response = await POST(
      await buildRequest("http://localhost/api/billing/checkout", {
        userId: USER,
        body: { plan: "go" },
      })
    );
    expect(response.status).toBe(200);
    expect((await response.json()).url).toContain("checkout.stripe.test");
    expect(stripeStub.createdSessions).toBe(1);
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
