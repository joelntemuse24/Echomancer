/**
 * The Polar client and the two product ids.
 *
 * Configuration is read at call time, not import time, so a test can set a
 * key after the module is loaded and a missing key is a 503 at the route
 * rather than a crash during a build. The SDK is pinned to the 2026-10 API
 * version the webhook endpoint is configured with.
 */

import { createPolar, type Environment, type models } from "@polar-sh/sdk/2026-10";
import { AppError } from "@/lib/errors";
import { isLiveSubscriptionStatus } from "@/lib/billing/plans";

export type PaidPlanId = "go" | "premium";

export const PAID_PLAN_IDS: PaidPlanId[] = ["go", "premium"];

const PRODUCT_ENV: Record<PaidPlanId, string> = {
  go: "POLAR_PRODUCT_GO",
  premium: "POLAR_PRODUCT_PREMIUM",
};

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new AppError(
      "POLAR_NOT_CONFIGURED",
      "Billing isn't available right now.",
      503
    );
  }
  return value;
}

/**
 * `POLAR_SERVER` selects the SDK environment. Unset (or anything other than
 * the two SDK environments) leaves the environment unset, which is the SDK
 * default, production.
 */
export function polarEnvironment(): Environment | undefined {
  const value = process.env.POLAR_SERVER?.trim();
  return value === "sandbox" || value === "production" ? value : undefined;
}

type Polar = ReturnType<typeof createPolar>;

let client: Polar | null = null;
let clientKey: string | null = null;

/** One client per token/environment, so a test that swaps keys is not reused. */
export function polarClient(): Polar {
  const accessToken = required("POLAR_ACCESS_TOKEN");
  const environment = polarEnvironment();
  const key = `${environment ?? ""}\0${accessToken}`;
  if (!client || clientKey !== key) {
    client = createPolar({
      accessToken,
      ...(environment ? { environment } : {}),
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
 * The first non-terminal subscription for an external customer (the app user
 * id), or `null` when Polar has none. Pages through every result.
 */
export async function livePolarSubscription(
  externalCustomerId: string,
  polar: Polar = polarClient()
): Promise<models.Subscription | null> {
  for await (const subscription of polar.subscriptions.iterList({
    external_customer_id: externalCustomerId,
  })) {
    if (isLiveSubscriptionStatus(subscription.status)) return subscription;
  }
  return null;
}

/**
 * Whether a Polar error detail names a missing customer. Polar answers a
 * customer-session create for an unknown customer with a 422 whose detail
 * entry is `{ loc: ["body", "customer_id" | "external_customer_id"],
 * msg: "Customer does not exist.", type: "value_error" }`. Other 422s (an
 * invalid return URL, a member problem, a malformed UUID) are not a missing
 * customer, so both the field and the message must match.
 */
function detailNamesMissingCustomer(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== "object" || depth > 4) return false;
  if (Array.isArray(value)) return value.some((entry) => detailNamesMissingCustomer(entry, depth + 1));
  const detail = value as { loc?: unknown; msg?: unknown; detail?: unknown; error?: unknown };
  if (
    detail.msg === "Customer does not exist." &&
    Array.isArray(detail.loc) &&
    detail.loc.some((part) => part === "customer_id" || part === "external_customer_id")
  ) {
    return true;
  }
  // The SDK's HTTPValidationError carries the parsed body as `.error`, holding
  // the `detail` list above; a plain body carries `detail` itself.
  return (
    detailNamesMissingCustomer(detail.detail, depth + 1) ||
    detailNamesMissingCustomer(detail.error, depth + 1)
  );
}

/**
 * There is no customer for that id: a 404 from Polar, or the specific 422
 * above. An SDK HTTPValidationError exposes `statusCode` and the parsed
 * `{ detail }` body as `error`.
 */
export function missingPolarCustomer(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const status = (error as { statusCode?: unknown; status?: unknown }).statusCode ??
    (error as { status?: unknown }).status;
  if (status === 404) return true;
  if (status !== 422) return false;
  return detailNamesMissingCustomer(error);
}

export function billingApiError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  // Log only the error name and provider status: never the message, body or
  // any credential-bearing detail a provider error might carry.
  const name = error instanceof Error ? error.name : "UnknownError";
  const status =
    error && typeof error === "object"
      ? (error as { statusCode?: unknown; status?: unknown }).statusCode ??
        (error as { status?: unknown }).status
      : undefined;
  console.error(
    `[billing] Billing request failed (${name}${typeof status === "number" ? ` status=${status}` : ""})`
  );
  return new AppError("BILLING_UNAVAILABLE", "Billing isn't available right now. Try again.", 502);
}

/**
 * Creates a checkout for the plan's product. The customer is attached to the
 * app account through `external_customer_id`, never a caller-supplied id:
 * the route builds these arguments from the signed-in session.
 */
export async function createBillingCheckoutUrl(input: {
  plan: PaidPlanId;
  userId: string;
  email?: string | null;
  name?: string | null;
  origin: string;
}): Promise<string> {
  const polar = polarClient();
  const checkout = await polar.checkouts.create({
    products: [productIdForPlan(input.plan)],
    external_customer_id: input.userId,
    ...(input.email ? { customer_email: input.email } : {}),
    ...(input.name ? { customer_name: input.name } : {}),
    customer_metadata: { user_id: input.userId },
    metadata: { user_id: input.userId },
    success_url: `${input.origin}/dashboard?upgraded=1`,
    return_url: `${input.origin}/pricing`,
  });
  return checkout.url;
}

/**
 * A stored customer id from before the Polar switch (`cus_…`) names no
 * Polar customer, so the portal session is created by the external
 * customer id (the app user id) instead of that stale id. The pricing page
 * uses the same test for whether a stored id is a Polar customer at all.
 */
export function isStaleCustomerId(customerId: string | null): boolean {
  return customerId != null && customerId.startsWith("cus_");
}

/** Creates a customer-portal session and returns its URL. */
export async function createCustomerPortalUrl(input: {
  userId: string;
  customerId?: string | null;
  returnUrl: string;
}): Promise<string> {
  const polar = polarClient();
  const session =
    input.customerId && !isStaleCustomerId(input.customerId)
      ? await polar.customerSessions.create({
          customer_id: input.customerId,
          return_url: input.returnUrl,
        })
      : await polar.customerSessions.create({
          external_customer_id: input.userId,
          return_url: input.returnUrl,
        });
  return session.customer_portal_url;
}
