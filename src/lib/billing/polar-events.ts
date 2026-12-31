import { planForProductId, type PaidPlanId } from "@/lib/billing/polar";

/**
 * One snapshot of a user's plan state, already mapped from a Polar delivery.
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
  /**
   * The subscription's own `modified_at` in unix milliseconds, when the
   * payload carries it. Polar sends a `subscription.updated` beside each
   * lifecycle event and events generated together can share one payload
   * timestamp, so the store orders by this clock when present.
   */
  modifiedAt?: number | null;
  /** The app user id (`customer.external_id` at checkout), when carried. */
  userId: string | null;
  /** The Polar customer id. */
  customerId: string;
  subscriptionId: string;
  kind: "set" | "clear" | "hold";
  planId: PaidPlanId | null;
  /** `current_period_end` in unix seconds, when carried. */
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
  return asString(value) ?? asString(asObject(value)?.id);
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

const TERMINAL_STATUSES = new Set(["canceled", "incomplete_expired", "unpaid", "trial_ended", "ended"]);

function fromSubscription(
  type: string,
  data: Json,
  eventId: string,
  eventAt: number
): SubscriptionState | null {
  const subscriptionId = asId(data.id);
  const customer = asObject(data.customer);
  const customerId = asId(data.customer_id) ?? asId(customer);
  if (!subscriptionId || !customerId) return null;

  const metadata = asObject(data.metadata);
  const customerMetadata = asObject(customer?.metadata);
  const userId =
    asString(customer?.external_id) ??
    asString(metadata?.user_id) ??
    asString(customerMetadata?.user_id);

  const planId = planForProductId(asId(data.product_id) ?? asId(data.product));
  const renewsAt = asTimestampSeconds(data.current_period_end);
  const endsAt = asTimestampSeconds(data.ends_at);
  const endedAt = asTimestampSeconds(data.ended_at);
  const cancelAtPeriodEnd = data.cancel_at_period_end === true;
  // A cancellation at period end keeps access until the period ends, so the
  // end of access is `ends_at`, falling back to the period end.
  const scheduledCancelAt = cancelAtPeriodEnd ? endsAt ?? renewsAt : null;

  const base = {
    eventId,
    eventAt,
    modifiedAt: asTimestampMs(data.modified_at),
    userId,
    customerId,
    subscriptionId,
    planId,
    renewsAt,
  };

  if (type === "subscription.revoked") {
    return {
      ...base,
      kind: "clear",
      status: asString(data.status) ?? "canceled",
      cancelAt: endsAt ?? endedAt ?? renewsAt,
      paymentFailed: false,
    };
  }
  if (type === "subscription.paused" || data.status === "paused") {
    return { ...base, kind: "clear", status: "paused", cancelAt: null, paymentFailed: false };
  }

  const status = asString(data.status);

  if (status && TERMINAL_STATUSES.has(status)) {
    return {
      ...base,
      kind: "clear",
      status,
      cancelAt: endsAt ?? endedAt ?? renewsAt,
      paymentFailed: status === "unpaid",
    };
  }

  // Past due keeps the paid-through access until the period ends and marks
  // the failed payment; the stored plan does not change.
  if (type === "subscription.past_due" || status === "past_due") {
    if (!planId) return null;
    return {
      ...base,
      kind: "hold",
      status: "past_due",
      cancelAt: scheduledCancelAt,
      paymentFailed: true,
    };
  }

  if (status === "incomplete") {
    if (!planId) return null;
    return { ...base, kind: "hold", status, cancelAt: scheduledCancelAt, paymentFailed: false };
  }

  // active / trialing, and the lifecycle events that land on an active
  // subscription (created, updated, canceled at period end, uncanceled,
  // resumed, cycled, migrated): grant the configured product's plan. An
  // uncanceled event carries `cancel_at_period_end: false`, so its
  // scheduled cancellation clears here.
  if (status === "active" || status === "trialing" || !status) {
    if (!planId) return null;
    const resolvedStatus =
      status ?? (type === "subscription.past_due" ? "past_due" : "active");
    if (resolvedStatus === "past_due") {
      return { ...base, kind: "hold", status: "past_due", cancelAt: scheduledCancelAt, paymentFailed: true };
    }
    return {
      ...base,
      kind: "set",
      status: resolvedStatus,
      cancelAt: scheduledCancelAt,
      paymentFailed: false,
    };
  }

  return null;
}

/**
 * Maps a verified Polar payload onto a plan-state snapshot. `deliveryId` is
 * the webhook-id header, the only delivery id Polar sends. Non-subscription
 * events (order.*, checkout.*, customer.*, …) map to `null` and are
 * acknowledged and ignored by the route.
 */
export function subscriptionStateFromPolarEvent(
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
