/**
 * The Dodo Payments client and the two product ids.
 *
 * Configuration is read at call time, not import time, so a test can set a
 * key after the module is loaded and a missing key is a 503 at the route
 * rather than a crash during a build.
 */

import DodoPayments from "dodopayments";
import { Webhook, WebhookVerificationError } from "standardwebhooks";
import { AppError } from "@/lib/errors";
import { isLiveSubscriptionStatus } from "@/lib/billing/plans";

export type PaidPlanId = "go" | "premium";

export const PAID_PLAN_IDS: PaidPlanId[] = ["go", "premium"];

const PRODUCT_ENV: Record<PaidPlanId, string> = {
  go: "DODO_PRODUCT_GO",
  premium: "DODO_PRODUCT_PREMIUM",
};

const SUBSCRIPTION_PAGE_SIZE = 100;

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new AppError(
      "DODO_NOT_CONFIGURED",
      "Billing isn't available right now.",
      503
    );
  }
  return value;
}

/**
 * `DODO_PAYMENTS_ENVIRONMENT` selects the SDK environment. Unset (or anything
 * other than the two SDK environments) leaves the environment unset, which is
 * the SDK default, live mode.
 */
export function dodoEnvironment(): "test_mode" | "live_mode" | undefined {
  const value = process.env.DODO_PAYMENTS_ENVIRONMENT?.trim();
  return value === "test_mode" || value === "live_mode" ? value : undefined;
}

type DodoClient = InstanceType<typeof DodoPayments>;

let client: DodoClient | null = null;
let clientKey: string | null = null;

/** One client per token/environment, so a test that swaps keys is not reused. */
export function dodoClient(): DodoClient {
  const apiKey = required("DODO_PAYMENTS_API_KEY");
  const environment = dodoEnvironment();
  const baseURL = process.env.DODO_PAYMENTS_BASE_URL?.trim() || null;
  const key = `${environment ?? ""}\0${baseURL ?? ""}\0${apiKey}`;
  if (!client || clientKey !== key) {
    client = new DodoPayments({
      bearerToken: apiKey,
      ...(baseURL ? { baseURL } : environment ? { environment } : {}),
    });
    clientKey = key;
  }
  return client;
}

export function billingReturnOrigin(): string {
  const configured = process.env.AUTH_URL?.trim() || process.env.NEXT_PUBLIC_APP_URL?.trim();
  if (configured) {
    try {
      const url = new URL(configured);
      if (url.protocol === "https:" || url.protocol === "http:") return url.origin;
    } catch {
      // Fail closed when a deployment supplies an invalid origin.
    }
  } else if (process.env.NODE_ENV !== "production") {
    return "http://localhost:3000";
  }
  throw new AppError("BILLING_ORIGIN_NOT_CONFIGURED", "Billing isn't available right now.", 503);
}

export function productIdForPlan(plan: PaidPlanId): string {
  return required(PRODUCT_ENV[plan]);
}

/**
 * The plan a product id buys. `null` for a product this app did not
 * configure, so an unrelated product on the same account is ignored instead
 * of guessed at.
 */
export function planForProductId(productId: string | null | undefined): PaidPlanId | null {
  if (!productId) return null;
  for (const plan of PAID_PLAN_IDS) {
    const configured = process.env[PRODUCT_ENV[plan]]?.trim();
    if (configured && configured === productId) return plan;
  }
  return null;
}

/**
 * Dodo customer ids are `cus_…`; older Polar ids were UUIDs. A stored id
 * that is not Dodo-shaped names no Dodo customer, so the portal does not
 * call Dodo with it.
 */
export function isDodoCustomerId(customerId: string | null | undefined): customerId is string {
  return Boolean(customerId && customerId.startsWith("cus_"));
}

/** Dodo subscription ids are `sub_…`; older Polar ids were UUIDs. */
export function isDodoSubscriptionId(subscriptionId: string | null | undefined): subscriptionId is string {
  return Boolean(subscriptionId && subscriptionId.startsWith("sub_"));
}

/**
 * The first non-terminal subscription for a Dodo customer, or `null` when
 * Dodo has none. Dodo's list is page-number based and has no total count, so
 * stop on a short or empty page (or when a page cannot advance).
 */
