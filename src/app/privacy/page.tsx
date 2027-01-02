import type { Metadata } from "next";
import { PublicFooter } from "@/components/public-footer";
import { SonalitHomeCorner } from "@/components/sonalit-logo";
import { publicPageMetadata } from "@/lib/seo";
import { publicProseBodyClass } from "@/lib/public-prose";

export const metadata: Metadata = publicPageMetadata({
  title: "Privacy policy · Sonalit",
  description:
    "How Sonalit handles your account information, the files and text you upload, and the audiobooks we generate — and the rights you have over your data.",
  path: "/privacy",
});

const CONTACT_EMAIL = "privacy@sonalit.io";

const sectionClass = "mt-12";
const headingClass = "font-serif text-3xl tracking-tight";
const bodyClass = publicProseBodyClass;
const linkClass =
  "tap-44 text-foreground underline underline-offset-4 transition-colors hover:text-copper";

export default function PrivacyPage() {
  return (
    <main className="relative flex min-h-screen flex-col font-sans text-foreground">
      <SonalitHomeCorner />
      <article className="mx-auto w-full max-w-2xl flex-1 px-6 pb-20 pt-28 md:px-8">
        <h1
          className="font-serif text-5xl tracking-tight"
          style={{ fontWeight: 300 }}
        >
          Privacy policy
        </h1>
        <p className="mt-4 text-sm leading-relaxed text-prose">
          Last updated: 30 December 2026
        </p>

        <section aria-labelledby="who-we-are" className={sectionClass}>
          <h2 id="who-we-are" className={headingClass} style={{ fontWeight: 300 }}>
            Who we are
          </h2>
          <div className={bodyClass}>
            <p>
              Sonalit is a service at sonalit.io that turns documents and text
              into audiobooks. We are based in Ireland, and we decide how and
              why your personal data is used when you use Sonalit. In data
              protection law, we are the &ldquo;controller&rdquo; of that data.
            </p>
            <p>
              This policy explains what information we collect, how we use it,
              who we share it with, and the rights you have. It applies to
              your use of sonalit.io and the service behind it.
            </p>
          </div>
        </section>

        <section aria-labelledby="what-we-collect" className={sectionClass}>
          <h2 id="what-we-collect" className={headingClass} style={{ fontWeight: 300 }}>
            Information we collect
          </h2>
          <div className={bodyClass}>
            <p>
              <strong className="text-foreground">Account information.</strong>{" "}
              When you sign in with Google or with an email link, we receive
              your name and email address so we can identify your account and
              keep your library together.
            </p>
            <p>
              <strong className="text-foreground">Files and text you upload.</strong>{" "}
              The documents, text, and links you give us so we can turn them
              into audiobooks. If you record or upload a voice sample to clone
              a voice, we also collect that recording.
            </p>
            <p>
              <strong className="text-foreground">Audio we generate.</strong>{" "}
              The audiobooks and audio previews created from your files and
              text, along with basic details about them, such as titles,
              lengths, and progress.
            </p>
            <p>
              <strong className="text-foreground">Payment information.</strong>{" "}
              If you subscribe to a paid plan, our payment processor handles
              your card details. We receive confirmation of your subscription
              and payment status, but we do not store your full card number.
            </p>
            <p>
              <strong className="text-foreground">Connected clients.</strong>{" "}
              If you connect a browser extension or the Android reader, we keep its identifier and the
              date you connected it. It can see your reading voice and remaining
              hours. You can disconnect it in Account without signing out of
              Sonalit on your other devices.
            </p>
            <p>
              <strong className="text-foreground">Read aloud.</strong>{" "}
              When you ask Sonalit Anywhere to read, we send the requested text to make speech.
              When you share only a public link to the Android reader, we use that link to fetch the page;
              we do not save it in your library or collect your browsing history. We do not add the text to your library. We briefly keep audio on our servers so an
              interrupted connection can continue. Generated audio counts toward your plan hours;
              replaying buffered audio does not count again. On Android, stopping a read clears
              the text and audio held by the reader on your device. The Android floating tab is off by
              default. If you also allow screen reading, the tab reads selected or visible text only
              after you tap it. It skips password fields. Apps you hide the tab in are remembered on
              your device; we do not send that list to Sonalit.
            </p>
            <p>
              <strong className="text-foreground">Basic usage data and cookies.</strong>{" "}
              Small amounts of information about how you use the service — for
              example, which pages you visit and how playback progresses — so
              the service works properly and we can fix problems. We also use
              cookies, described below.
            </p>
          </div>
        </section>

        <section aria-labelledby="how-we-use" className={sectionClass}>
          <h2 id="how-we-use" className={headingClass} style={{ fontWeight: 300 }}>
            How we use your information
          </h2>
          <div className={bodyClass}>
            <p>We use your information to:</p>
            <ul className="list-disc space-y-2 pl-5">
              <li>provide Sonalit, including reading your files and generating your audiobooks;</li>
              <li>sign you in and remember your library across visits;</li>
              <li>process subscriptions and payments;</li>
              <li>respond to your messages and support requests;</li>
              <li>keep the service secure and prevent misuse;</li>
              <li>understand how the service is used so we can maintain and improve it; and</li>
              <li>meet our legal obligations.</li>
            </ul>
            <p>
              If you make audiobooks before signing in, those books are held
              in this browser. When you sign in, they are linked to your
              account so they appear in your library.
            </p>
          </div>
        </section>

        <section aria-labelledby="legal-bases" className={sectionClass}>
          <h2 id="legal-bases" className={headingClass} style={{ fontWeight: 300 }}>
            Legal bases for using your information
          </h2>
          <div className={bodyClass}>
            <p>
              Under the General Data Protection Regulation (GDPR), we rely on
              the following lawful bases:
            </p>
            <ul className="list-disc space-y-2 pl-5">
              <li>
                <strong className="text-foreground">Contract</strong> — to
                provide the service you asked for, such as generating an
                audiobook from your file.
              </li>
              <li>
                <strong className="text-foreground">Legitimate interests</strong>{" "}
                — to run, secure, and improve Sonalit, proportionately and
                without overriding your rights.
              </li>
              <li>
                <strong className="text-foreground">Consent</strong> — where we
                ask for it, for example for optional cookies. You can withdraw
                consent at any time.
              </li>
              <li>
                <strong className="text-foreground">Legal obligations</strong>{" "}
                — where the law requires us to keep or share information, such
                as tax and accounting records for payments.
              </li>
            </ul>
          </div>
        </section>

        <section aria-labelledby="sharing" className={sectionClass}>
          <h2 id="sharing" className={headingClass} style={{ fontWeight: 300 }}>
            Sharing your information
          </h2>
          <div className={bodyClass}>
            <p>
              We do not sell your personal information. We share it only as
              needed to run the service, including with trusted service
              providers that host our service, process payments, and send
              email on our behalf. Those providers may use your information
              only to provide their services to us.
            </p>
            <p>
              We may also share information where required by law, to protect
              our rights or the safety of our users, or if Sonalit is merged
              with or acquired by another company, in which case we will tell
              you before your information is transferred.
            </p>
          </div>
        </section>

        <section aria-labelledby="retention" className={sectionClass}>
          <h2 id="retention" className={headingClass} style={{ fontWeight: 300 }}>
            How long we keep it
          </h2>
          <div className={bodyClass}>
            <p>
              We keep your account information, files, and audiobooks while
              your account is active and for as long as needed to provide the
              service. You can delete individual books and files at any time,
              and you can delete your account, which removes your library.
            </p>
            <p>
              Some information may be kept for longer where the law requires
              it, such as payment and tax records connected to a subscription.
              When information is no longer needed, we delete it or make it
              anonymous.
            </p>
          </div>
        </section>

        <section aria-labelledby="your-rights" className={sectionClass}>
          <h2 id="your-rights" className={headingClass} style={{ fontWeight: 300 }}>
            Your rights
          </h2>
          <div className={bodyClass}>
            <p>
              Under the GDPR, you have the right to:
            </p>
            <ul className="list-disc space-y-2 pl-5">
              <li>
                <strong className="text-foreground">access</strong> the personal
                information we hold about you;
              </li>
              <li>
                <strong className="text-foreground">rectification</strong> —
                ask us to correct information that is inaccurate or incomplete;
              </li>
              <li>
                <strong className="text-foreground">erasure</strong> — ask us to
                delete your personal information in the circumstances the law
                allows;
              </li>
              <li>
                <strong className="text-foreground">restriction</strong> — ask
                us to limit how we use your information in certain situations;
              </li>
              <li>
                <strong className="text-foreground">portability</strong> —
                receive your information in a structured, commonly used format
                and transmit it to another service, where that right applies;
                and
              </li>
              <li>
                <strong className="text-foreground">objection</strong> — object
                to our use of your information where we rely on legitimate
                interests.
              </li>
            </ul>
            <p>
              You can also withdraw consent where we rely on it. To exercise
              any of these rights, contact us at{" "}
              <a className={linkClass} href={`mailto:${CONTACT_EMAIL}`}>
                {CONTACT_EMAIL}
              </a>
              . We may need to confirm your identity before responding.
            </p>
            <p>
              If you believe we have not handled your information correctly,
              you have the right to complain to the Irish Data Protection
              Commission, our lead supervisory authority.
            </p>
          </div>
        </section>

        <section aria-labelledby="cookies" className={sectionClass}>
          <h2 id="cookies" className={headingClass} style={{ fontWeight: 300 }}>
            Cookies
          </h2>
          <div className={bodyClass}>
            <p>
              We use a small number of cookies that are needed for Sonalit to
              work. They keep you signed in, remember your library and your
              place in a book, and hold your books in this browser before you
              sign in, as described above.
            </p>
            <p>
              We do not use cookies to advertise to you. Your browser controls
              let you block or delete cookies, but Sonalit may not fully work
              without them, because sign-in and your library depend on them.
            </p>
          </div>
        </section>

        <section aria-labelledby="children" className={sectionClass}>
          <h2 id="children" className={headingClass} style={{ fontWeight: 300 }}>
            Children
          </h2>
          <div className={bodyClass}>
            <p>
              Sonalit is not directed at children under 16, and we do not
              knowingly collect personal information from them. If you believe
              a child under 16 has given us personal information, please
              contact us and we will delete it.
            </p>
          </div>
        </section>

        <section aria-labelledby="transfers" className={sectionClass}>
          <h2 id="transfers" className={headingClass} style={{ fontWeight: 300 }}>
            International transfers
          </h2>
          <div className={bodyClass}>
            <p>
              Some of the trusted service providers we use are outside the
              European Economic Area. Where personal information is
              transferred internationally, we rely on recognised safeguards,
              such as transfers to countries the European Commission has found
              adequate, or standard contractual clauses with the provider.
            </p>
          </div>
        </section>

        <section aria-labelledby="security" className={sectionClass}>
          <h2 id="security" className={headingClass} style={{ fontWeight: 300 }}>
            Security
          </h2>
          <div className={bodyClass}>
            <p>
              We protect your information with reasonable technical and
              organisational measures appropriate to the risk, including
              encrypted connections between your browser and our service and
              access controls that limit who can reach your files. Your
              uploaded files and audiobooks are tied to your account and are
              not publicly listed.
            </p>
            <p>
              No service can be completely secure. If you spot a security
              problem, please tell us at{" "}
              <a className={linkClass} href={`mailto:${CONTACT_EMAIL}`}>
                {CONTACT_EMAIL}
              </a>
              .
            </p>
          </div>
        </section>

        <section aria-labelledby="changes" className={sectionClass}>
          <h2 id="changes" className={headingClass} style={{ fontWeight: 300 }}>
            Changes to this policy
          </h2>
          <div className={bodyClass}>
            <p>
              We may update this privacy policy from time to time, for example
              when the service changes or the law requires it. The date at the
              top of this page shows when it was last updated. If we make a
              material change, we will draw attention to it where appropriate,
              such as a notice in the service.
            </p>
          </div>
        </section>

        <section aria-labelledby="contact" className={sectionClass}>
          <h2 id="contact" className={headingClass} style={{ fontWeight: 300 }}>
            Contact us
          </h2>
          <div className={bodyClass}>
            <p>
              Questions about this policy, or anything about your personal
              information, can be sent to{" "}
              <a className={linkClass} href={`mailto:${CONTACT_EMAIL}`}>
                {CONTACT_EMAIL}
              </a>
              .
            </p>
            <p>
              For general support, including billing, cancellations, and
              refunds, contact{" "}
              <a className={linkClass} href="mailto:support@sonalit.io">
                support@sonalit.io
              </a>{" "}
              or visit the contact page.
            </p>
          </div>
        </section>
      </article>
      <PublicFooter />
    </main>
  );
}
