import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execute } from "@/lib/turso";
import { ensureBillingSchema, getBillingAccount, getPlan } from "@/lib/billing/store";
import { buildRequest, resetDatabase, SIGNED_IN_A } from "@/test/harness";
import { POST as checkout } from "./checkout/route";
import { POST as portal } from "./portal/route";

const stripe = vi.hoisted(() => ({
  customers: { create: vi.fn(), retrieve: vi.fn() },
  subscriptions: { list: vi.fn() },
  checkout: { sessions: { list: vi.fn(), listLineItems: vi.fn(), create: vi.fn(), retrieve: vi.fn(), expire: vi.fn() } },
  billingPortal: { sessions: { create: vi.fn() } },
}));
vi.mock("@/lib/billing/stripe", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/billing/stripe")>();
  return { ...actual, stripeClient: () => process.env.STRIPE_SECRET_KEY ? stripe : actual.stripeClient() };
});

const USER = SIGNED_IN_A;
const ANON = `anon_${"b".repeat(32)}`;
const goInput = { plan: "go" };
const price = "price_go_test";
const checkoutUrl = "https://checkout.stripe.test/session";
const portalUrl = "https://billing.stripe.test/portal";
const openSession = {
  id: "cs_open", status: "open", mode: "subscription", url: checkoutUrl,
  success_url: "http://localhost:3000/dashboard?upgraded=1", cancel_url: "http://localhost:3000/pricing",
};
const missing = Object.assign(new Error("No such customer"), { code: "resource_missing", param: "customer" });

beforeEach(async () => {
  vi.resetAllMocks();
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_fixture");
  vi.stubEnv("STRIPE_PRICE_GO", price);
  vi.stubEnv("STRIPE_PRICE_PREMIUM", "price_premium_test");
  vi.stubEnv("STRIPE_AUTOMATIC_TAX", "");
  stripe.customers.create.mockResolvedValue({ id: "cus_created_test" });
  stripe.customers.retrieve.mockImplementation(async (id) => ({ id }));
  stripe.subscriptions.list.mockReturnValue([]);
  stripe.checkout.sessions.list.mockReturnValue([]);
  stripe.checkout.sessions.create.mockResolvedValue(openSession);
  stripe.checkout.sessions.retrieve.mockResolvedValue(openSession);
  stripe.billingPortal.sessions.create.mockResolvedValue({ url: portalUrl });
  await resetDatabase();
});

afterEach(() => vi.unstubAllEnvs());

async function seedUser(customerId: string | null, planId: string | null = null) {
  await ensureBillingSchema();
  await execute(
    `INSERT INTO users (id, google_sub, email, name, email_verified, billing_customer_id, plan_id, plan_renews_at)
     VALUES (?, ?, ?, ?, 1, ?, ?, unixepoch() + 3600)`,
    [USER, `sub-${USER}`, "ada@example.com", "Ada", customerId, planId]
  );
}

async function startCheckout(body: unknown = goInput, userId = USER) {
  return checkout(await buildRequest("https://untrusted.example/api/billing/checkout", { userId, body }));
}

async function startPortal(body: unknown = {}, userId = USER) {
  return portal(await buildRequest("https://untrusted.example/api/billing/portal", { userId, body }));
}

