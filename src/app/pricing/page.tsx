/**
 * Pricing.
 *
 * Three tiers on one page. It is deliberately not a three-column SaaS table:
 * names and numbers sit on the page's own serif type, the recommended tier is
 * stated once in a sentence rather than shouted with a badge, and the only
 * colour is the copper accent already in the token set.
 *
 * The copy comes from `PLANS`, so this page cannot advertise a limit the
 * enforcement does not use.
 */

import Link from "next/link";
import type { Metadata } from "next";
import { PLANS, type Plan, type PlanId } from "@/lib/billing/plans";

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
  lines.push(
    plan.monthlyCoins > 0
      ? `${plan.clonesMax} cloned voices, plus ${plan.monthlyCoins} coins a month`
      : `${plan.clonesMax} cloned voices`
  );
  if (plan.studio) lines.push("Studio, for a different voice per chapter");
  return lines;
}

function price(plan: Plan): string {
  if (plan.priceEur == null) return "Free";
  return `€${plan.priceEur}`;
}

export default function PricingPage() {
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
          const plan = PLANS[id];
          const recommended = id === "premium";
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
                    {plan.name}
                  </h2>
                  {recommended ? (
                    <span className="font-sans text-[0.7rem] tracking-wide text-copper">
                      Best for a studio
                    </span>
                  ) : null}
                </div>
                <ul className="mt-4 space-y-2">
                  {features(plan).map((line) => (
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
                    {price(plan)}
                  </span>
                  {plan.priceEur != null ? (
                    <span className="font-sans text-xs text-muted-foreground">
                      a month
                    </span>
                  ) : null}
                </div>
                <Link
                  href={plan.priceEur == null ? "/dashboard" : "/sign-in"}
                  className={`font-sans text-sm transition-colors ${
                    recommended
                      ? "text-foreground underline decoration-copper/60 underline-offset-4 hover:decoration-copper"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {plan.priceEur == null ? "Start listening" : `Choose ${plan.name}`}
                </Link>
              </div>
            </div>
          );
        })}
      </section>

      <p className="mt-12 max-w-md font-sans text-xs leading-relaxed text-muted-foreground">
        One coin buys one cloned voice. Coins are granted each month and do not
        expire while a plan is active.
      </p>
    </main>
  );
}
