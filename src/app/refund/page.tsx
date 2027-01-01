import type { Metadata } from "next";
import Link from "next/link";
import { PublicFooter } from "@/components/public-footer";
import { SonalitHomeCorner } from "@/components/sonalit-logo";
import { publicPageMetadata } from "@/lib/seo";
import { publicProseBodyClass } from "@/lib/public-prose";

export const metadata: Metadata = publicPageMetadata({
  title: "Refund and cancellation policy · Sonalit",
  description:
    "How to cancel a Sonalit subscription and how to request a refund within 7 days of purchase.",
  path: "/refund",
});

const SUPPORT_EMAIL = "support@sonalit.io";

const sectionClass = "mt-12";
const headingClass = "font-serif text-3xl tracking-tight";
const bodyClass = publicProseBodyClass;
const linkClass =
  "tap-44 text-foreground underline underline-offset-4 transition-colors hover:text-copper";

export default function RefundPage() {
  return (
    <main className="relative flex min-h-screen flex-col font-sans text-foreground">
      <SonalitHomeCorner />
      <article className="mx-auto w-full max-w-2xl flex-1 px-6 pb-20 pt-28 md:px-8">
        <h1
          className="font-serif text-5xl tracking-tight"
          style={{ fontWeight: 300 }}
        >
          Refund and cancellation policy
        </h1>
        <p className="mt-4 text-sm leading-relaxed text-prose">
          Last updated: 1 January 2027
        </p>

        <section aria-labelledby="plans" className={sectionClass}>
          <h2 id="plans" className={headingClass} style={{ fontWeight: 300 }}>
            Plans and billing
          </h2>
          <div className={bodyClass}>
            <p>
              Sonalit offers Go at EUR 8 per month, which includes 120 hours of
              narration each month, and Premium at EUR 16 per month. Paid
              subscriptions are billed monthly. Current plans and prices are on
              the{" "}
              <Link href="/pricing" className={linkClass}>
                pricing page
              </Link>
              .
            </p>
            <p>
              Payments are processed by Dodo Payments as merchant of record.
              Refunds are handled through Dodo Payments.
            </p>
          </div>
        </section>

        <section aria-labelledby="cancellation" className={sectionClass}>
          <h2 id="cancellation" className={headingClass} style={{ fontWeight: 300 }}>
            Cancelling a subscription
          </h2>
          <div className={bodyClass}>
            <p>
              You can cancel your subscription at any time. Cancelling stops
              the subscription from renewing, and your paid plan stays active
              until the end of the period you have already paid for.
            </p>
            <p>
              To cancel, use the subscription controls in your account or email{" "}
              <a className={linkClass} href={`mailto:${SUPPORT_EMAIL}`}>
                {SUPPORT_EMAIL}
              </a>
              .
            </p>
          </div>
        </section>

        <section aria-labelledby="refunds" className={sectionClass}>
          <h2 id="refunds" className={headingClass} style={{ fontWeight: 300 }}>
            Refund requests
          </h2>
          <div className={bodyClass}>
            <p>
              You can request a refund within 7 days of purchase. To make a
              request, email{" "}
              <a className={linkClass} href={`mailto:${SUPPORT_EMAIL}`}>
                {SUPPORT_EMAIL}
              </a>{" "}
              from the address linked to your account, and include the date of
              purchase and the email address you used.
            </p>
            <p>
              Each request is reviewed under this policy. Approved refunds are
              sent back to the original payment method through Dodo Payments.
            </p>
          </div>
        </section>

        <section aria-labelledby="contact" className={sectionClass}>
          <h2 id="contact" className={headingClass} style={{ fontWeight: 300 }}>
            Contact us
          </h2>
          <div className={bodyClass}>
            <p>
              If you have a question about billing, cancellations, or refunds,
              contact us at{" "}
              <a className={linkClass} href={`mailto:${SUPPORT_EMAIL}`}>
                {SUPPORT_EMAIL}
              </a>{" "}
              or through our{" "}
              <Link href="/contact" className={linkClass}>
                contact page
              </Link>
              .
            </p>
          </div>
        </section>
      </article>
      <PublicFooter />
    </main>
  );
}
