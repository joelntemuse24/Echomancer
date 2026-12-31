import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execute } from "@/lib/turso";
import { ensureBillingSchema, getBillingAccount } from "@/lib/billing/store";
import { buildRequest, resetDatabase, SIGNED_IN_A } from "@/test/harness";
import { POST as checkout } from "./checkout/route";
import { POST as portal } from "./portal/route";

const USER = SIGNED_IN_A;
const ANON = `anon_${"b".repeat(32)}`;
const goInput = { plan: "go" };
const GO_PRODUCT = "product-go-test";
const PREMIUM_PRODUCT = "product-premium-test";
const checkoutUrl = "https://checkout.polar.test/session";
const portalUrl = "https://billing.polar.test/portal";

// Polar HTTP is mocked at fetch: the real SDK builds each request and the
// handlers run against these responses, but no test reaches the network.
const scenario = {
  subscriptions: [] as { id: string; status: string }[],
  portalMissing: false,
  portalMissingForCustomerId: false,
  portalMissing422: false,
  portalMissing422ForCustomerId: false,
  portalUnrelated422: false,
};

const fetchMock = vi.fn(async (input: unknown, init?: { method?: string; body?: string }) => {
  const url = String(input);
  const method = init?.method ?? "GET";
  if (url.includes("/v1/subscriptions/")) {
    return Response.json({
      items: scenario.subscriptions,
      pagination: { total_count: scenario.subscriptions.length, max_page: 1 },
    });
  }
  if (url.includes("/v1/checkouts/") && method === "POST") {
    return Response.json({ id: "checkout-test", url: checkoutUrl });
  }
  if (url.includes("/v1/customer-sessions/") && method === "POST") {
    const body = (() => {
      try {
        return JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
      } catch {
        return {};
      }
    })();
    if (scenario.portalMissing || (scenario.portalMissingForCustomerId && body.customer_id)) {
      return Response.json({ detail: "Customer not found" }, { status: 404 });
    }
    if (scenario.portalUnrelated422) {
      return Response.json(
        {
          detail: [{
            loc: ["body", "return_url"],
            msg: "Input should be a valid URL.",
            type: "value_error",
            input: body.return_url ?? null,
          }],
        },
        { status: 422 },
      );
    }
    if (scenario.portalMissing422 || (scenario.portalMissing422ForCustomerId && body.customer_id)) {
      // Polar's missing-customer 422, verbatim in shape: the SDK turns this
      // body into an HTTPValidationError carrying it as `error.detail`.
      const field = body.customer_id ? "customer_id" : "external_customer_id";
      return Response.json(
        {
          detail: [{
            loc: ["body", field],
            msg: "Customer does not exist.",
            type: "value_error",
            input: body.customer_id ?? body.external_customer_id ?? null,
          }],
        },
        { status: 422 },
      );
    }
    return Response.json({ customer_portal_url: portalUrl });
  }
  throw new Error(`Unexpected Polar request in test: ${method} ${url}`);
});

function callsTo(path: string) {
  return fetchMock.mock.calls.filter(([url]) => String(url).includes(path));
}

function postedBody(path: string) {
  const call = callsTo(path).at(-1);
  return call ? JSON.parse(String(call[1]?.body ?? "{}")) : null;
}