export async function liveDodoSubscription(
  customerId: string,
  dodo: DodoClient = dodoClient()
): Promise<{ status?: string | null } | null> {
  let page = await dodo.subscriptions.list({
    customer_id: customerId,
    page_size: SUBSCRIPTION_PAGE_SIZE,
  });
  for (let pageCount = 0; pageCount < 100; pageCount += 1) {
    const items = page.items ?? [];
    for (const subscription of items) {
      if (isLiveSubscriptionStatus(subscription.status)) return subscription;
    }
    if (items.length < SUBSCRIPTION_PAGE_SIZE) break;
    const nextable = page as unknown as {
      hasNextPage?: () => boolean;
      getNextPage?: () => Promise<typeof page>;
    };
    if (typeof nextable.getNextPage !== "function") break;
    if (typeof nextable.hasNextPage === "function" && !nextable.hasNextPage()) break;
    const next = await nextable.getNextPage();
    if (!next || next === page) break;
    page = next;
  }
  return null;
}

/**
 * Dodo answers a customer-portal create for an unknown customer with 404
 * "Customer not found for this business". Other 4xx responses are not a
 * missing customer.
 */
export function missingDodoCustomer(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const status =
    (error as { status?: unknown }).status ??
    (error as { statusCode?: unknown }).statusCode;
  return status === 404;
}

export function billingApiError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  // Log only the error name and provider status: never the message, body or
  // any credential-bearing detail a provider error might carry.
  const name = error instanceof Error ? error.name : "UnknownError";
  const status =
    error && typeof error === "object"
      ? (error as { status?: unknown }).status ??
        (error as { statusCode?: unknown }).statusCode
      : undefined;
  console.error(
    `[billing] Billing request failed (${name}${typeof status === "number" ? ` status=${status}` : ""})`
  );
  return new AppError("BILLING_UNAVAILABLE", "Billing isn't available right now. Try again.", 502);
}

/**
 * Creates a checkout for the plan's product. The app user id is carried in
 * checkout metadata so the subscription webhook can link back to the account.
 */
export async function createBillingCheckoutUrl(input: {
  plan: PaidPlanId;
  userId: string;
  email?: string | null;
  name?: string | null;
  origin: string;
}): Promise<string> {
  const dodo = dodoClient();
  const checkout = await dodo.checkoutSessions.create({
    product_cart: [{ product_id: productIdForPlan(input.plan), quantity: 1 }],
    ...(input.email
      ? {
          customer: {
            email: input.email,
            ...(input.name ? { name: input.name } : {}),
          },
        }
      : {}),
    metadata: { user_id: input.userId },
    return_url: `${input.origin}/dashboard?upgraded=1`,
  });
  if (!checkout.checkout_url) {
    throw new AppError("BILLING_UNAVAILABLE", "Billing isn't available right now. Try again.", 502);
  }
  return checkout.checkout_url;
}

/** Creates a customer-portal session for a Dodo customer id. */
export async function createCustomerPortalUrl(input: {
  customerId: string;
  returnUrl: string;
}): Promise<string> {
  if (!isDodoCustomerId(input.customerId)) {
    throw new AppError("NO_BILLING_ACCOUNT", "Choose a plan to set up billing.", 400);
  }
  const dodo = dodoClient();
  const session = await dodo.customers.customerPortal.create(input.customerId, {
    return_url: input.returnUrl,
  });
  return session.link;
}

/**
 * Verifies a Dodo webhook with Standard Webhooks and returns the parsed
 * payload. A missing webhook key is a 503, not a bad signature, and this
 * path does not need the API key.
 */
export function verifyDodoWebhook(
  body: string,
  headers: Record<string, string>
): unknown {
  const webhookKey = required("DODO_PAYMENTS_WEBHOOK_KEY");
  return new Webhook(webhookKey).verify(body, headers);
}

/** Standard Webhooks reports a bad signature with this error type. */
export function isDodoWebhookVerificationError(error: unknown): boolean {
  return error instanceof WebhookVerificationError;
}
