import type { Metadata } from "next";

/** Canonical origin for every public page, sitemap entry, and share card. */
export const SITE_URL = "https://sonalit.io";

export const SITE_NAME = "Sonalit";

/**
 * Public pages a crawler may index. The app itself (`/dashboard`, `/auth`,
 * `/api`) is walled off in `robots.ts` and stays out of the sitemap.
 */
export const PUBLIC_PATHS = [
  "/",
  "/about",
  "/privacy",
  "/terms",
  "/refund",
  "/contact",
  "/pricing",
  "/pdf-to-audiobook",
  "/epub-to-audiobook",
  "/kindle-to-audiobook",
  "/docx-to-audiobook",
  "/text-to-audiobook",
  "/listen-to-pdfs",
  "/read-along-audiobook",
  "/clone-your-voice-audiobook",
] as const;

export type PublicPath = (typeof PUBLIC_PATHS)[number];

/** Generated 1200x630 share card (see `src/app/opengraph-image.tsx`). */
export const OG_IMAGE = {
  url: "/opengraph-image",
  width: 1200,
  height: 630,
  alt: "Sonalit — document to audiobook",
} as const;

/**
 * Title, description, canonical URL, and share tags for one public page.
 * Every URL is absolute on {@link SITE_URL} so the tags stay correct even
 * when a page is fetched through the old domain's proxy.
 */
export function publicPageMetadata({
  title,
  description,
  path,
}: {
  title: string;
  description: string;
  path: PublicPath;
}): Metadata {
  const url = path === "/" ? SITE_URL : `${SITE_URL}${path}`;
  return {
    title,
    description,
    alternates: { canonical: path },
    openGraph: {
      title,
      description,
      url,
      siteName: SITE_NAME,
      type: "website",
      images: [OG_IMAGE],
    },
    twitter: {
      card: "summary_large_image",
      title,
      description,
      images: [OG_IMAGE.url],
    },
  };
}

export interface FaqItem {
  question: string;
  answer: string;
}

/** Organization details shared by the home page's structured data. */
export function organizationJsonLd() {
  return {
    "@type": "Organization",
    "@id": `${SITE_URL}/#organization`,
    name: SITE_NAME,
    url: `${SITE_URL}/`,
    logo: {
      "@type": "ImageObject",
      url: `${SITE_URL}/icon-512.png`,
      width: 512,
      height: 512,
    },
    description:
      "Sonalit turns documents into natural-sounding audiobooks you can start listening to in seconds.",
  };
}

/** Paid tiers advertised on the pricing page, in EUR per month. */
export const PLAN_OFFERS = [
  { name: "Go", price: "8", description: "120 hours of narration each month." },
  { name: "Premium", price: "16", description: "Unlimited narration and Studio." },
] as const;

/** SoftwareApplication with the Go and Premium monthly offers. */
export function softwareApplicationJsonLd() {
  return {
    "@type": "SoftwareApplication",
    "@id": `${SITE_URL}/#software`,
    name: SITE_NAME,
    url: `${SITE_URL}/`,
    description:
      "Turn PDF, EPUB, Word, text, and DRM-free Kindle documents into natural-sounding audiobooks in the browser.",
    applicationCategory: "MultimediaApplication",
    operatingSystem: "Web",
    isAccessibleForFree: true,
    publisher: { "@id": `${SITE_URL}/#organization` },
    offers: PLAN_OFFERS.map((offer) => ({
      "@type": "Offer",
      name: offer.name,
      description: offer.description,
      price: offer.price,
      priceCurrency: "EUR",
      url: `${SITE_URL}/pricing`,
      availability: "https://schema.org/InStock",
      priceSpecification: {
        "@type": "UnitPriceSpecification",
        price: offer.price,
        priceCurrency: "EUR",
        unitCode: "MON",
        referenceQuantity: {
          "@type": "QuantitativeValue",
          value: 1,
          unitCode: "MON",
        },
      },
    })),
  };
}

export function faqPageJsonLd(
  items: readonly FaqItem[],
  path: string = "/"
) {
  const pageUrl = path === "/" ? SITE_URL : `${SITE_URL}${path}`;
  return {
    "@type": "FAQPage",
    "@id": `${pageUrl}#faq`,
    url: pageUrl,
    mainEntity: items.map((item) => ({
      "@type": "Question",
      name: item.question,
      acceptedAnswer: { "@type": "Answer", text: item.answer },
    })),
  };
}

/** Serialise JSON-LD for a script tag without letting `</script>` break out. */
export function jsonLdString(data: unknown): string {
  return JSON.stringify(data).replace(/</g, "\\u003c");
}
