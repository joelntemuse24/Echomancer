import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execute } from "@/lib/turso";
import { ensureBillingSchema, getBillingAccount } from "@/lib/billing/store";
import { buildRequest, resetDatabase, SIGNED_IN_A } from "@/test/harness";
import { POST as checkout } from "./checkout/route";
import { POST as portal } from "./portal/route";

const USER = SIGNED_IN_A;
const ANON = `anon_${"b".repeat(32)}`;
const goInput = { plan: "go" };
const GO_PRODUCT = "pdt_go_test";
const PREMIUM_PRODUCT = "pdt_premium_test";
const checkoutUrl = "https://checkout.dodo.test/session";
const portalUrl = "https://billing.dodo.test/portal";
const POLAR_CUSTOMER = "11111111-2222-4333-8444-555555555555";

// Dodo HTTP is mocked at fetch: the real SDK builds each request and the
// handlers run against these responses, but no test reaches the network.
const scenario = {
  subscriptions: [] as { subscription_id: string; status: string }[],
  subscriptionsMissing: false,
  subscriptionsUnavailable: false,
  portalMissing: false,
  portalUnrelated422: false,
};

const fetchMock = vi.fn(async (input: unknown, init?: { method?: string; body?: string }) => {
  const url = new URL(String(input));
  const method = (init?.method ?? "GET").toUpperCase();
  if (method === "GET" && url.pathname === "/subscriptions") {
    if (scenario.subscriptionsMissing) {
      return Response.json({ message: "Customer not found" }, { status: 404 });
    }
    if (scenario.subscriptionsUnavailable) {
      return Response.json({ message: "Internal error" }, { status: 500 });
    }
    return Response.json({ items: scenario.subscriptions });
  }
  if (method === "POST" && url.pathname === "/checkouts") {
    return Response.json({ checkout_url: checkoutUrl, session_id: "cks_test" });
  }
  if (method === "POST" && /^\/customers\/[^/]+\/customer-portal\/session$/.test(url.pathname)) {
    if (scenario.portalMissing) {
      return Response.json({ message: "Customer not found" }, { status: 404 });
    }
    if (scenario.portalUnrelated422) {
      return Response.json({ message: "Validation failed" }, { status: 422 });
    }
    return Response.json({ link: portalUrl });
  }
  throw new Error(`Unexpected Dodo request in test: ${method} ${url.href}`);
});

function callsTo(path: string) {
  return fetchMock.mock.calls.filter(([url]) => String(url).includes(path));
}

function postedBody(path: string) {
  const call = callsTo(path).at(-1);
  return call ? JSON.parse(String((call[1] as { body?: string } | undefined)?.body ?? "{}")) : null;
}

