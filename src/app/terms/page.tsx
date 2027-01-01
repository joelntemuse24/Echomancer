import type { Metadata } from "next";
import Link from "next/link";
import { PublicFooter } from "@/components/public-footer";
import { SonalitHomeCorner } from "@/components/sonalit-logo";
import { publicPageMetadata } from "@/lib/seo";
import { publicProseBodyClass } from "@/lib/public-prose";

export const metadata: Metadata = publicPageMetadata({
  title: "Terms of service · Sonalit",
  description:
    "The terms that apply when you use Sonalit to turn documents into audiobooks, including plans, payments, cancellations, and your rights.",
  path: "/terms",
});

const SUPPORT_EMAIL = "support@sonalit.io";

const sectionClass = "mt-12";
const headingClass = "font-serif text-3xl tracking-tight";
const bodyClass = publicProseBodyClass;
const linkClass =
  "tap-44 text-foreground underline underline-offset-4 transition-colors hover:text-copper";

export default function TermsPage() {
  return (
    <main className="relative flex min-h-screen flex-col font-sans text-foreground">
      <SonalitHomeCorner />
      <article className="mx-auto w-full max-w-2xl flex-1 px-6 pb-20 pt-28 md:px-8">
        <h1
          className="font-serif text-5xl tracking-tight"
          style={{ fontWeight: 300 }}
        >
          Terms of service
        </h1>
        <p className="mt-4 text-sm leading-relaxed text-prose">
          Last updated: 1 January 2027
        </p>

        <section aria-labelledby="agreement" className={sectionClass}>
          <h2 id="agreement" className={headingClass} style={{ fontWeight: 300 }}>
            Agreement
          </h2>
          <div className={bodyClass}>
            <p>
              These terms apply when you use Sonalit at sonalit.io. Sonalit
              turns documents and text into audiobooks. By using the service or
              subscribing to a paid plan, you agree to these terms. If you do
              not agree, do not use the service.
            </p>
            <p>
              You must be old enough to form a binding contract where you live.
              If you use Sonalit for an organisation, you confirm that you may
              agree to these terms on its behalf.
            </p>
          </div>
        </section>

        <section aria-labelledby="accounts" className={sectionClass}>
          <h2 id="accounts" className={headingClass} style={{ fontWeight: 300 }}>
            Accounts
          </h2>
          <div className={bodyClass}>
            <p>
              You can upload a document before signing in, but making an
              audiobook requires an account. Keep your sign-in details secure
              and tell us promptly if you think someone else has accessed your
              account. You are responsible for activity under your account.
            </p>
          </div>
        </section>

        <section aria-labelledby="your-content" className={sectionClass}>
          <h2 id="your-content" className={headingClass} style={{ fontWeight: 300 }}>
            Your content
          </h2>
          <div className={bodyClass}>
            <p>
              You keep ownership of the documents, text, recordings, and other
              content you upload. You give us permission to store, read,
              process, and generate audio from that content only as needed to
              provide the service to you.
            </p>
            <p>
              Upload only documents and recordings that you are entitled to
              use and convert. Do not upload content that is unlawful or that
              infringes someone else&rsquo;s rights. You are responsible for
              the content you upload and for how you use the audiobooks we
              generate.
            </p>
          </div>
        </section>

        <section aria-labelledby="acceptable-use" className={sectionClass}>
          <h2 id="acceptable-use" className={headingClass} style={{ fontWeight: 300 }}>
            Acceptable use
          </h2>
          <div className={bodyClass}>
            <p>You agree not to:</p>
            <ul className="list-disc space-y-2 pl-5">
              <li>use Sonalit for unlawful purposes or to infringe the rights of others;</li>
              <li>attempt to access another person&rsquo;s account, files, or audiobooks;</li>
              <li>interfere with, overload, or disrupt the service or its security;</li>
              <li>bypass usage limits, payment, or access controls; or</li>
              <li>resell the service without our written permission.</li>
            </ul>
            <p>
              We may suspend or close an account that breaks these rules or
              puts the service or other people at risk.
            </p>
          </div>
        </section>

        <section aria-labelledby="plans-payment" className={sectionClass}>
          <h2 id="plans-payment" className={headingClass} style={{ fontWeight: 300 }}>
            Plans and payment
          </h2>
          <div className={bodyClass}>
            <p>
              Current plans and prices are shown on the{" "}
              <Link href="/pricing" className={linkClass}>
                pricing page
              </Link>
              . The paid plans are Go at EUR 8 per month, which includes 120
              hours of narration each month, and Premium at EUR 16 per month.
            </p>
            <p>
              Paid subscriptions are billed monthly. Payments are processed by
              Dodo Payments as merchant of record. By subscribing, you also
              agree to Dodo Payments&rsquo; terms that apply to the payment
              transaction.
            </p>
            <p>
              If a payment fails, we may suspend paid features until it is
              settled. We may change plans or prices, and we will tell you
              before a change affects your subscription.
            </p>
          </div>
        </section>

        <section aria-labelledby="renewal-cancellation" className={sectionClass}>
          <h2 id="renewal-cancellation" className={headingClass} style={{ fontWeight: 300 }}>
            Renewal and cancellation
          </h2>
          <div className={bodyClass}>
            <p>
              Paid subscriptions renew each billing period until cancelled. You
              can cancel at any time. Cancelling stops the subscription from
              renewing, and your paid plan stays active until the end of the
              period you have already paid for.
            </p>
            <p>
              Refund requests are handled under our{" "}
              <Link href="/refund" className={linkClass}>
                Refund and Cancellation Policy
              </Link>
              .
            </p>
          </div>
        </section>

        <section aria-labelledby="service-changes" className={sectionClass}>
          <h2 id="service-changes" className={headingClass} style={{ fontWeight: 300 }}>
            Availability and changes
          </h2>
          <div className={bodyClass}>
            <p>
              We work to keep Sonalit available and accurate, but the service
              is provided &ldquo;as is&rdquo; and we do not guarantee that it
              will always be uninterrupted or error-free. Generated audio may
              contain mistakes, so check important content before relying on
              it.
            </p>
            <p>
              We may add, change, or remove features, or suspend the service,
              for maintenance, security, or legal reasons. If we discontinue a
              paid service, we will handle any unused paid period fairly.
            </p>
          </div>
        </section>

        <section aria-labelledby="liability" className={sectionClass}>
          <h2 id="liability" className={headingClass} style={{ fontWeight: 300 }}>
            Liability
          </h2>
          <div className={bodyClass}>
            <p>
              To the extent the law allows, Sonalit is not liable for indirect
              or consequential losses, or for loss of data, profits, or
              business, arising from your use of the service. Nothing in these
              terms limits liability that cannot be limited by law, including
              your statutory rights as a consumer.
            </p>
          </div>
        </section>

        <section aria-labelledby="ending-use" className={sectionClass}>
          <h2 id="ending-use" className={headingClass} style={{ fontWeight: 300 }}>
            Ending your use
          </h2>
          <div className={bodyClass}>
            <p>
              You can stop using Sonalit at any time and can delete your books
              and files from your library. We may close an account for a
              serious or repeated breach of these terms. Where reasonable, we
              will give notice before closing an account.
            </p>
          </div>
        </section>

        <section aria-labelledby="changes-terms" className={sectionClass}>
          <h2 id="changes-terms" className={headingClass} style={{ fontWeight: 300 }}>
            Changes to these terms
          </h2>
          <div className={bodyClass}>
            <p>
              We may update these terms to reflect changes to the service or
              the law. The date at the top of this page shows when they were
              last updated. If a change materially affects your rights, we will
              draw attention to it where appropriate.
            </p>
          </div>
        </section>

        <section aria-labelledby="contact" className={sectionClass}>
          <h2 id="contact" className={headingClass} style={{ fontWeight: 300 }}>
            Contact us
          </h2>
          <div className={bodyClass}>
            <p>
              Questions about these terms can be sent to{" "}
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
