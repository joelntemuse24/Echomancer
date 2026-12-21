/**
 * @vitest-environment jsdom
 *
 * The pricing page's call to action is a billing decision, not copy:
 * a reader on Go must see "Current plan" and a way into the portal for
 * Premium, never a second checkout. An account whose period lapsed still
 * has a Stripe customer, so it must still see the portal — keying that off
 * the resolved plan would hide it and loop it into checkout's 409.
 */

import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// next/font/google is empty outside the Next compiler. The page calls
// Cormorant_SC at import, which is the real small-caps face.
vi.mock("next/font/google", () => ({
  Cormorant_SC: () => ({
    className: "font-cormorant-sc",
    style: { fontFamily: "Cormorant SC", fontWeight: 400 },
  }),
}));
import { execute } from "@/lib/turso";
import { ensureBillingSchema } from "@/lib/billing/store";
import { SESSION_COOKIE, signSessionToken } from "@/lib/auth/session";
import { resetDatabase } from "@/test/harness";
import PricingPage from "./page";

const USER = "user_" + "a".repeat(32);

async function seed(planId: string | null, renewsAt: number | null, customerId: string | null) {
  await ensureBillingSchema();
  await execute(
    `INSERT INTO users (id, google_sub, email, name, email_verified, plan_id, plan_renews_at, billing_customer_id)
     VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
    [USER, `sub-${USER}`, "ada@example.com", "Ada", planId, renewsAt, customerId]
  );
}

async function renderAs(userId: string | null): Promise<string> {
  const { cookies } = await import("next/headers");
  const value = userId ? await signSessionToken(userId) : null;
  vi.mocked(cookies).mockResolvedValue({
    get: (name: string) =>
      value && name === SESSION_COOKIE ? { name, value } : undefined,
  } as unknown as Awaited<ReturnType<typeof cookies>>);
  // SSR splits text nodes with `<!-- -->`; assertions read the words.
  return (await renderToString(await PricingPage())).replaceAll("<!-- -->", "");
}

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({ get: () => undefined })),
}));

beforeEach(async () => {
  await resetDatabase();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("pricing page CTAs", () => {
  it("signed out: paid tiers link to sign-in, no billing buttons", async () => {
    const html = await renderAs(null);
    expect(html).not.toContain("listen more");
    expect(html).not.toContain("font-cormorant-sc");
    expect(html).not.toContain("Listen to more books");
    expect(html).not.toContain("font-variant-caps");
    expect(html).toContain(">Plans</h1>");
    expect(html).toContain("25 hours of narration per month");
    expect(html).toContain("100 hours of narration");
    expect(html).not.toContain("100 hours of narration per month");
    expect(html).toContain("Unlimited");
    expect(html).not.toContain("Download the finished book");
    expect(html).not.toContain("One narrator for the whole book");
    expect(html).not.toContain("A different voice for each chapter");
    expect(html).not.toContain("Hours of narration, renewed each month.");
    expect(html).not.toContain("No subscription");
    expect(html).not.toContain("Studio features");
    expect(html.toLowerCase()).not.toContain("studio");
    expect(html).toContain("Choose Go");
    expect(html).toContain("/sign-in?next=/pricing");
    expect(html).not.toContain("Current plan");
    expect(html).not.toContain("Change plan");
  });

  it("on Go: Current plan, Change plan to the portal, no second checkout", async () => {
    const future = Math.floor(Date.now() / 1000) + 86_400;
    await seed("go", future, "cus_go");
    const html = await renderAs(USER);
    expect(html).toContain("Current plan");
    expect(html).toContain("Change plan");
    expect(html).toContain("Manage subscription");
    expect(html).not.toContain("Choose Go");
  });

  it("lapsed but still a Stripe customer: the portal stays reachable", async () => {
    const past = Math.floor(Date.now() / 1000) - 86_400;
    await seed("go", past, "cus_lapsed");
    const html = await renderAs(USER);
    // Resolved back to Standard, so Standard is the current plan — but the
    // paid tiers must offer the portal, not a fresh checkout.
    expect(html).toContain("Current plan");
    expect(html).toContain("Manage subscription");
    expect(html).toContain("Change plan");
  });

  it("signed in without a customer: checkout, no portal", async () => {
    await seed(null, null, null);
    const html = await renderAs(USER);
    expect(html).toContain("Choose Go");
    expect(html).not.toContain("Manage subscription");
    expect(html).not.toContain("Change plan");
  });
});