beforeEach(async () => {
  vi.resetAllMocks();
  scenario.subscriptions = [];
  scenario.subscriptionsMissing = false;
  scenario.subscriptionsUnavailable = false;
  scenario.portalMissing = false;
  scenario.portalUnrelated422 = false;
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("DODO_PAYMENTS_API_KEY", "test-api-key");
  vi.stubEnv("DODO_PAYMENTS_BASE_URL", "https://api.dodo.test");
  vi.stubEnv("DODO_PRODUCT_GO", GO_PRODUCT);
  vi.stubEnv("DODO_PRODUCT_PREMIUM", PREMIUM_PRODUCT);
  await resetDatabase();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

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
  it("refuses anonymous requests and unknown plans without calling Dodo", async () => {
    expect((await startCheckout(goInput, ANON)).status).toBe(401);
    expect((await startCheckout({ plan: "platinum" })).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns 503 when Dodo is unconfigured", async () => {
    await seedUser(null);
    vi.stubEnv("DODO_PAYMENTS_API_KEY", "");
    expect((await startCheckout()).status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("creates a checkout for the env product attached to the session user", async () => {
    await seedUser(null, "premium");
    expect(await (await startCheckout()).json()).toEqual({ url: checkoutUrl });
    const url = String(callsTo("/checkouts")[0]?.[0]);
    expect(url.startsWith("https://api.dodo.test/checkouts")).toBe(true);
    expect(postedBody("/checkouts")).toMatchObject({
      product_cart: [{ product_id: GO_PRODUCT, quantity: 1 }],
      customer: { email: "ada@example.com", name: "Ada" },
      metadata: { user_id: USER },
      return_url: "http://localhost:3000/dashboard?upgraded=1",
    });
    // A checkout by itself writes no billing columns and keeps any manual grant.
    expect(await getBillingAccount(USER)).toMatchObject({ customerId: null, planId: "premium" });
  });

  it("uses the premium product for the premium plan", async () => {
    await seedUser(null);
    expect((await startCheckout({ plan: "premium" })).status).toBe(200);
    expect(postedBody("/checkouts").product_cart).toEqual([{ product_id: PREMIUM_PRODUCT, quantity: 1 }]);
  });

  it("opens the portal instead of a second checkout when a subscription is live, even past due", async () => {
    await seedUser("cus_live_test");
    scenario.subscriptions = [
      { subscription_id: "sub_cancelled", status: "cancelled" },
      { subscription_id: "sub_past_due", status: "past_due" },
    ];
    expect(await (await startCheckout()).json()).toEqual({ url: portalUrl });
    expect(callsTo("/checkouts")).toHaveLength(0);
    expect(callsTo("/customers/cus_live_test/customer-portal/session")).toHaveLength(1);
    const listUrl = new URL(String(callsTo("/subscriptions")[0]?.[0]));
    expect(listUrl.searchParams.get("customer_id")).toBe("cus_live_test");
    expect(listUrl.searchParams.get("page_size")).toBe("100");
  });

  it("looks through every subscription page for a live subscription", async () => {
    await seedUser("cus_paged_test");
    const firstPage = Array.from({ length: 100 }, (_, index) => ({
      subscription_id: `sub_old_${index}`,
      status: "cancelled",
    }));
    fetchMock.mockImplementationOnce(async () => Response.json({ items: firstPage }));
    fetchMock.mockImplementationOnce(async () => Response.json({
      items: [{ subscription_id: "sub_live_page_two", status: "active" }],
    }));
    expect(await (await startCheckout()).json()).toEqual({ url: portalUrl });
    expect(callsTo("/subscriptions")).toHaveLength(2);
    const secondUrl = new URL(String(callsTo("/subscriptions")[1]?.[0]));
    expect(secondUrl.searchParams.get("page_number")).toBe("1");
    expect(callsTo("/checkouts")).toHaveLength(0);
  });

  it("proceeds to checkout when the stored Dodo customer has no live subscription", async () => {
    await seedUser("cus_cancelled_test");
    scenario.subscriptions = [{ subscription_id: "sub_cancelled", status: "cancelled" }];
    expect(await (await startCheckout()).json()).toEqual({ url: checkoutUrl });
    expect(callsTo("/subscriptions")).toHaveLength(1);
    expect(callsTo("/customers/")).toHaveLength(0);
    expect(callsTo("/checkouts")).toHaveLength(1);
  });

  it("proceeds to checkout when Dodo 404s the stored customer during the subscription lookup", async () => {
    await seedUser("cus_missing_test");
    scenario.subscriptionsMissing = true;
    expect(await (await startCheckout()).json()).toEqual({ url: checkoutUrl });
    expect(callsTo("/subscriptions")).toHaveLength(1);
    expect(callsTo("/checkouts")).toHaveLength(1);
  });

  it("returns NO_BILLING_ACCOUNT when Dodo 404s the live subscription's portal session", async () => {
    await seedUser("cus_live_missing");
    scenario.subscriptions = [{ subscription_id: "sub_live", status: "active" }];
    scenario.portalMissing = true;
    const response = await startCheckout();
    expect(response.status).toBe(400);
    expect(await response.clone().json()).toMatchObject({ code: "NO_BILLING_ACCOUNT" });
    expect(callsTo("/checkouts")).toHaveLength(0);
  });

  it("returns BILLING_UNAVAILABLE when the subscription lookup fails", async () => {
    await seedUser("cus_live_test");
    scenario.subscriptionsUnavailable = true;
    const response = await startCheckout();
    expect(response.status).toBe(502);
    expect(await response.clone().json()).toMatchObject({ code: "BILLING_UNAVAILABLE" });
    expect(callsTo("/checkouts")).toHaveLength(0);
  });

  it("returns BILLING_UNAVAILABLE when the portal session has an unrelated Dodo error", async () => {
    await seedUser("cus_live_test");
    scenario.subscriptions = [{ subscription_id: "sub_live", status: "active" }];
    scenario.portalUnrelated422 = true;
    const response = await startCheckout();
    expect(response.status).toBe(502);
    expect(await response.clone().json()).toMatchObject({ code: "BILLING_UNAVAILABLE" });
    expect(callsTo("/customers/cus_live_test/customer-portal/session")).toHaveLength(1);
  });

  it("skips Dodo and creates checkout when the only stored customer is a Polar id", async () => {
    await seedUser(POLAR_CUSTOMER, "go");
    expect(await (await startCheckout({ plan: "premium" })).json()).toEqual({ url: checkoutUrl });
    expect(callsTo("/subscriptions")).toHaveLength(0);
    expect(callsTo("/customers/")).toHaveLength(0);
    expect(postedBody("/checkouts")).toMatchObject({
      product_cart: [{ product_id: PREMIUM_PRODUCT, quantity: 1 }],
      metadata: { user_id: USER },
    });
    // The existing plan is kept and no billing columns are rewritten.
    expect(await getBillingAccount(USER)).toMatchObject({ customerId: POLAR_CUSTOMER, planId: "go" });
  });
});

describe("POST /api/billing/portal", () => {
  it("requires a signed-in user", async () => {
    await seedUser(null);
    expect((await startPortal({}, ANON)).status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects an unknown flow without calling Dodo", async () => {
    await seedUser("cus_test");
    expect((await startPortal({ flow: "refund_everything" })).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("creates the session by the stored Dodo customer id and accepts a flow", async () => {
    await seedUser("cus_portal_9");
    expect(await (await startPortal({ flow: "subscription_cancel" })).json()).toEqual({ url: portalUrl });
    expect(callsTo("/customers/cus_portal_9/customer-portal/session")).toHaveLength(1);
    const url = new URL(String(callsTo("/customers/cus_portal_9/customer-portal/session")[0]?.[0]));
    expect(url.searchParams.get("return_url")).toBe("http://localhost:3000/pricing");
    expect(callsTo("/checkouts")).toHaveLength(0);
  });

  it("returns NO_BILLING_ACCOUNT when Dodo has no customer for the user", async () => {
    await seedUser(null);
    const response = await startPortal();
    expect(response.status).toBe(400);
    expect(await response.clone().json()).toMatchObject({ code: "NO_BILLING_ACCOUNT" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns NO_BILLING_ACCOUNT without calling Dodo when the stored customer id is a Polar id", async () => {
    await seedUser(POLAR_CUSTOMER, "go");
    const response = await startPortal();
    expect(response.status).toBe(400);
    expect(await response.clone().json()).toMatchObject({ code: "NO_BILLING_ACCOUNT" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns NO_BILLING_ACCOUNT when Dodo 404s the stored customer id", async () => {
    await seedUser("cus_deleted_test");
    scenario.portalMissing = true;
    const response = await startPortal();
    expect(response.status).toBe(400);
    expect(await response.clone().json()).toMatchObject({ code: "NO_BILLING_ACCOUNT" });
    expect(callsTo("/customers/cus_deleted_test/customer-portal/session")).toHaveLength(1);
  });

  it("still returns the billing error for an unrelated Dodo 422", async () => {
    await seedUser("cus_portal_422");
    scenario.portalUnrelated422 = true;
    const response = await startPortal();
    expect(response.status).toBe(502);
    expect(await response.clone().json()).toMatchObject({ code: "BILLING_UNAVAILABLE" });
    expect(callsTo("/customers/cus_portal_422/customer-portal/session")).toHaveLength(1);
  });

  it("returns 503 when Dodo is unconfigured", async () => {
    await seedUser("cus_unconfigured");
    vi.stubEnv("DODO_PAYMENTS_API_KEY", "");
    const response = await startPortal();
    expect(response.status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