beforeEach(async () => {
  vi.resetAllMocks();
  scenario.subscriptions = [];
  scenario.portalMissing = false;
  scenario.portalMissingForCustomerId = false;
  scenario.portalMissing422 = false;
  scenario.portalMissing422ForCustomerId = false;
  scenario.portalUnrelated422 = false;
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("POLAR_ACCESS_TOKEN", "test-token");
  vi.stubEnv("POLAR_PRODUCT_GO", GO_PRODUCT);
  vi.stubEnv("POLAR_PRODUCT_PREMIUM", PREMIUM_PRODUCT);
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
  it("refuses anonymous requests and unknown plans without calling Polar", async () => {
    expect((await startCheckout(goInput, ANON)).status).toBe(401);
    expect((await startCheckout({ plan: "platinum" })).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns 503 when Polar is unconfigured", async () => {
    await seedUser(null);
    vi.stubEnv("POLAR_ACCESS_TOKEN", "");
    expect((await startCheckout()).status).toBe(503);
  });

  it("creates a checkout for the env product attached to the session user", async () => {
    await seedUser(null, "premium");
    expect(await (await startCheckout()).json()).toEqual({ url: checkoutUrl });
    const url = String(callsTo("/v1/checkouts/")[0]?.[0]);
    expect(url.startsWith("https://api.polar.sh/v1/checkouts/")).toBe(true);
    expect(postedBody("/v1/checkouts/")).toMatchObject({
      products: [GO_PRODUCT],
      external_customer_id: USER,
      customer_email: "ada@example.com",
      customer_name: "Ada",
      customer_metadata: { user_id: USER },
      metadata: { user_id: USER },
      success_url: "http://localhost:3000/dashboard?upgraded=1",
      return_url: "http://localhost:3000/pricing",
    });
    // A checkout by itself writes no billing columns and keeps any manual grant.
    expect(await getBillingAccount(USER)).toMatchObject({ customerId: null, planId: "premium" });
  });

  it("uses the premium product for the premium plan", async () => {
    await seedUser(null);
    expect((await startCheckout({ plan: "premium" })).status).toBe(200);
    expect(postedBody("/v1/checkouts/").products).toEqual([PREMIUM_PRODUCT]);
  });

  it("opens the portal instead of a second checkout when a subscription is live, even past due", async () => {
    await seedUser("polar-customer-1");
    scenario.subscriptions = [
      { id: "sub-canceled", status: "canceled" },
      { id: "sub-past-due", status: "past_due" },
    ];
    expect(await (await startCheckout()).json()).toEqual({ url: portalUrl });
    expect(callsTo("/v1/checkouts/")).toHaveLength(0);
    expect(callsTo("/v1/customer-sessions/")).toHaveLength(1);
  });

  it("retries the portal by external customer id when Polar 404s the stored customer id", async () => {
    await seedUser("polar-customer-stale");
    scenario.subscriptions = [{ id: "sub-live", status: "active" }];
    scenario.portalMissingForCustomerId = true;
    expect(await (await startCheckout()).json()).toEqual({ url: portalUrl });
    expect(callsTo("/v1/customer-sessions/")).toHaveLength(2);
    expect(postedBody("/v1/customer-sessions/")).toMatchObject({
      external_customer_id: USER,
      return_url: "http://localhost:3000/pricing",
    });
    expect(postedBody("/v1/customer-sessions/")).not.toHaveProperty("customer_id");
  });

  it("returns NO_BILLING_ACCOUNT when Polar has no customer for the live subscription's portal session", async () => {
    await seedUser("polar-customer-1");
    scenario.subscriptions = [{ id: "sub-live", status: "active" }];
    scenario.portalMissing = true;
    const response = await startCheckout();
    expect(response.status).toBe(400);
    expect(await response.clone().json()).toMatchObject({ code: "NO_BILLING_ACCOUNT" });
    expect(callsTo("/v1/checkouts/")).toHaveLength(0);
  });

  it("retries the portal by external customer id when Polar 422s the stored customer id as missing", async () => {
    await seedUser("polar-customer-stale");
    scenario.subscriptions = [{ id: "sub-live", status: "active" }];
    scenario.portalMissing422ForCustomerId = true;
    expect(await (await startCheckout()).json()).toEqual({ url: portalUrl });
    expect(callsTo("/v1/checkouts/")).toHaveLength(0);
    expect(callsTo("/v1/customer-sessions/")).toHaveLength(2);
    expect(postedBody("/v1/customer-sessions/")).toMatchObject({ external_customer_id: USER });
    expect(postedBody("/v1/customer-sessions/")).not.toHaveProperty("customer_id");
  });

  it("returns NO_BILLING_ACCOUNT when Polar 422s the portal session as missing for both ids", async () => {
    await seedUser("polar-customer-1");
    scenario.subscriptions = [{ id: "sub-live", status: "active" }];
    scenario.portalMissing422 = true;
    const response = await startCheckout();
    expect(response.status).toBe(400);
    expect(await response.clone().json()).toMatchObject({ code: "NO_BILLING_ACCOUNT" });
    expect(callsTo("/v1/checkouts/")).toHaveLength(0);
  });

  it("creates a checkout for a user whose only stored customer is from the previous provider", async () => {
    await seedUser("cus_stale_old", "go");
    expect(await (await startCheckout({ plan: "premium" })).json()).toEqual({ url: checkoutUrl });
    expect(postedBody("/v1/checkouts/")).toMatchObject({
      products: [PREMIUM_PRODUCT],
      external_customer_id: USER,
    });
    // The existing plan is kept and no billing columns are rewritten.
    expect(await getBillingAccount(USER)).toMatchObject({ customerId: "cus_stale_old", planId: "go" });
  });
});

describe("POST /api/billing/portal", () => {
  it("requires a signed-in user", async () => {
    await seedUser(null);
    expect((await startPortal({}, ANON)).status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects an unknown flow without calling Polar", async () => {
    await seedUser("polar-customer-1");
    expect((await startPortal({ flow: "refund_everything" })).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("creates the session by the stored Polar customer id and accepts a flow", async () => {
    await seedUser("polar-customer-9");
    expect(await (await startPortal({ flow: "subscription_cancel" })).json()).toEqual({ url: portalUrl });
    expect(postedBody("/v1/customer-sessions/")).toMatchObject({
      customer_id: "polar-customer-9",
      return_url: "http://localhost:3000/pricing",
    });
    expect(postedBody("/v1/customer-sessions/")).not.toHaveProperty("external_customer_id");
  });

  it("creates the session by external customer id when the stored id is from the previous provider", async () => {
    await seedUser("cus_stale_old");
    expect(await (await startPortal()).json()).toEqual({ url: portalUrl });
    expect(postedBody("/v1/customer-sessions/")).toMatchObject({
      external_customer_id: USER,
      return_url: "http://localhost:3000/pricing",
    });
  });

  it("returns NO_BILLING_ACCOUNT when Polar has no customer for the user", async () => {
    await seedUser(null);
    scenario.portalMissing = true;
    const response = await startPortal();
    expect(response.status).toBe(400);
    expect(await response.clone().json()).toMatchObject({ code: "NO_BILLING_ACCOUNT" });
  });

  it("returns NO_BILLING_ACCOUNT when Polar 422s the external customer id as missing", async () => {
    // The reported case: an active granted/legacy plan whose only stored
    // customer is an old Stripe id, so the portal is created by external id.
    await seedUser("cus_stale_old", "go");
    scenario.portalMissing422 = true;
    const response = await startPortal();
    expect(response.status).toBe(400);
    expect(await response.clone().json()).toMatchObject({ code: "NO_BILLING_ACCOUNT" });
    expect(callsTo("/v1/customer-sessions/")).toHaveLength(1);
    expect(postedBody("/v1/customer-sessions/")).toMatchObject({ external_customer_id: USER });
    expect(postedBody("/v1/customer-sessions/")).not.toHaveProperty("customer_id");
  });

  it("returns NO_BILLING_ACCOUNT when Polar 422s the stored customer id and the external retry as missing", async () => {
    await seedUser("11111111-2222-4333-8444-555555555555");
    scenario.portalMissing422 = true;
    const response = await startPortal();
    expect(response.status).toBe(400);
    expect(await response.clone().json()).toMatchObject({ code: "NO_BILLING_ACCOUNT" });
    expect(callsTo("/v1/customer-sessions/")).toHaveLength(2);
    expect(postedBody("/v1/customer-sessions/")).toMatchObject({ external_customer_id: USER });
  });

  it("retries by external customer id when Polar 422s only the stored customer id as missing", async () => {
    await seedUser("11111111-2222-4333-8444-555555555555");
    scenario.portalMissing422ForCustomerId = true;
    expect(await (await startPortal()).json()).toEqual({ url: portalUrl });
    expect(callsTo("/v1/customer-sessions/")).toHaveLength(2);
    expect(postedBody("/v1/customer-sessions/")).toMatchObject({ external_customer_id: USER });
    expect(postedBody("/v1/customer-sessions/")).not.toHaveProperty("customer_id");
  });

  it("still returns the billing error for an unrelated Polar 422", async () => {
    await seedUser("11111111-2222-4333-8444-555555555555");
    scenario.portalUnrelated422 = true;
    const response = await startPortal();
    expect(response.status).toBe(502);
    expect(await response.clone().json()).toMatchObject({ code: "BILLING_UNAVAILABLE" });
    expect(callsTo("/v1/customer-sessions/")).toHaveLength(1);
  });
});
