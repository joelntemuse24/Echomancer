/**
 * What a Stripe event means for one account.
 *
 * This is a pure mapping from an event body to the row fields it implies, so
 * the ordering rules (which event wins, what a cancellation clears) are
 * testable without a network, a signature, or a database.
 *
 * The event bodies are read as `unknown` rather than SDK types: a webhook
 * payload is untrusted input, and a malformed one has to become "nothing to
 * do" instead of a thrown error Stripe will retry forever.
 */

import { planForPriceId, type PaidPlanId } from "@/lib/billing/stripe";

export type SubscriptionState =
  | {
      /** A paid status on a price we sell: the plan and its renewal. */
      kind: "set";
      userId: string | null;
      customerId: string | null;
      planId: PaidPlanId;
      renewsAt: number | null;
      eventAt: number;
    }
  | {
      /** Lapsed, unpaid, or deleted: the row keeps the customer, drops the plan. */
      kind: "clear";
      userId: string | null;
      customerId: string | null;
      renewsAt: number | null;
      eventAt: number;
    }
  | {
      /** Checkout finished: bind the customer so the portal can find it. */
      kind: "bind";
      userId: string | null;
      customerId: string | null;
      eventAt: number;
    };

type Json = Record<string, unknown>;

function asObject(value: unknown): Json | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Json;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function asNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  // A webhook body is untrusted; a numeric string is the same instant.
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** Stripe writes an id as a bare string, or as the expanded object. */
function asId(value: unknown): string | null {
  if (typeof value === "string") return asString(value);
  return asString(asObject(value)?.id);
}

function eventTime(event: Json): number {
  return asNumber(event.created) ?? Math.floor(Date.now() / 1000);
}

/**
 * A subscription that still entitles someone, or is still being charged for.
 * Only the statuses that mean "nothing is owed and nothing is live" let a new
 * checkout open: anything else would bill the same person twice.
 */
export function isLiveSubscriptionStatus(status: string | null | undefined): boolean {
  if (!status) return false;
  return status !== "canceled" && status !== "incomplete_expired" && status !== "ended";
}

/**
 * The subscription's price, period end, and status.
 *
 * These subscriptions carry one item, but an event can briefly hold two
 * (an old price and its replacement during a switch). The item this app
 * sells is the one that decides the plan; falling back to the first item
 * would read the replaced price. The period end still comes from that same
 * item, or the subscription, for the older API versions that put it there.
 */
function subscriptionFacts(object: Json): {
  priceId: string | null;
  renewsAt: number | null;
  paid: boolean;
} {
  const items = asObject(object.items);
  const data = items?.data;
  const list = (Array.isArray(data) ? data : []).map((raw) => asObject(raw));
  const sold = list.find((item) => item && planForPriceId(asString(asObject(item.price)?.id)));
  const item = sold ?? list[0] ?? null;
  const price = asObject(item?.price) ?? null;
  const status = asString(object.status);
  return {
    priceId: asString(price?.id),
    // A webhook body is shaped by the endpoint's API version, not by this
    // package's. `current_period_end` moved onto the item in 2025-03-31; an
    // endpoint still on an older version sends it on the subscription. Read
    // both, or a renewal date goes missing and the plan reads as lapsed.
    renewsAt:
      asNumber(item?.current_period_end) ?? asNumber(object.current_period_end),
    paid: status === "active" || status === "trialing",
  };
}

function fromSubscription(
  event: Json,
  object: Json,
  lapsed: boolean
): SubscriptionState | null {
  const { priceId, renewsAt, paid } = subscriptionFacts(object);
  const planId = planForPriceId(priceId);
  if (!planId) return null;

  const base = {
    userId: asString(asObject(object.metadata)?.user_id),
    customerId: asId(object.customer),
    renewsAt,
    eventAt: eventTime(event),
  };
  if (!base.userId && !base.customerId) return null;
  if (lapsed || !paid) return { kind: "clear", ...base };
  return { kind: "set", ...base, planId };
}

/** The price id on one invoice line, in either API-version shape. */
function invoiceLinePriceId(line: Json): string | null {
  // Current: pricing.price_details.price, a bare id or an expanded price.
  const detail = asObject(asObject(line.pricing)?.price_details);
  const current = asString(detail?.price) ?? asId(detail?.price);
  if (current) return current;
  // Older endpoints put the price object (or id) directly on the line.
  return asId(line.price);
}

/**
 * A paid invoice renews the subscription. The price and period live on its
 * lines; the subscription id and its metadata snapshot live under `parent`
 * in current versions, and on `invoice.subscription` in older ones. Read
 * both shapes, or an endpoint pinned to an older API version would have its
 * renewals silently ignored.
 *
 * When an invoice carries more than one sold price (a mid-cycle plan
 * switch with prorated lines), the plan is the one whose line ends latest:
 * that is the subscription being paid into, not the one being left.
 */
function fromPaidInvoice(event: Json, object: Json): SubscriptionState | null {
  const lines = asObject(object.lines)?.data;
  if (!Array.isArray(lines)) return null;

  let planId: PaidPlanId | null = null;
  let renewsAt: number | null = null;
  for (const raw of lines) {
    const line = asObject(raw);
    if (!line) continue;
    const plan = planForPriceId(invoiceLinePriceId(line));
    const end = asNumber(asObject(line.period)?.end);
    if (plan && (!planId || (end != null && (renewsAt == null || end > renewsAt)))) {
      planId = plan;
    }
    if (end != null && (renewsAt == null || end > renewsAt)) renewsAt = end;
  }
  if (!planId) return null;

  const parent = asObject(asObject(object.parent)?.subscription_details);
  const legacySubscription = asObject(object.subscription);
  const userId =
    asString(asObject(parent?.metadata)?.user_id) ??
    asString(asObject(legacySubscription?.metadata)?.user_id) ??
    asString(asObject(object.metadata)?.user_id);
  const customerId = asId(object.customer);
  if (!userId && !customerId) return null;

  return {
    kind: "set",
    userId,
    customerId,
    planId,
    renewsAt,
    eventAt: eventTime(event),
  };
}

function fromCheckout(event: Json, object: Json): SubscriptionState | null {
  const userId =
    asString(object.client_reference_id) ??
    asString(asObject(object.metadata)?.user_id);
  const customerId = asId(object.customer);
  if (!userId && !customerId) return null;
  return { kind: "bind", userId, customerId, eventAt: eventTime(event) };
}

/**
 * The row change an event implies, or `null` when it is not an event or a
 * price this app owns. Subscriptions that are not on our price are ignored:
 * guessing a plan from an unrelated product would grant features nobody paid
 * for.
 */
export function subscriptionStateFromEvent(event: unknown): SubscriptionState | null {
  const outer = asObject(event);
  const type = asString(outer?.type);
  const object = asObject(asObject(outer?.data)?.object);
  if (!outer || !type || !object) return null;

  switch (type) {
    case "checkout.session.completed":
      return fromCheckout(outer, object);
    case "customer.subscription.created":
    case "customer.subscription.updated":
      return fromSubscription(outer, object, false);
    case "customer.subscription.deleted":
      return fromSubscription(outer, object, true);
    case "invoice.paid":
    case "invoice.payment_succeeded":
      return fromPaidInvoice(outer, object);
    default:
      return null;
  }
}
