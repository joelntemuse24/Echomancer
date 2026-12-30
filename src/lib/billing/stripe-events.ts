import { planForPriceId, type PaidPlanId } from "@/lib/billing/stripe";

interface EventIdentity {
  eventId: string;
  eventAt: number;
  userId: string | null;
  customerId: string;
  customerGeneration: number | null;
  checkoutAttempt: string | null;
}

export type SubscriptionState = EventIdentity & (
  | { kind: "bind"; sessionId: string }
  | {
      kind: "set" | "clear" | "hold";
      subscriptionId: string;
      source: "subscription" | "invoice";
      planId: PaidPlanId | null;
      renewsAt: number | null;
      status: string | null;
      cancelAt?: number | null;
      cancelAtPeriodEnd?: boolean;
      paymentFailed?: boolean;
      resumed?: boolean;
    }
);

type Json = Record<string, unknown>;

function asObject(value: unknown): Json | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Json;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function asInteger(value: unknown): number | null {
  const number = typeof value === "number" ? value : asString(value) ? Number(value) : NaN;
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

function asId(value: unknown): string | null {
  return asString(value) ?? asString(asObject(value)?.id);
}

function objects(value: unknown): Json[] {
  return Array.isArray(value) ? value.map(asObject).filter((item): item is Json => item !== null) : [];
}

export function isLiveSubscriptionStatus(status: string | null | undefined): boolean {
  return Boolean(status && !["canceled", "incomplete_expired", "ended"].includes(status));
}

function identity(event: Json, object: Json, metadata: Json | null): EventIdentity | null {
  const eventId = asString(event.id);
  const eventAt = asInteger(event.created);
  const customerId = asId(object.customer);
  if (!eventId || eventAt === null || !customerId) return null;
  return {
    eventId,
    eventAt,
    customerId,
    userId: asString(metadata?.user_id),
    customerGeneration: asInteger(metadata?.billing_customer_generation),
    checkoutAttempt: asString(metadata?.billing_checkout_attempt),
  };
}

export function selectSubscriptionPlanItem(value: unknown) {
  const recognized = objects(value).flatMap((item) => {
    const planId = planForPriceId(asId(item.price));
    return planId ? [{ planId, created: asInteger(item.created), renewsAt: asInteger(item.current_period_end) }] : [];
  });
  if (recognized.length === 1) return { item: recognized[0], ambiguous: false };
  if (recognized.length === 0) return { item: undefined, ambiguous: false };

  const newest = recognized.reduce((latest, item) => Math.max(latest, item.created ?? -1), -1);
  const candidates = recognized.filter((item) => item.created === newest);
  const item = recognized.every((item) => item.created !== null) && candidates.length === 1 ? candidates[0] : undefined;
  return { item, ambiguous: !item };
}

function fromSubscription(event: Json, object: Json, type: string): SubscriptionState | null {
  const base = identity(event, object, asObject(object.metadata));
  const subscriptionId = asId(object.id);
  if (!base || !subscriptionId) return null;

  const { item, ambiguous } = selectSubscriptionPlanItem(asObject(object.items)?.data);
  const planId = item?.planId ?? null;
  const renewsAt = item?.renewsAt ?? asInteger(object.current_period_end);
  const deleted = type === "customer.subscription.deleted";
  const paused = type === "customer.subscription.paused";
  const resumed = type === "customer.subscription.resumed";
  if (!planId && !ambiguous && !deleted && !paused) return null;
  const status = deleted ? "canceled" : paused ? "paused" : asString(object.status) ?? (resumed ? "active" : null);
  if (!status) return null;
  const cancelAtPeriodEnd = object.cancel_at_period_end === true;
  const details = {
    ...base,
    subscriptionId,
    source: "subscription" as const,
    planId,
    renewsAt,
    status,
    cancelAt: asInteger(object.cancel_at) ?? (cancelAtPeriodEnd ? renewsAt : null),
    cancelAtPeriodEnd,
  };
  if (["paused", "unpaid", "canceled", "incomplete_expired", "ended"].includes(status)) {
    return { kind: "clear", ...details, paymentFailed: status === "unpaid" };
  }
  if (status === "active" || status === "trialing") {
    // A tied or incomplete snapshot cannot overrule the last confirmed plan.
    if (planId && !object.pause_collection) return { kind: "set", ...details, resumed };
    return { kind: "hold", ...details };
  }
  if (["past_due", "incomplete"].includes(status)) {
    return { kind: "hold", ...details, paymentFailed: status !== "incomplete" };
  }
  return null;
}

function invoiceLinePriceId(line: Json): string | null {
  return asId(asObject(asObject(line.pricing)?.price_details)?.price) ?? asId(line.price);
}

function fromInvoice(event: Json, object: Json, paid: boolean): SubscriptionState | null {
  const parent = asObject(asObject(object.parent)?.subscription_details);
  const legacy = asObject(object.subscription);
  const base = identity(event, object, asObject(parent?.metadata) ?? asObject(legacy?.metadata) ?? asObject(object.metadata));
  const subscriptionId = asId(parent?.subscription) ?? asId(object.subscription);
  if (!base || !subscriptionId) return null;

  const candidates = objects(asObject(object.lines)?.data).flatMap((line) => {
    const planId = planForPriceId(invoiceLinePriceId(line));
    const period = asObject(line.period);
    const lineParent = asObject(asObject(line.parent)?.subscription_item_details);
    const lineSubscription = asId(lineParent?.subscription) ?? asId(line.subscription);
    const credit = typeof line.amount === "number" && line.amount < 0;
    return planId && !credit && (!lineSubscription || lineSubscription === subscriptionId)
      ? [{ planId, renewsAt: asInteger(period?.end), startsAt: asInteger(period?.start) }]
      : [];
  });
  candidates.sort((a, b) => (b.renewsAt ?? -1) - (a.renewsAt ?? -1) || (b.startsAt ?? -1) - (a.startsAt ?? -1));
  const line = candidates[0];
  if ((!line || line.renewsAt === null) && paid) return null;
  return {
    ...base,
    kind: paid ? "set" : "hold",
    source: "invoice",
    subscriptionId,
    planId: line?.planId ?? null,
    renewsAt: paid ? line!.renewsAt : null,
    status: paid ? "active" : null,
    paymentFailed: !paid,
  };
}

export function subscriptionStateFromEvent(event: unknown): SubscriptionState | null {
  const outer = asObject(event);
  const type = asString(outer?.type);
  const object = asObject(asObject(outer?.data)?.object);
  if (!outer || !type || !object) return null;

  switch (type) {
    case "checkout.session.completed": {
      if (object.mode != null && object.mode !== "subscription") return null;
      const base = identity(outer, object, asObject(object.metadata));
      const sessionId = asId(object.id);
      const reference = asString(object.client_reference_id);
      if (!base || !sessionId || (reference && base.userId && reference !== base.userId)) return null;
      return { ...base, kind: "bind", sessionId, userId: reference ?? base.userId };
    }
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
    case "customer.subscription.paused":
    case "customer.subscription.resumed":
      return fromSubscription(outer, object, type);
    case "invoice.paid":
    case "invoice.payment_succeeded":
      return fromInvoice(outer, object, true);
    case "invoice.payment_failed":
    case "invoice.payment_action_required":
      return fromInvoice(outer, object, false);
    default:
      return null;
  }
}