describe("POST /api/billing/checkout", () => {
  it("refuses anonymous requests and unknown plans", async () => {
    expect((await startCheckout(goInput, ANON)).status).toBe(401);
    expect((await startCheckout({ plan: "platinum" })).status).toBe(400);
    expect(stripe.customers.create).not.toHaveBeenCalled();
  });

  it("returns 503 when Stripe is unconfigured", async () => {
    await seedUser(null);
    vi.stubEnv("STRIPE_SECRET_KEY", "");
    expect((await startCheckout()).status).toBe(503);
  });

  it("saves the customer before creating Checkout and preserves a manual grant", async () => {
    await seedUser(null, "premium");
    stripe.checkout.sessions.create.mockImplementation(async () => {
      expect((await getBillingAccount(USER))?.customerId).toBe("cus_created_test");
      return openSession;
    });
    expect(await (await startCheckout()).json()).toEqual({ url: checkoutUrl });
    expect(stripe.customers.create).toHaveBeenCalledWith({ metadata: { user_id: USER } }, expect.anything());
    expect(stripe.checkout.sessions.create.mock.calls[0][0]).toMatchObject({
      mode: "subscription",
      customer: "cus_created_test",
      client_reference_id: USER,
      subscription_data: { metadata: { user_id: USER } },
      success_url: "http://localhost:3000/dashboard?upgraded=1",
    });
    expect(stripe.checkout.sessions.create.mock.calls[0][0]).not.toHaveProperty("payment_method_types");
    expect(stripe.checkout.sessions.create.mock.calls[0][0]).not.toHaveProperty("automatic_tax");
    expect((await getPlan(USER)).id).toBe("premium");
    expect(await (await startPortal()).json()).toEqual({ url: portalUrl });
  });

  it("starts checkout again with the same customer after an abandoned checkout", async () => {
    await seedUser("cus_abandoned", "go");
    expect(await (await startCheckout()).json()).toEqual({ url: checkoutUrl });
    expect(stripe.customers.create).not.toHaveBeenCalled();
    expect(stripe.customers.retrieve).toHaveBeenCalledWith("cus_abandoned");
    expect(stripe.checkout.sessions.create.mock.calls[0][0]).toMatchObject({ customer: "cus_abandoned" });
    expect((await getPlan(USER)).id).toBe("go");
  });

  it("reuses an open same-price session, including one created before the reservation", async () => {
    await seedUser("cus_existing");
    stripe.checkout.sessions.list.mockReturnValue([openSession]);
    stripe.checkout.sessions.listLineItems.mockResolvedValue({ data: [{ price: { id: price } }] });
    expect(await (await startCheckout()).json()).toEqual({ url: checkoutUrl });
    expect(await (await startCheckout()).json()).toEqual({ url: checkoutUrl });
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it("uses one Stripe attempt key for concurrent clicks and rotates it after expiration", async () => {
    await seedUser("cus_existing");
    const requests = await Promise.all([startCheckout(), startCheckout()]);
    expect(await Promise.all(requests.map((result) => result.json()))).toEqual([{ url: checkoutUrl }, { url: checkoutUrl }]);
    const keys = () => stripe.checkout.sessions.create.mock.calls.map(([, options]) => options.idempotencyKey);
    expect(new Set(keys()).size).toBe(1);
    stripe.checkout.sessions.retrieve.mockResolvedValueOnce({ ...openSession, status: "expired" });
    stripe.checkout.sessions.create.mockResolvedValueOnce({ ...openSession, id: "cs_next", url: `${checkoutUrl}/next` });
    expect(await (await startCheckout()).json()).toEqual({ url: `${checkoutUrl}/next` });
    expect(new Set(keys()).size).toBe(2);
  });

  it("expires the open session before offering another tier", async () => {
    await seedUser("cus_existing");
    expect((await startCheckout()).status).toBe(200);
    stripe.checkout.sessions.create.mockResolvedValueOnce({ ...openSession, id: "cs_new" });
    stripe.checkout.sessions.retrieve.mockResolvedValueOnce(openSession)
      .mockResolvedValueOnce({ ...openSession, status: "expired" });
    expect((await startCheckout({ plan: "premium" })).status).toBe(200);
    expect(stripe.checkout.sessions.expire).toHaveBeenCalledWith(openSession.id);
    expect(stripe.checkout.sessions.expire.mock.invocationCallOrder[0]).toBeLessThan(stripe.checkout.sessions.create.mock.invocationCallOrder[1]);
  });

  it("opens the portal for a live subscription, even past due", async () => {
    await seedUser("cus_existing");
    stripe.subscriptions.list.mockReturnValue((async function* () {
      yield { status: "canceled" };
      yield { status: "past_due" };
    })());
    expect(await (await startCheckout()).json()).toEqual({ url: portalUrl });
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it("never sends a stored Polar customer id to Stripe and starts a new checkout", async () => {
    await seedUser("11111111-2222-4333-8444-555555555555");
    expect(await (await startCheckout({ plan: "premium" })).json()).toEqual({ url: checkoutUrl });
    expect(stripe.customers.retrieve).not.toHaveBeenCalledWith("11111111-2222-4333-8444-555555555555");
    expect(stripe.customers.create).toHaveBeenCalled();
    expect((await getBillingAccount(USER))?.customerId).toBe("cus_created_test");
    expect((await getPlan(USER)).id).toBe("standard");
  });

  it("replaces a stale-mode customer without clearing the plan and enables tax only when opted in", async () => {
    await seedUser("cus_stale", "go");
    stripe.customers.retrieve.mockRejectedValueOnce(missing);
    vi.stubEnv("STRIPE_AUTOMATIC_TAX", "1");
    expect(await (await startCheckout()).json()).toEqual({ url: checkoutUrl });
    expect((await getBillingAccount(USER))?.customerId).toBe("cus_created_test");
    expect((await getPlan(USER)).id).toBe("go");
    expect(stripe.checkout.sessions.create.mock.calls[0][0]).toMatchObject({
      automatic_tax: { enabled: true },
      billing_address_collection: "required",
      customer_update: { address: "auto", name: "auto" },
      tax_id_collection: { enabled: true },
    });
  });
});

describe("POST /api/billing/portal", () => {
  it("requires a signed-in customer", async () => {
    await seedUser(null);
    expect((await startPortal({}, ANON)).status).toBe(401);
    expect((await startPortal()).status).toBe(400);
    expect(stripe.customers.create).not.toHaveBeenCalled();
  });

  it("uses the account-owned subscription and fixed return path", async () => {
    await seedUser("cus_portal");
    stripe.subscriptions.list.mockReturnValue([{ id: "sub_owned", status: "active" }]);
    expect(await (await startPortal({ flow: "subscription_cancel", subscription: "sub_other" })).json()).toEqual({ url: portalUrl });
    expect(stripe.billingPortal.sessions.create).toHaveBeenCalledWith({
      customer: "cus_portal",
      return_url: "http://localhost:3000/pricing",
      flow_data: { type: "subscription_cancel", subscription_cancel: { subscription: "sub_owned" } },
    });
  });

  it("falls back to the plain portal when Stripe rejects flow_data", async () => {
    await seedUser("cus_portal");
    stripe.billingPortal.sessions.create.mockRejectedValueOnce(Object.assign(new Error("Flow unavailable"), {
      type: "StripeInvalidRequestError", param: "flow_data[type]",
    }));
    expect(await (await startPortal({ flow: "payment_method_update" })).json()).toEqual({ url: portalUrl });
    expect(stripe.billingPortal.sessions.create).toHaveBeenNthCalledWith(2, {
      customer: "cus_portal", return_url: "http://localhost:3000/pricing",
    });
  });

  it("keeps a stale Polar paid plan until expiry while creating Stripe checkout", async () => {
    await seedUser("11111111-2222-4333-8444-555555555555", "go");
    expect(await (await startCheckout({ plan: "premium" })).json()).toEqual({ url: checkoutUrl });
    expect((await getBillingAccount(USER))?.customerId).toBe("cus_created_test");
    expect(await getPlan(USER)).toMatchObject({ id: "go" });
  });

  it("returns NO_BILLING_ACCOUNT for a stored Polar customer id without calling Stripe", async () => {
    await seedUser("11111111-2222-4333-8444-555555555555");
    const response = await startPortal();
    expect(response.status).toBe(400);
    expect(await response.clone().json()).toMatchObject({ code: "NO_BILLING_ACCOUNT" });
    expect(stripe.customers.retrieve).not.toHaveBeenCalled();
    expect(stripe.billingPortal.sessions.create).not.toHaveBeenCalled();
  });

  it("clears a missing customer and prompts the user to choose a plan", async () => {
    await seedUser("cus_stale");
    stripe.customers.retrieve.mockRejectedValueOnce(missing);
    expect((await startPortal()).status).toBe(400);
    expect((await getBillingAccount(USER))?.customerId).toBeNull();
  });

  it("keeps a legacy plan when a missing Stripe customer is cleared from the portal", async () => {
    await seedUser("cus_stale", "go");
    stripe.customers.retrieve.mockRejectedValueOnce(missing);
    expect((await startPortal()).status).toBe(400);
    expect((await getBillingAccount(USER))?.customerId).toBeNull();
    expect((await getPlan(USER)).id).toBe("go");
  });

  it("caps a cleared legacy plan at its scheduled cancellation time", async () => {
    await seedUser("cus_stale", "go");
    const cancelAt = Math.floor(Date.now() / 1000) + 1800;
    const renewsAt = cancelAt + 1800;
    await execute(
      `UPDATE users SET plan_renews_at = ?, billing_cancel_at = ? WHERE id = ?`,
      [renewsAt, cancelAt, USER]
    );
    stripe.customers.retrieve.mockRejectedValueOnce(missing);
    expect((await startPortal()).status).toBe(400);
    expect((await getPlan(USER, (cancelAt - 1) * 1000)).id).toBe("go");
    expect((await getPlan(USER, cancelAt * 1000)).id).toBe("standard");
  });
});
