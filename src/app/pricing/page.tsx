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

function hoursLine(plan: Plan): string {
  if (plan.monthlyHours == null) return "Unlimited";
  return `${plan.monthlyHours} hours of narration${plan.id === "standard" ? " per month" : ""}`;
}

export default async function PricingPage() {
  const [{ plan, signedIn, subscriptionState }, goPrice, premiumPrice] = await Promise.all([
    pricingViewer(), displayPriceForPlan("go"), displayPriceForPlan("premium"),
  ]);
  const prices = { go: goPrice, premium: premiumPrice };
  const hasLiveSubscription = subscriptionState === "live";

  return (
    <main className="relative mx-auto flex min-h-screen w-full max-w-5xl flex-col px-6 py-16 md:px-10 md:py-24">
      <SonalitHomeCorner />

      <header className="mt-24 max-w-xl">
        <h1 className="font-serif text-5xl tracking-tight" style={{ fontWeight: 300 }}>
          Plans
        </h1>
      </header>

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
              className={`flex flex-col py-10 ${
                index > 0 ? "border-t border-border md:border-t-0" : ""
              }`}
            >
              <h2 className="font-sans text-sm text-foreground">{tier.name}</h2>
              <p className="mt-4 text-foreground">
                {id === "standard" || price ? (
                  <span className="block font-sans text-5xl font-medium tracking-tight tabular-nums lining-nums">
                    {price?.amount ?? "Free"}
                  </span>
                ) : <span className="block min-h-12 font-sans text-2xl">Price unavailable</span>}
                <span className="mt-1 block h-5 font-sans text-sm text-muted-foreground">
                  {price?.interval ?? ""}
                </span>
              </p>
              <p className="mt-4 font-sans text-sm leading-relaxed text-muted-foreground">
                {hoursLine(tier)}
              </p>
              <div className="mt-auto pt-6">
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
                ) : subscriptionState === "legacy" ? (
                  <BillingButton action="portal" label="Manage subscription" className={ctaClass} />
                ) : signedIn && subscriptionState === "none" && price ? (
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
