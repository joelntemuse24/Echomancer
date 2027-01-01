import type { Metadata } from "next";
import Link from "next/link";
import { PublicFooter } from "@/components/public-footer";
import { SonalitHomeCorner } from "@/components/sonalit-logo";
import { publicPageMetadata } from "@/lib/seo";
import { publicProseBodyClass } from "@/lib/public-prose";

export const metadata: Metadata = publicPageMetadata({
  title: "Contact · Sonalit",
  description:
    "Contact Sonalit support for help with your account, billing, cancellations, or refunds.",
  path: "/contact",
});

const SUPPORT_EMAIL = "support@sonalit.io";

const sectionClass = "mt-12";
const headingClass = "font-serif text-3xl tracking-tight";
const bodyClass = publicProseBodyClass;
const linkClass =
  "tap-44 text-foreground underline underline-offset-4 transition-colors hover:text-copper";

export default function ContactPage() {
  return (
    <main className="relative flex min-h-screen flex-col font-sans text-foreground">
      <SonalitHomeCorner />
      <article className="mx-auto w-full max-w-2xl flex-1 px-6 pb-20 pt-28 md:px-8">
        <h1
          className="font-serif text-5xl tracking-tight"
          style={{ fontWeight: 300 }}
        >
          Contact
        </h1>

        <section aria-labelledby="support" className={sectionClass}>
          <h2 id="support" className={headingClass} style={{ fontWeight: 300 }}>
            Support
          </h2>
          <div className={bodyClass}>
            <p>
              For help with Sonalit, including your account, billing,
              cancellations, and refunds, email us at{" "}
              <a className={linkClass} href={`mailto:${SUPPORT_EMAIL}`}>
                {SUPPORT_EMAIL}
              </a>
              .
            </p>
            <p>
              We monitor this inbox and will reply as soon as we can. To help us
              find your account, write from the email address you use to sign
              in.
            </p>
          </div>
        </section>

        <section aria-labelledby="policies" className={sectionClass}>
          <h2 id="policies" className={headingClass} style={{ fontWeight: 300 }}>
            Policies
          </h2>
          <div className={bodyClass}>
            <ul className="list-disc space-y-2 pl-5">
              <li>
                <Link href="/terms" className={linkClass}>
                  Terms of service
                </Link>
              </li>
              <li>
                <Link href="/privacy" className={linkClass}>
                  Privacy policy
                </Link>
              </li>
              <li>
                <Link href="/refund" className={linkClass}>
                  Refund and Cancellation Policy
                </Link>
              </li>
            </ul>
          </div>
        </section>
      </article>
      <PublicFooter />
    </main>
  );
}
