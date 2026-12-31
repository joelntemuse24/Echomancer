/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { cookies } from "next/headers";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as logout } from "@/app/api/auth/logout/route";
import { SESSION_COOKIE, signSessionToken } from "@/lib/auth/session";
import { ensureBillingSchema } from "@/lib/billing/store";
import { execute } from "@/lib/turso";
import { resetDatabase } from "@/test/harness";
import PricingPage from "./page";

vi.mock("next/headers", () => ({ cookies: vi.fn() }));

vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const USER = "user_" + "a".repeat(32);
const POLAR_CUSTOMER = "11111111-2222-4333-8444-555555555555";
const POLAR_SUBSCRIPTION = "22222222-3333-4444-8555-666666666666";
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
      status ? POLAR_SUBSCRIPTION : null, status, cancelAt, Number(paymentFailed), grant, grant ? FUTURE : null],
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
    expect(paidCard("Premium").getByText("€16")).toBeTruthy();
    expectSignedOut();
  });

  it("shows plan, status, renewal and sends the expected portal flows", async () => {
    await seed({ plan: "go", renewsAt: FUTURE, customer: POLAR_CUSTOMER, status: "active" });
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
  });

  it("shows the scheduled end instead of a renewal or another cancellation action", async () => {
    await seed({ plan: "go", renewsAt: FUTURE, customer: POLAR_CUSTOMER, status: "active", cancelAt: FUTURE });
    await show();
    expect(screen.getByText(`Cancels on ${futureDate}`)).toBeTruthy();
    expect(screen.queryByText(/Renews /)).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel subscription" })).toBeNull();
  });

  it("keeps billing actions for a lapsed, live subscription and offers direct payment recovery", async () => {
    await seed({ plan: "go", renewsAt: PAST, customer: POLAR_CUSTOMER, status: "past_due", paymentFailed: true });
    await show();
    expect(screen.getByText("Past due")).toBeTruthy();
    expect(screen.getByText("Current plan").closest("article")?.textContent).toContain("Standard");
    expect(screen.getByText(/Your payment failed/)).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Change plan" })).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Choose Go" })).toBeNull();
    await clickBilling("Update payment method", "/api/billing/portal", { flow: "payment_method_update" });
  });

  it("offers checkout and the generic portal to a past Polar customer when stored status confirms termination", async () => {
    await seed({ customer: POLAR_CUSTOMER, status: "canceled" });
    await show();
    expect(screen.getByText("Ended")).toBeTruthy();
    standardCheckout();
    expect(screen.getByRole("button", { name: "Invoices" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Manage payment methods" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Cancel subscription" })).toBeNull();
    await clickBilling("Choose Go", "/api/billing/checkout", { plan: "go" });
  });

  it("treats a legacy paid row with only an old Stripe customer as having no Polar subscription", async () => {
    await seed({ plan: "go", renewsAt: PAST, customer: "cus_legacy_live" });
    await show();
    expect(screen.getByText("No subscription")).toBeTruthy();
    standardCheckout();
    expect(screen.queryByRole("button", { name: "Manage subscription" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Manage payment methods" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Invoices" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel subscription" })).toBeNull();
  });

  it("offers checkout to a signed-in user with no billing customer", async () => {
    await seed({ customer: null });
    await show();
    expect(screen.getByText("No subscription")).toBeTruthy();
    standardCheckout();
  });

  it("does not offer checkout for a customer with no stored status", async () => {
    await seed({ customer: "polar-customer-1" });
    await show();
    expect(screen.getByText("Status unavailable")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Invoices" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Choose Go" })).toBeNull();
  });

  it("uses effective manual-grant entitlements and keeps checkout separate from the portal", async () => {
    await seed({ grant: "premium" });
    await show();
    expect(paidCard("Premium").getByText("Current plan")).toBeTruthy();
    expect(paidCard("Go").getByRole("button", { name: "Choose Go" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Manage subscription" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Manage payment methods" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Invoices" })).toBeNull();
  });

  it("keeps an existing Go plan with only an old Stripe customer and offers Premium through checkout", async () => {
    await seed({ plan: "go", renewsAt: FUTURE, customer: "cus_old_stripe" });
    await show();
    const summary = within(screen.getByRole("region", { name: "Your billing" }));
    expect(summary.getByText("Go")).toBeTruthy();
    expect(summary.getByText("No subscription")).toBeTruthy();
    expect(paidCard("Go").getByText("Current plan")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Manage subscription" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Manage payment methods" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Invoices" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel subscription" })).toBeNull();
    await clickBilling("Choose Premium", "/api/billing/checkout", { plan: "premium" });
  });

  it("keeps a manual grant with only an old Stripe customer and offers the other plan through checkout", async () => {
    await seed({ grant: "premium", customer: "cus_old_stripe" });
    await show();
    expect(paidCard("Premium").getByText("Current plan")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Manage subscription" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Manage payment methods" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Invoices" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel subscription" })).toBeNull();
    await clickBilling("Choose Go", "/api/billing/checkout", { plan: "go" });
  });

  it("clears the signed-in pricing actions when the same session cookie is replaced at logout", async () => {
    await seed({ plan: "go", renewsAt: FUTURE, customer: POLAR_CUSTOMER, status: "active" });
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
