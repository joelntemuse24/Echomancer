/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { cookies } from "next/headers";
import { NextRequest } from "next/server";
import type Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as logout } from "@/app/api/auth/logout/route";
import { SESSION_COOKIE, signSessionToken } from "@/lib/auth/session";
import { ensureBillingSchema } from "@/lib/billing/store";
import { liveBillingSubscription, stripeClient } from "@/lib/billing/stripe";
import { AppError } from "@/lib/errors";
import { execute } from "@/lib/turso";
import { resetDatabase } from "@/test/harness";
import PricingPage from "./page";

vi.mock("next/font/google", () => ({
  Cormorant_SC: () => ({ className: "font-cormorant-sc", style: { fontFamily: "Cormorant SC", fontWeight: 400 } }),
}));
vi.mock("next/headers", () => ({ cookies: vi.fn() }));
vi.mock("@/lib/billing/stripe", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/billing/stripe")>();
  return { ...actual, stripeClient: vi.fn(actual.stripeClient), liveBillingSubscription: vi.fn() };
});

vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const USER = "user_" + "a".repeat(32);
const FUTURE = Math.floor(Date.now() / 1000) + 86_400;
const PAST = FUTURE - 2 * 86_400;
const futureDate = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" }).format(FUTURE * 1000);

async function seed({
  plan = null, renewsAt = null, customer = null, status = null, cancelAt = null,
  paymentFailed = false, grant = null,
}: {
  plan?: string | null; renewsAt?: number | null; customer?: string | null;
  status?: string | null; cancelAt?: number | null; paymentFailed?: boolean; grant?: string | null;
} = {}) {
  await ensureBillingSchema();
  await execute(
    `INSERT INTO users (id, google_sub, email, name, email_verified, plan_id, plan_renews_at,
       billing_customer_id, billing_subscription_id, billing_status, billing_cancel_at,
       billing_payment_failed, billing_grant_plan_id, billing_grant_renews_at)
     VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [USER, `sub-${USER}`, "ada@example.com", "Ada", plan, renewsAt, customer,
      status ? "sub_pricing" : null, status, cancelAt, Number(paymentFailed), grant, grant ? FUTURE : null],
  );
}

function setCookie(value: string | undefined) {
  vi.mocked(cookies).mockResolvedValue({
    get: (name: string) => value && name === SESSION_COOKIE ? { name, value } : undefined,
  } as unknown as Awaited<ReturnType<typeof cookies>>);
}

async function show(userId: string | null = USER) {
  setCookie(userId ? await signSessionToken(userId) : undefined);
  return render(await PricingPage());
}

function paidCard(name: "Go" | "Premium") {
  return within(screen.getByRole("heading", { name }).closest("article")!);
}

function expectSignedOut() {
  for (const plan of ["Go", "Premium"] as const) {
    expect(paidCard(plan).getByRole("link", { name: `Choose ${plan}` }).getAttribute("href")).toBe("/sign-in?next=/pricing");
  }
  expect(screen.getByRole("link", { name: "Start listening" }).getAttribute("href")).toBe("/sign-in?next=/dashboard");
  expect(screen.queryByRole("region", { name: "Your billing" })).toBeNull();
  expect(screen.queryAllByRole("button")).toHaveLength(0);
}

function standardCheckout() {
  expect(screen.getByRole("button", { name: "Choose Go" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Choose Premium" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Change plan" })).toBeNull();
}

beforeEach(async () => {
  await resetDatabase();
  vi.mocked(liveBillingSubscription).mockReset().mockResolvedValue(null);
  vi.mocked(stripeClient).mockClear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("pricing", () => {
  it("shows plans and routes signed-out viewers through sign-in", async () => {
    await show(null);
    expect(screen.getByRole("heading", { name: "Plans" })).toBeTruthy();
    expect(screen.getByText("25 hours of narration per month")).toBeTruthy();
    expect(screen.getByText("100 hours of narration")).toBeTruthy();
    expect(screen.getByText("Unlimited")).toBeTruthy();
    expect(paidCard("Go").getByText("€8")).toBeTruthy();
    expect(paidCard("Premium").getByText("€20")).toBeTruthy();
    expectSignedOut();
  });

  it("shows plan, status, renewal and sends the expected portal flows", async () => {
    await seed({ plan: "go", renewsAt: FUTURE, customer: "cus_active", status: "active" });
    await show();
    const summary = within(screen.getByRole("region", { name: "Your billing" }));
    expect(summary.getByText("Go")).toBeTruthy();
    expect(summary.getByText("Active")).toBeTruthy();
    expect(summary.getByText(`Renews ${futureDate}`)).toBeTruthy();
    expect(paidCard("Go").getByText("Current plan")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Choose/ })).toBeNull();
    await clickBilling("Manage payment methods", "/api/billing/portal", {});
    await clickBilling("Invoices", "/api/billing/portal", {});
    await clickBilling("Change plan", "/api/billing/portal", { flow: "subscription_update" });
    await clickBilling("Cancel subscription", "/api/billing/portal", { flow: "subscription_cancel" });
    expect(liveBillingSubscription).not.toHaveBeenCalled();
  });

  it("shows the scheduled end instead of a renewal or another cancellation action", async () => {
    await seed({ plan: "go", renewsAt: FUTURE, customer: "cus_canceling", status: "active", cancelAt: FUTURE });
    await show();
    expect(screen.getByText(`Cancels on ${futureDate}`)).toBeTruthy();
    expect(screen.queryByText(/Renews /)).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel subscription" })).toBeNull();
  });

  it("keeps billing actions for a lapsed, live subscription and offers direct payment recovery", async () => {
    await seed({ plan: "go", renewsAt: PAST, customer: "cus_past_due", status: "past_due", paymentFailed: true });
    await show();
    expect(screen.getByText("Past due")).toBeTruthy();
    expect(screen.getByText("Current plan").closest("article")?.textContent).toContain("Standard");
    expect(screen.getByText(/Your payment failed/)).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Change plan" })).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Choose Go" })).toBeNull();
    await clickBilling("Update payment method", "/api/billing/portal", { flow: "payment_method_update" });
  });

  it("offers checkout and the generic portal when stored status confirms termination", async () => {
    await seed({ customer: "cus_canceled", status: "canceled" });
    await show();
    expect(screen.getByText("Ended")).toBeTruthy();
    standardCheckout();
    expect(screen.getByRole("button", { name: "Invoices" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Manage payment methods" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Cancel subscription" })).toBeNull();
    expect(liveBillingSubscription).not.toHaveBeenCalled();
    await clickBilling("Choose Go", "/api/billing/checkout", { plan: "go" });
  });

  it("resolves a live legacy subscription whose entitlement has lapsed", async () => {
    await seed({ plan: "go", renewsAt: PAST, customer: "cus_legacy_live" });
    vi.mocked(liveBillingSubscription).mockResolvedValue({ status: "active", items: { data: [] } } as unknown as Stripe.Subscription);
    await show();
    expect(liveBillingSubscription).toHaveBeenCalledWith("cus_legacy_live");
    expect(screen.getAllByRole("button", { name: "Change plan" })).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Choose Go" })).toBeNull();
  });

  it.each([null, "go"])("allows checkout when Stripe confirms no live subscription (stored plan %s)", async (plan) => {
    await seed({ plan, renewsAt: PAST, customer: "cus_no_live" });
    await show();
    expect(liveBillingSubscription).toHaveBeenCalledWith("cus_no_live");
    standardCheckout();
    expect(screen.getByRole("button", { name: "Invoices" })).toBeTruthy();
  });

  it.each([null, "go"])("keeps the generic portal when Stripe cannot confirm the state (stored plan %s)", async (plan) => {
    await seed({ plan, renewsAt: PAST, customer: "cus_unreachable" });
    vi.mocked(liveBillingSubscription).mockRejectedValue(new Error("Stripe unavailable"));
    await show();
    expect(screen.getByText("Status unavailable")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Invoices" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Choose Go" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel subscription" })).toBeNull();
    if (plan) expect(screen.getAllByRole("button", { name: "Manage subscription" })).toHaveLength(2);
  });

  it("uses effective manual-grant entitlements and keeps checkout separate from the portal", async () => {
    await seed({ grant: "premium" });
    await show();
    expect(paidCard("Premium").getByText("Current plan")).toBeTruthy();
    expect(paidCard("Go").getByRole("button", { name: "Choose Go" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Invoices" })).toBeNull();
    expect(liveBillingSubscription).not.toHaveBeenCalled();
  });

  it("uses Stripe currency and interval, with a fallback only for the unconfigured tier", async () => {
    vi.stubEnv("STRIPE_PRICE_GO", "price_test_go");
    const retrieve = vi.fn().mockResolvedValue({
      active: true, billing_scheme: "per_unit", type: "recurring", unit_amount: 1234, currency: "usd",
      recurring: { interval: "month", interval_count: 3, usage_type: "licensed" },
    });
    vi.mocked(stripeClient).mockReturnValueOnce({ prices: { retrieve } } as unknown as Stripe);
    await show(null);
    expect(retrieve).toHaveBeenCalledWith("price_test_go");
    expect(paidCard("Go").getByText("$12.34")).toBeTruthy();
    expect(paidCard("Go").getByText("every 3 months")).toBeTruthy();
    expect(paidCard("Premium").getByText("€20")).toBeTruthy();
  });

  it("uses the local price when a price ID is configured but the Stripe key is missing", async () => {
    vi.stubEnv("STRIPE_PRICE_GO", "price_test_go");
    vi.mocked(stripeClient).mockImplementationOnce(() => {
      throw new AppError("STRIPE_NOT_CONFIGURED", "Missing key", 503);
    });
    await show(null);
    expect(paidCard("Go").getByText("€8")).toBeTruthy();
    expect(paidCard("Go").getByText("per month")).toBeTruthy();
  });

  it("shows unavailable for a configured Stripe price that cannot be retrieved", async () => {
    vi.stubEnv("STRIPE_PRICE_GO", "price_test_go");
    vi.mocked(stripeClient).mockReturnValueOnce({
      prices: { retrieve: vi.fn().mockRejectedValue(new Error("missing price")) },
    } as unknown as Stripe);
    await show(null);
    expect(paidCard("Go").getByText("Price unavailable")).toBeTruthy();
    expect(paidCard("Go").queryByText("€8")).toBeNull();
    expect(paidCard("Premium").getByText("€20")).toBeTruthy();
  });

  it("clears the signed-in pricing actions when the same session cookie is replaced at logout", async () => {
    await seed({ plan: "go", renewsAt: FUTURE, customer: "cus_logout", status: "active" });
    const token = await signSessionToken(USER);
    setCookie(token);
    const view = render(await PricingPage());
    expect(screen.getByRole("button", { name: "Invoices" })).toBeTruthy();
    const response = await logout(new NextRequest("http://localhost/api/auth/logout", {
      method: "POST", headers: { cookie: `${SESSION_COOKIE}=${token}` },
    }));
    const anonymousToken = response.cookies.get(SESSION_COOKIE)?.value;
    expect(anonymousToken).toBeTruthy();
    expect(anonymousToken).not.toBe(token);
    setCookie(anonymousToken);
    view.rerender(await PricingPage());
    expectSignedOut();
    expect(screen.queryByText("Current plan")).toBeNull();
  });
});

async function clickBilling(label: string, path: string, body: object) {
  let resolve!: (response: Response) => void;
  const request = vi.fn(() => new Promise<Response>((done) => { resolve = done; }));
  vi.stubGlobal("fetch", request);
  const button = screen.getByRole("button", { name: label }) as HTMLButtonElement;
  fireEvent.click(button);
  expect(button.disabled).toBe(true);
  expect(button.textContent).toBe("Opening…");
  expect(request).toHaveBeenCalledExactlyOnceWith(path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  resolve(new Response(JSON.stringify({ error: `Retry ${label}` }), { status: 503 }));
  await screen.findByText(`Retry ${label}`);
  await waitFor(() => expect(button.disabled).toBe(false));
}
