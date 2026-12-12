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
  // Pages of subscriptions.list, in call order.
  subscriptionPages: [] as { status: string; id?: string }[][],
  subscriptionCalls: 0,
  createdSessions: 0,
  sessionParams: null as Record<string, unknown> | null,
  sessionOptions: null as Record<string, unknown> | null,
  createdCustomers: 0,
  customerParams: null as Record<string, unknown> | null,
  portalSessions: 0,
  portalParams: null as Record<string, unknown> | null,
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
        subscriptions: {
          list: async () => {
            const page = stripeStub.subscriptionPages[stripeStub.subscriptionCalls] ?? [];
            stripeStub.subscriptionCalls += 1;
            return {
              data: page.map((s, i) => ({ id: `sub_${stripeStub.subscriptionCalls}_${i}`, ...s })),
              has_more: stripeStub.subscriptionCalls < stripeStub.subscriptionPages.length,
            };
          },
        },
        customers: {
          create: async (params: Record<string, unknown>) => {
            stripeStub.createdCustomers += 1;
            stripeStub.customerParams = params;
            return { id: "cus_created_test" };
          },
        },
        checkout: {
          sessions: {
            create: async (params: Record<string, unknown>, options?: Record<string, unknown>) => {
              stripeStub.createdSessions += 1;
              stripeStub.sessionParams = params;
              stripeStub.sessionOptions = options ?? null;
              return { url: "https://checkout.stripe.test/session" };
            },
          },
        },
        billingPortal: {
          sessions: {
            create: async (params: Record<string, unknown>) => {
              stripeStub.portalSessions += 1;
              stripeStub.portalParams = params;
              return { url: "https://billing.stripe.test/portal" };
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
  stripeStub.subscriptionPages = [];
  stripeStub.subscriptionCalls = 0;
  stripeStub.createdSessions = 0;
  stripeStub.sessionParams = null;
  stripeStub.sessionOptions = null;
  stripeStub.createdCustomers = 0;
  stripeStub.customerParams = null;
  stripeStub.portalSessions = 0;
  stripeStub.portalParams = null;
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
  // The first dynamic import in the file pays the route's load cost
  // (turso, stripe stub), which under parallel CI load can exceed the 5s
  // default on a slow runner. The refusal itself is immediate.
  it("refuses an anonymous session", { timeout: 20_000 }, async () => {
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
    stripeStub.subscriptionPages = [[{ status: "active" }]];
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
    stripeStub.subscriptionPages = [[{ status: "canceled" }]];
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

  it("creates the customer server-side when none is stored, never customer_email", async () => {
    // `customer_email` would let Stripe mint a duplicate customer whenever
    // the bind webhook had not landed, invisible to every other check.
    await seedUser(null);
    const { POST } = await import("./checkout/route");
    const response = await POST(
      await buildRequest("http://localhost/api/billing/checkout", {
        userId: USER,
        body: { plan: "go" },
      })
    );
    expect(response.status).toBe(200);
    expect(stripeStub.createdCustomers).toBe(1);
    expect(stripeStub.customerParams).toMatchObject({
      email: "ada@example.com",
      metadata: { user_id: USER },
    });
    expect(stripeStub.sessionParams).toMatchObject({
      customer: "cus_created_test",
      client_reference_id: USER,
      metadata: { user_id: USER },
      subscription_data: { metadata: { user_id: USER } },
    });
    expect(stripeStub.sessionParams).not.toHaveProperty("customer_email");
  });

  it("sends an idempotency key so a double-tap opens one session", async () => {
    await seedUser(null);
    const { POST } = await import("./checkout/route");
    await POST(
      await buildRequest("http://localhost/api/billing/checkout", {
        userId: USER,
        body: { plan: "premium" },
      })
    );
    expect(stripeStub.sessionOptions).toEqual({
      idempotencyKey: `checkout-${USER}-premium`,
    });
  });

  it("finds a live subscription on a later page", async () => {
    await seedUser("cus_paged");
    stripeStub.subscriptionPages = [
      Array.from({ length: 3 }, () => ({ status: "canceled" })),
      [{ status: "active" }],
    ];
    const { POST } = await import("./checkout/route");
    const response = await POST(
      await buildRequest("http://localhost/api/billing/checkout", {
        userId: USER,
        body: { plan: "go" },
      })
    );
    expect(response.status).toBe(409);
    expect(stripeStub.subscriptionCalls).toBe(2);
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

  it("opens the portal for the stored customer", async () => {
    await seedUser("cus_portal");
    const { POST } = await import("@/app/api/billing/portal/route");
    const response = await POST(
      await buildRequest("http://localhost/api/billing/portal", { userId: USER, body: {} })
    );
    expect(response.status).toBe(200);
    expect((await response.json()).url).toContain("billing.stripe.test");
    expect(stripeStub.portalParams).toMatchObject({ customer: "cus_portal" });
  });
});
