import Link from "next/link";
import type { Metadata } from "next";
import { BillingButton } from "@/components/pricing-actions";
import { PublicFooter } from "@/components/public-footer";
import { SonalitHomeCorner } from "@/components/sonalit-logo";
import { PLANS, type Plan } from "@/lib/billing/plans";
import { publicPageMetadata } from "@/lib/seo";
import { displayPriceForPlan } from "./display-price";
import { pricingViewer } from "./viewer";

export const metadata: Metadata = publicPageMetadata({
  title: "Pricing · Sonalit",
  description: "Standard, Go, and Premium.",
  path: "/pricing",
});

const ORDER = ["standard", "go", "premium"] as const;
const ACTION_LINK = "self-start font-sans text-sm text-muted-foreground underline underline-offset-4 transition-colors hover:text-foreground";
const STATUS_LABELS: Record<string, string> = {
  active: "Active",
  trialing: "Trialing",
  past_due: "Past due",
  unpaid: "Unpaid",
  paused: "Paused",
  incomplete: "Incomplete",
  incomplete_expired: "Expired",
  canceled: "Ended",
  trial_ended: "Ended",
  ended: "Ended",
};

function hoursLine(plan: Plan): string {
  if (plan.monthlyHours == null) return "Unlimited";
  return `${plan.monthlyHours} hours of narration${plan.id === "standard" ? " per month" : ""}`;
}

const dateFormat = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" });

function dateLabel(seconds: number | null) {
  if (seconds == null || seconds <= 0) return null;
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? null : dateFormat.format(date);
}

export default async function PricingPage() {
  const [{ plan, signedIn, hasCustomer, subscription, renewsInFuture, cancelsInFuture }, goPrice, premiumPrice] = await Promise.all([
    pricingViewer(), displayPriceForPlan("go"), displayPriceForPlan("premium"),
  ]);
  const prices = { go: goPrice, premium: premiumPrice };
  const hasLiveSubscription = subscription.state === "live";
  const needsPayment = hasLiveSubscription && (subscription.paymentFailed ||
    subscription.status === "past_due" || subscription.status === "unpaid");
  const status = subscription.status
    ? (STATUS_LABELS[subscription.status] ?? "Status unavailable")
    : subscription.state === "none" ? "No subscription" : "Status unavailable";
  const endDate = dateLabel(subscription.cancelAt);
  const renewalDate = dateLabel(subscription.renewsAt);
  const dateLine = endDate
    ? `${hasLiveSubscription && cancelsInFuture ? "Cancels on" : "Ended"} ${endDate}`
    : renewalDate && needsPayment ? `Paid through ${renewalDate}`
      : renewalDate && renewsInFuture && ["active", "trialing"].includes(subscription.status ?? "")
        ? `Renews ${renewalDate}` : null;

  return (
    <main className="relative mx-auto flex min-h-screen w-full max-w-5xl flex-col px-6 py-16 md:px-10 md:py-24">
      <SonalitHomeCorner />

      <header className="mt-24 max-w-xl">
        <h1 className="font-serif text-5xl tracking-tight" style={{ fontWeight: 300 }}>
          Plans
        </h1>
      </header>

      {signedIn ? (
        <section aria-labelledby="billing-summary" className="mt-10 border-y border-border py-6 font-sans text-sm">
          <h2 id="billing-summary" className="text-foreground">Your billing</h2>
          <dl className="mt-3 flex flex-wrap gap-x-8 gap-y-2 text-muted-foreground">
            <div className="flex gap-2"><dt>Plan</dt><dd className="text-foreground">{plan.name}</dd></div>
            <div className="flex gap-2"><dt>Status</dt><dd className="text-foreground">{status}</dd></div>
            {dateLine ? <div><dt className="sr-only">Subscription date</dt><dd>{dateLine}</dd></div> : null}
          </dl>
          {needsPayment && hasCustomer ? (
            <div className="mt-4 rounded-lg bg-secondary p-4">
              <p>Your payment failed. Update your payment method to keep your subscription.</p>
              <div className="mt-2">
                <BillingButton action="portal" flow="payment_method_update" label="Update payment method" className={ACTION_LINK} />
              </div>
            </div>
          ) : null}
          {hasCustomer ? (
            <div className="mt-4 flex flex-wrap items-start gap-x-6 gap-y-2">
              <div><BillingButton action="portal" label="Manage payment methods" className={ACTION_LINK} /></div>
              <div><BillingButton action="portal" label="Invoices" className={ACTION_LINK} /></div>
              {hasLiveSubscription && !subscription.cancelAt ? (
                <div><BillingButton action="portal" flow="subscription_cancel" label="Cancel subscription" className={ACTION_LINK} /></div>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}

      <section className="mt-14 grid md:grid-cols-3 md:gap-x-12">
        {ORDER.map((id, index) => {
          const tier = PLANS[id];
          const price = id === "standard" ? null : prices[id];
          const current = signedIn && id === plan.id;
          const ctaClass = id === "premium"
            ? "inline-flex h-11 w-full items-center justify-center rounded-full bg-foreground px-5 font-sans text-sm text-background transition-opacity hover:opacity-85"
            : "inline-flex h-11 w-full items-center justify-center rounded-full bg-secondary px-5 font-sans text-sm text-foreground transition-colors hover:bg-accent";
          return (
            <article
              key={id}
              className={`flex flex-col gap-8 py-10 ${
                index > 0 ? "border-t border-border md:border-t-0" : ""
              }`}
            >
              <div>
                <h2 className="font-sans text-sm text-foreground">{tier.name}</h2>
                <p className="mt-4 text-foreground">
                  {id === "standard" || price ? (
                    <span className="block font-sans text-5xl font-medium tracking-tight tabular-nums lining-nums">
                      {price?.amount ?? "Free"}
                    </span>
                  ) : <span className="block font-sans text-2xl">Price unavailable</span>}
                  {price ? <span className="mt-1 block font-sans text-sm text-muted-foreground">{price.interval}</span> : null}
                </p>
              </div>
              <p className="font-sans text-sm leading-relaxed text-muted-foreground">
                {hoursLine(tier)}
              </p>
              <div className="mt-auto">
                {current ? (
                  <span className="inline-flex h-11 w-full items-center justify-center font-sans text-sm text-muted-foreground">
                    Current plan
                  </span>
                ) : id === "standard" ? (
                  <Link
                    href={signedIn ? "/dashboard" : "/sign-in?next=/dashboard"}
                    className={ctaClass}
                  >
                    Start listening
                  </Link>
                ) : hasLiveSubscription ? (
                  <BillingButton action="portal" flow="subscription_update" label="Change plan" className={ctaClass} />
                ) : subscription.state === "legacy" ? (
                  <BillingButton action="portal" label="Manage subscription" className={ctaClass} />
                ) : signedIn && subscription.state === "none" && price ? (
                  <BillingButton action="checkout" plan={id} label={`Choose ${tier.name}`} className={ctaClass} />
                ) : !signedIn && price ? (
                  <Link href="/sign-in?next=/pricing" className={ctaClass}>
                    Choose {tier.name}
                  </Link>
                ) : (
                  <span className="inline-flex h-11 w-full items-center justify-center font-sans text-sm text-muted-foreground">
                    {price ? "Billing temporarily unavailable" : "Currently unavailable"}
                  </span>
                )}
              </div>
            </article>
          );
        })}
      </section>
      <PublicFooter />
    </main>
  );
}
