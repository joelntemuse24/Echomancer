import Link from "next/link";
import { PublicFooter } from "@/components/public-footer";
import { SonalitHomeCorner } from "@/components/sonalit-logo";
import {
  faqPageJsonLd,
  jsonLdString,
  type FaqItem,
  type PublicPath,
} from "@/lib/seo";

export const landingHeadingClass = "font-serif text-3xl tracking-tight";
export const landingBodyClass =
  "mt-4 space-y-4 text-[15px] leading-relaxed text-muted-foreground";

export interface LandingSection {
  id: string;
  heading: string;
  paragraphs?: readonly string[];
  bullets?: readonly string[];
}

export interface LandingArticleProps {
  path: PublicPath;
  title: string;
  lead: readonly string[];
  sections: readonly LandingSection[];
  steps: readonly string[];
  formats: readonly string[];
  faqs: readonly FaqItem[];
  ctaLabel: string;
  related: readonly { href: PublicPath; label: string }[];
}

/** FAQPage structured data matching the visible questions on the page. */
export function FaqJsonLd({
  items,
  path,
}: {
  items: readonly FaqItem[];
  path: PublicPath;
}) {
  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{
        __html: jsonLdString({
          "@context": "https://schema.org",
          ...faqPageJsonLd(items, path),
        }),
      }}
    />
  );
}

export function FaqSection({
  id,
  items,
}: {
  id: string;
  items: readonly FaqItem[];
}) {
  return (
    <section aria-labelledby={`${id}-faq`} className="mt-12">
      <h2
        id={`${id}-faq`}
        className={landingHeadingClass}
        style={{ fontWeight: 300 }}
      >
        Questions
      </h2>
      <dl className="mt-6 space-y-6">
        {items.map((item) => (
          <div key={item.question}>
            <dt className="text-[15px] font-medium text-foreground">
              {item.question}
            </dt>
            <dd className="mt-2 text-[15px] leading-relaxed text-muted-foreground">
              {item.answer}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

export function RelatedLinks({
  links,
}: {
  links: readonly { href: PublicPath; label: string }[];
}) {
  return (
    <section aria-labelledby="related-pages" className="mt-12">
      <h2
        id="related-pages"
        className={landingHeadingClass}
        style={{ fontWeight: 300 }}
      >
        More ways to listen
      </h2>
      <ul className="mt-2 space-y-0 text-[15px] leading-relaxed">
        {links.map((link) => (
          <li key={link.href}>
            <Link
              href={link.href}
              className="inline-flex min-h-11 items-center text-foreground underline decoration-foreground/30 underline-offset-4 transition-colors hover:decoration-foreground"
            >
              {link.label}
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Shared layout for the intent landing pages: article, FAQ, CTA, related links. */
export function LandingArticle({
  path,
  title,
  lead,
  sections,
  steps,
  formats,
  faqs,
  ctaLabel,
  related,
}: LandingArticleProps) {
  const id = path.replace(/^\//, "");
  return (
    <main className="relative flex min-h-screen flex-col font-sans text-foreground">
      <FaqJsonLd items={faqs} path={path} />
      <SonalitHomeCorner />
      <article className="mx-auto w-full max-w-2xl flex-1 px-6 pb-20 pt-28 md:px-8">
        <h1
          className="font-serif text-5xl tracking-tight"
          style={{ fontWeight: 300 }}
        >
          {title}
        </h1>
        <div className={`${landingBodyClass} mt-6`}>
          {lead.map((paragraph) => (
            <p key={paragraph}>{paragraph}</p>
          ))}
        </div>

        {sections.map((section) => (
          <section
            key={section.id}
            aria-labelledby={`${id}-${section.id}`}
            className="mt-12"
          >
            <h2
              id={`${id}-${section.id}`}
              className={landingHeadingClass}
              style={{ fontWeight: 300 }}
            >
              {section.heading}
            </h2>
            <div className={landingBodyClass}>
              {section.paragraphs?.map((paragraph) => (
                <p key={paragraph}>{paragraph}</p>
              ))}
              {section.bullets ? (
                <ul className="list-disc space-y-2 pl-5">
                  {section.bullets.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          </section>
        ))}

        <section aria-labelledby={`${id}-how`} className="mt-12">
          <h2
            id={`${id}-how`}
            className={landingHeadingClass}
            style={{ fontWeight: 300 }}
          >
            How it works
          </h2>
          <ol className="mt-4 list-decimal space-y-2 pl-5 text-[15px] leading-relaxed text-muted-foreground">
            {steps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
        </section>

        <section aria-labelledby={`${id}-formats`} className="mt-12">
          <h2
            id={`${id}-formats`}
            className={landingHeadingClass}
            style={{ fontWeight: 300 }}
          >
            Supported formats
          </h2>
          <ul className="mt-4 list-disc space-y-2 pl-5 text-[15px] leading-relaxed text-muted-foreground">
            {formats.map((format) => (
              <li key={format}>{format}</li>
            ))}
          </ul>
        </section>

        <FaqSection id={id} items={faqs} />
        <RelatedLinks links={related} />

        <div className={landingBodyClass}>
          <p>
            <Link
              href="/"
              className="inline-flex h-11 items-center rounded-full bg-foreground px-5 text-sm text-background transition-opacity hover:opacity-85"
            >
              {ctaLabel}
            </Link>
          </p>
        </div>
      </article>
      <PublicFooter />
    </main>
  );
}
