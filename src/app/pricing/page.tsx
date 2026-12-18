/**
 * Pricing.
 *
 * Three plans in one bordered panel: the plan name, the price, a short
 * list, and one action. The recommended tier has the filled button. There
 * is no visible heading; prices are
 * set in the sans with lining figures. Copy comes from
 * `PLANS`, so the page cannot advertise a limit the enforcement does not
 * use. The signed-in reader's own plan comes from `resolvePlan`, so
 * "Current plan" cannot disagree with the quota either.
 */

import Link from "next/link";
import type { Metadata } from "next";
import { cookies } from "next/headers";
import { Headphones } from "lucide-react";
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
  description: "Standard, Go, and Premium.",
};

const ORDER: PlanId[] = ["standard", "go", "premium"];

const STUDIO = "Studio features";

/** What a tier includes, in the listener's words. */
function features(plan: Plan): string[] {
  const lines: string[] = [];
  lines.push(
    plan.monthlyHours == null
      ? "Unlimited narration"
      : `${plan.monthlyHours} hours of narration a month`
  );
  if (plan.studio) lines.push(STUDIO);
  return lines;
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
    <main className="mx-auto flex min-h-screen w-full max-w-5xl flex-col px-6 py-12 md:px-10 md:py-16">
      <Link
        href="/"
        aria-label="Echomancer"
        className="self-start text-foreground transition-opacity hover:opacity-70"
      >
        <Wordmark size="mark" />
      </Link>

      <div className="my-auto py-16">
        <h1 className="sr-only">Pricing</h1>

        <section className="grid overflow-hidden rounded-2xl border border-border bg-background md:grid-cols-3">
          {ORDER.map((id, index) => {
            const tier = PLANS[id];
            const recommended = id === "premium";
            const current = signedIn && tier.id === plan.id;
            const ctaClass = `inline-flex h-10 w-full items-center justify-center rounded-md font-sans text-sm transition-colors ${
              recommended
                ? "bg-foreground text-background hover:opacity-85"
                : "border border-border text-foreground hover:bg-muted"
            }`;
            return (
              <article
                key={id}
                className={`flex flex-col gap-8 p-8 md:p-10 ${
                  index > 0 ? "border-t border-border md:border-t-0 md:border-l" : ""
                } ${recommended ? "bg-muted/40" : ""}`}
              >
                <div>
                  <h2 className="font-sans text-sm text-muted-foreground">{tier.name}</h2>
                  <p className="mt-4 flex items-baseline gap-2 text-foreground">
                    <span className="font-sans text-4xl font-semibold tracking-tight tabular-nums lining-nums">
                      {tier.priceEur == null ? "Free" : `€${tier.priceEur}`}
                    </span>
                    {tier.priceEur == null ? null : (
                      <span className="font-sans text-sm text-muted-foreground">a month</span>
                    )}
                  </p>
                </div>
                <ul className="space-y-2">
                  {features(tier).map((line) => (
                    <li
                      key={line}
                      className="flex items-center gap-2 font-sans text-sm leading-relaxed text-foreground/80"
                    >
                      {line}
                      {line === STUDIO ? (
                        <Headphones aria-hidden="true" className="size-4 text-copper" />
                      ) : null}
                    </li>
                  ))}
                </ul>
                <div className="mt-auto">
                  {current ? (
                    <span className="inline-flex h-10 w-full items-center justify-center font-sans text-sm text-muted-foreground">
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

        {canManage ? (
          <p className="mt-8 text-center">
            <BillingButton
              action="portal"
              label="Manage subscription"
              pendingLabel="Opening…"
              className="font-sans text-sm text-muted-foreground transition-colors hover:text-foreground"
            />
          </p>
        ) : null}
      </div>
    </main>
  );
}