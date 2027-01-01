import { planForProductId, type PaidPlanId } from "@/lib/billing/dodo";

/**
 * One snapshot of a user's plan state, already mapped from a Dodo delivery.
 * The store applies these without knowing which provider sent them: `set`
 * grants or refreshes the plan, `hold` keeps the stored plan and renewal
 * (granting nothing when none is stored yet) and only updates the status,
 * cancellation and payment-failure flags, and `clear` removes the paid
 * plan. `cancelAt` being `undefined` means "not carried by this event, keep
 * the stored value"; `null` clears a scheduled cancellation.
 */
export interface SubscriptionState {
  /** The webhook-id header: the unique id of this delivery. */
  eventId: string;
  /** Event time in unix milliseconds, from the payload timestamp. */
  eventAt: number;
  /** The app user id (checkout `metadata.user_id`), when carried. */
  userId: string | null;
  /** The Dodo customer id. */
  customerId: string;
  subscriptionId: string;
  kind: "set" | "clear" | "hold";
  planId: PaidPlanId | null;
  /** `next_billing_date` in unix seconds, when carried. */
  renewsAt: number | null;
  status: string | null;
  cancelAt?: number | null;
  paymentFailed?: boolean;
}

type Json = Record<string, unknown>;

function asObject(value: unknown): Json | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Json;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function asId(value: unknown): string | null {
  const object = asObject(value);
  return asString(value) ?? asString(object?.customer_id) ?? asString(object?.id);
}

/** ISO timestamp to unix milliseconds, or null when unparseable. */
function asTimestampMs(value: unknown): number | null {
  const text = asString(value);
  if (!text) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

/** ISO timestamp to unix seconds, or null when unparseable. */
function asTimestampSeconds(value: unknown): number | null {
  const ms = asTimestampMs(value);
  return ms === null ? null : Math.floor(ms / 1000);
}

function statusFromType(type: string): string | null {
  switch (type) {
    case "subscription.active":
    case "subscription.renewed":
    case "subscription.plan_changed":
    case "subscription.unpaused":
    case "subscription.reactivated":
    case "subscription.updated":
      return "active";
    case "subscription.on_hold":
      return "on_hold";
    case "subscription.past_due":
      return "past_due";
    case "subscription.paused":
      return "paused";
    case "subscription.cancelled":
      return "cancelled";
    case "subscription.failed":
      return "failed";
    case "subscription.expired":
      return "expired";
    default:
      return null;
  }
}

function fromSubscription(
  type: string,
  data: Json,
  eventId: string,
  eventAt: number
): SubscriptionState | null {
  const subscriptionId = asString(data.subscription_id) ?? asId(data.id);
  const customer = asObject(data.customer);
  const customerId =
    asString(customer?.customer_id) ??
    asString(data.customer_id) ??
    asId(data.customer);
  if (!subscriptionId || !customerId) return null;

  const metadata = asObject(data.metadata);
  const customerMetadata = asObject(customer?.metadata);
  const userId =
    asString(metadata?.user_id) ??
    asString(customerMetadata?.user_id);

  const planId = planForProductId(asId(data.product_id) ?? asId(data.product));
  const periodEnd = asTimestampSeconds(
    data.next_billing_date ?? data.expires_at ?? data.current_period_end
  );
  const cancelAtPeriodEnd = data.cancel_at_next_billing_date === true;
  const scheduledCancelAt = cancelAtPeriodEnd ? periodEnd : null;

  const base = {
    eventId,
    eventAt,
    userId,
    customerId,
    subscriptionId,
    planId,
    renewsAt: periodEnd,
  };

  // Failed is terminal regardless of the product or a stale status field.
  if (type === "subscription.failed") {
    return {
      ...base,
      kind: "clear",
      status: "failed",
      cancelAt: null,
      paymentFailed: true,
    };
  }
  if (type === "subscription.expired") {
    return {
      ...base,
      kind: "clear",
      status: "expired",
      cancelAt: null,
      paymentFailed: false,
    };
  }

  let status = asString(data.status) ?? statusFromType(type);
  if (!status) return null;
  if (type === "subscription.paused") status = "paused";
  else if (type === "subscription.on_hold") status = "on_hold";
  else if (type === "subscription.past_due") status = "past_due";

  if (status === "failed") {
    return {
      ...base,
      kind: "clear",
      status: "failed",
      cancelAt: null,
      paymentFailed: true,
    };
  }
  if (status === "expired" || status === "cancelled") {
    return {
      ...base,
      kind: "clear",
      status,
      cancelAt: null,
      paymentFailed: false,
    };
  }
  if (status === "paused") {
    return { ...base, kind: "clear", status: "paused", cancelAt: null, paymentFailed: false };
  }

  // Pending and failed-renewal states keep the paid-through access until the
  // period ends and do not change the stored plan.
  if (status === "pending") {
    if (!planId) return null;
    return {
      ...base,
      kind: "hold",
      status,
      cancelAt: scheduledCancelAt,
      paymentFailed: false,
    };
  }
  if (status === "on_hold" || status === "past_due") {
    if (!planId) return null;
    return {
      ...base,
      kind: "hold",
      status,
      cancelAt: scheduledCancelAt,
      paymentFailed: true,
    };
  }

  // active / trialing, and lifecycle events that land on an active
  // subscription (renewed, updated, plan changed, reactivated, unpaused):
  // grant the configured product's plan. A reactivated/unpaused event carries
  // cancel_at_next_billing_date false, so its scheduled cancellation clears.
  if (status === "active" || status === "trialing") {
    if (!planId) return null;
    return {
      ...base,
      kind: "set",
      status,
      cancelAt: scheduledCancelAt,
      paymentFailed: false,
    };
  }

  return null;
}

/**
 * Maps a verified Dodo payload onto a plan-state snapshot. `deliveryId` is
 * the webhook-id header, the only delivery id Dodo sends. Non-subscription
 * events (payment.*, checkout_session.*, customer.*, …) map to `null` and are
 * acknowledged and ignored by the route.
 */
export function subscriptionStateFromDodoEvent(
  event: unknown,
  deliveryId?: string | null
): SubscriptionState | null {
  const payload = asObject(event);
  const type = asString(payload?.type);
  const data = asObject(payload?.data);
  if (!payload || !type || !data || !type.startsWith("subscription.")) return null;

  const eventId = asString(deliveryId) ?? asString(payload.event_id);
  const eventAt = asTimestampMs(payload.timestamp);
  if (!eventId || eventAt === null) return null;

  return fromSubscription(type, data, eventId, eventAt);
}
