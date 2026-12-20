/**
 * Pricing.
 *
 * The same quiet page as sign-in: wordmark, a serif title, then the
 * plans as open columns. Prices stay in the sans with lining figures.
 * Copy comes from `PLANS`, so the page cannot advertise a limit the
 * enforcement does not use. The signed-in reader's own plan comes from
 * `resolvePlan`, so "Current plan" cannot disagree with the quota either.
 */

import Link from "next/link";
import type { Metadata } from "next";
import { cookies } from "next/headers";
import { BillingButton } from "@/components/pricing-actions";
import { Wordmark } from "@/components/wordmark";
import { PLANS, resolvePlan, type Plan, type PlanId } from "@/lib/billing/plans";
import { getBillingAccount, getPlan } from "@/lib/billing/store";
import {
  SESSION_COOKIE,
  isDurableUserId,
  verifySessionToken,
} from "@/lib/auth/session";

export const metadata: Metadata = {
  title: "Pricing · Echomancer",
  description: "Standard, Go, and Premium. Hours of narration, renewed each month.",
};

const ORDER: PlanId[] = ["standard", "go", "premium"];

/** What a tier includes, in the listener's words. */
function features(plan: Plan): string[] {
  return [
    plan.monthlyHours == null
      ? "Unlimited narration"
      : `${plan.monthlyHours} hours of narration a month`,
    "Download the finished book",
    plan.studio
      ? "A different voice for each chapter"
      : "One narrator for the whole book",
  ];
}

/**
 * The plan this browser is actually entitled to, Standard when signed out,
 * plus whether the account has a Stripe customer at all.
 *
 * The two answer different questions. `plan` is entitlement, so it is
 * `resolvePlan`'s call. The customer is whether there is a subscription to
 * manage, and that must not come from the resolved plan: an account whose
 * period lapsed (or whose subscription is past due) resolves to Standard
 * but still has a live Stripe subscription. Keying the portal CTA off the
 * resolved plan would hide it and send that person back to checkout, which
 * then refuses with "manage it" and nowhere to manage it.
 */
async function planForViewer(): Promise<{
  plan: Plan;
  signedIn: boolean;
  hasCustomer: boolean;
}> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  const session = await verifySessionToken(token).catch(() => null);
  if (!session || !isDurableUserId(session.userId)) {
    return { plan: resolvePlan(null), signedIn: false, hasCustomer: false };
  }
  const [plan, account] = await Promise.all([
    getPlan(session.userId).catch(() => resolvePlan(null)),
    getBillingAccount(session.userId).catch(() => null),
  ]);
  return { plan, signedIn: true, hasCustomer: Boolean(account?.customerId) };
}

export default async function PricingPage() {
  const { plan, signedIn, hasCustomer } = await planForViewer();
  const canManage = signedIn && hasCustomer;

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-5xl flex-col px-6 py-16 md:px-10 md:py-24">
      <Link
        href="/"
        aria-label="Echomancer"
        className="self-start text-foreground transition-opacity hover:opacity-70"
      >
        <Wordmark size="mark" />
      </Link>

      <header className="mt-16 max-w-xl">
        <h1 className="font-serif text-5xl tracking-tight" style={{ fontWeight: 300 }}>
          Plans
        </h1>
        <p className="mt-4 font-sans text-sm text-muted-foreground">
          Hours of narration, renewed each month.
        </p>
      </header>

      <section className="mt-14 grid md:grid-cols-3 md:gap-x-12">
        {ORDER.map((id, index) => {
          const tier = PLANS[id];
          const recommended = id === "premium";
          const current = signedIn && tier.id === plan.id;
          const ctaClass = recommended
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
                  <span className="block font-sans text-5xl font-medium tracking-tight tabular-nums lining-nums">
                    {tier.priceEur == null ? "Free" : `€${tier.priceEur}`}
                  </span>
                  <span className="mt-2 block font-sans text-sm text-muted-foreground">
                    {tier.priceEur == null ? "No subscription" : "a month"}
                  </span>
                </p>
              </div>
              <ul className="space-y-3">
                {features(tier).map((line) => (
                  <li key={line} className="font-sans text-sm leading-relaxed text-muted-foreground">
                    {line}
                  </li>
                ))}
              </ul>
              <div className="mt-auto">
                {current ? (
                  <span className="inline-flex h-11 w-full items-center justify-center font-sans text-sm text-muted-foreground">
                    Current plan
                  </span>
                ) : tier.priceEur == null ? (
                  <Link
                    href={signedIn ? "/dashboard" : "/sign-in?next=/dashboard"}
                    className={ctaClass}
                  >
                    Start listening
                  </Link>
                ) : canManage ? (
                  // Changing a plan is the portal's job. A second checkout
                  // would create a second subscription and bill twice.
                  <BillingButton
                    action="portal"
                    label="Change plan"
                    pendingLabel="Opening…"
                    className={ctaClass}
                  />
                ) : signedIn ? (
                  <BillingButton
                    action="checkout"
                    plan={tier.id === "go" ? "go" : "premium"}
                    label={`Choose ${tier.name}`}
                    pendingLabel="Opening…"
                    className={ctaClass}
                  />
                ) : (
                  <Link href="/sign-in?next=/pricing" className={ctaClass}>
                    Choose {tier.name}
                  </Link>
                )}
              </div>
            </article>
          );
        })}
      </section>

      <p className="mt-6 font-sans text-sm text-muted-foreground">
        Paid plans renew monthly. Change or cancel from billing.
      </p>

      {canManage ? (
        <p className="mt-4">
          <BillingButton
            action="portal"
            label="Manage subscription"
            pendingLabel="Opening…"
            className="font-sans text-sm text-muted-foreground transition-colors hover:text-foreground"
          />
        </p>
      ) : null}
    </main>
  );
}