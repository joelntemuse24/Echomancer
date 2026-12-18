/**
 * Pricing.
 *
 * Three open columns, the way a quiet pricing page is set: the plan name,
 * the price, a short list, and one action. No cards. The recommended tier
 * is the one with a filled button. The heading is set in Cormorant SC,
 * so "listen more" is drawn with the small-cap letters. Copy comes from
 * `PLANS`, so the page cannot advertise a limit the enforcement does not
 * use. The signed-in reader's own plan comes from `resolvePlan`, so
 * "Current plan" cannot disagree with the quota either.
 */

import Link from "next/link";
import type { Metadata } from "next";
import { Cormorant_SC } from "next/font/google";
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

/** Real small caps. Lowercase "listen more" is the small-cap alphabet. */
const smallCaps = Cormorant_SC({
  subsets: ["latin"],
  weight: "400",
});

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
    <main className="mx-auto min-h-screen w-full max-w-5xl px-6 py-16 md:px-10 md:py-24">
      <p className="mb-20">
        <Link href="/" aria-label="Echomancer" className="text-foreground hover:opacity-70">
          <Wordmark size="mark" />
        </Link>
      </p>
      <h1 className={`${smallCaps.className} text-2xl font-normal tracking-[0.14em] text-foreground`}>
        listen more
      </h1>

      <section className="mt-12 grid md:grid-cols-3">
        {ORDER.map((id, index) => {
          const tier = PLANS[id];
          const recommended = id === "premium";
          const ctaClass = recommended
            ? "inline-flex min-h-9 items-center rounded-md bg-foreground px-4 font-sans text-sm text-background transition-opacity hover:opacity-80"
            : "inline-flex min-h-9 items-center font-sans text-sm text-muted-foreground transition-colors hover:text-foreground";
          return (
            <article
              key={id}
              className={`flex flex-col gap-8 py-8 ${
                index > 0 ? "border-t border-border md:border-t-0 md:border-l md:pl-8" : ""
              } ${index < ORDER.length - 1 ? "md:pr-8" : ""}`}
            >
              <div>
                <h2 className="font-sans text-sm text-foreground">{tier.name}</h2>
                <p className="mt-3 font-serif text-5xl font-light tracking-tight text-foreground">
                  {price(tier)}
                </p>
              </div>
              <ul className="space-y-2">
                {features(tier).map((line) => (
                  <li key={line} className="font-sans text-sm leading-relaxed text-muted-foreground">
                    {line}
                  </li>
                ))}
              </ul>
              <div className="mt-auto">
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
            </article>
          );
        })}
      </section>

      {canManage ? (
        <p className="mt-10">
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
