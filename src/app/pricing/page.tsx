/**
 * Pricing.
 *
 * Three tiers on one page. It is deliberately not a three-column SaaS table:
 * names and numbers sit on the page's own serif type, the recommended tier is
 * stated once in a sentence rather than shouted with a badge, and the only
 * colour is the copper accent already in the token set.
 *
 * The copy comes from `PLANS`, so this page cannot advertise a limit the
 * enforcement does not use. The signed-in reader's own plan comes from
 * `resolvePlan`, so "Current plan" cannot disagree with the quota either.
 */

import Link from "next/link";
import type { Metadata } from "next";
import { cookies } from "next/headers";
import { BillingButton } from "@/components/pricing-actions";
import { PLANS, resolvePlan, type Plan, type PlanId } from "@/lib/billing/plans";
import { getPlan } from "@/lib/billing/store";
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

/** The plan this browser is actually entitled to, Standard when signed out. */
async function planForViewer(): Promise<{ plan: Plan; signedIn: boolean }> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  const session = await verifySessionToken(token).catch(() => null);
  if (!session || !isDurableUserId(session.userId)) {
    return { plan: resolvePlan(null), signedIn: false };
  }
  const plan = await getPlan(session.userId).catch(() => resolvePlan(null));
  return { plan, signedIn: true };
}

export default async function PricingPage() {
  const { plan, signedIn } = await planForViewer();
  const paying = signedIn && plan.priceEur != null;

  return (
    <main className="mx-auto min-h-screen w-full max-w-4xl px-6 py-20 font-serif md:px-10 md:py-28">
      <header className="max-w-xl">
        <p className="font-sans text-xs tracking-[0.18em] text-muted-foreground uppercase">
          Pricing
        </p>
        <h1
          className="mt-6 text-[2.75rem] leading-[1.1] tracking-tight text-foreground md:text-[3.5rem]"
          style={{ fontWeight: 300 }}
        >
          Listen to more books.
        </h1>
        <p className="mt-6 max-w-md text-base leading-relaxed text-muted-foreground">
          Every plan makes the same audiobook. The difference is how much of it
          you make, and whether one book can have more than one narrator.
        </p>
      </header>

      <section className="mt-16 divide-y divide-border/40">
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
                <div className="flex items-baseline gap-3">
                  <h2
                    className="text-2xl tracking-tight text-foreground"
                    style={{ fontWeight: 400 }}
                  >
                    {tier.name}
                  </h2>
                  {recommended ? (
                    <span className="font-sans text-[0.7rem] tracking-wide text-copper">
                      Best for a studio
                    </span>
                  ) : null}
                </div>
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
                <div className="flex items-baseline gap-1">
                  <span className="text-3xl tracking-tight text-foreground">
                    {price(tier)}
                  </span>
                  {tier.priceEur != null ? (
                    <span className="font-sans text-xs text-muted-foreground">
                      a month
                    </span>
                  ) : null}
                </div>
                {signedIn && tier.id === plan.id ? (
                  <span className="font-sans text-sm text-muted-foreground">
                    Current plan
                  </span>
                ) : tier.priceEur == null ? (
                  <Link href={signedIn ? "/dashboard" : "/sign-in?next=/dashboard"} className={ctaClass}>
                    Start listening
                  </Link>
                ) : signedIn && paying ? (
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

      {paying ? (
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
