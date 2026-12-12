/**
 * Pricing.
 *
 * Three tiers on one page. It is deliberately not a three-column SaaS table:
 * names and numbers sit on the page's own serif type, tiers are separated by
 * whitespace alone, and the only colour is the copper accent already in the
 * token set.
 *
 * The copy comes from `PLANS`, so this page cannot advertise a limit the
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
  description: "Standard, Go, and Premium.",
};

const ORDER: PlanId[] = ["standard", "go", "premium"];

/** What a tier includes, in the listener's words. */
function features(plan: Plan): string[] {
  const lines: string[] = [];
  lines.push(
    plan.monthlyHours == null
      ? "Unlimited preset narration"
      : `${plan.monthlyHours} hours of narration a month`
  );
  if (plan.studio) lines.push("Studio, for a different voice per chapter");
  return lines;
}

function price(plan: Plan): string {
  if (plan.priceEur == null) return "Free";
  return `€${plan.priceEur}`;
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
    <main className="mx-auto min-h-screen w-full max-w-4xl px-6 py-20 font-serif md:px-10 md:py-28">
      <p className="mb-16">
        <Link href="/" aria-label="Echomancer" className="text-foreground hover:opacity-70">
          <Wordmark size="mark" />
        </Link>
      </p>
      <header className="max-w-xl">
        <h1
          className="text-[2.75rem] leading-[1.1] tracking-tight text-foreground md:text-[3.5rem]"
          style={{ fontWeight: 300 }}
        >
          Listen to more books.
        </h1>
      </header>

      <section className="mt-16">
        {ORDER.map((id) => {
          const tier = PLANS[id];
          const recommended = id === "premium";
          const ctaClass = `font-sans text-sm transition-colors ${
            recommended
              ? "text-foreground underline decoration-copper/60 underline-offset-4 hover:decoration-copper"
              : "text-muted-foreground hover:text-foreground"
          }`;
          return (
            <div
              key={id}
              className="grid gap-6 py-10 md:grid-cols-[1fr_auto] md:items-start md:gap-12"
            >
              <div>
                <h2
                  className="text-2xl tracking-tight text-foreground"
                  style={{ fontWeight: 400 }}
                >
                  {tier.name}
                </h2>
                <ul className="mt-4 space-y-2">
                  {features(tier).map((line) => (
                    <li
                      key={line}
                      className="font-sans text-sm leading-relaxed text-muted-foreground"
                    >
                      {line}
                    </li>
                  ))}
                </ul>
              </div>

              <div className="flex flex-col gap-4 md:items-end md:text-right">
                <span className="text-3xl tracking-tight text-foreground">
                  {price(tier)}
                </span>
                {signedIn && tier.id === plan.id ? (
                  <span className="font-sans text-sm text-muted-foreground">
                    Current plan
                  </span>
                ) : tier.priceEur == null ? (
                  <Link href={signedIn ? "/dashboard" : "/sign-in?next=/dashboard"} className={ctaClass}>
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
            </div>
          );
        })}
      </section>

      {canManage ? (
        <p className="mt-10 md:text-right">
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
