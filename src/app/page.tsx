import type { Metadata } from "next";
import { LandingPage } from "@/components/landing-page";
import {
  jsonLdString,
  organizationJsonLd,
  publicPageMetadata,
  softwareApplicationJsonLd,
} from "@/lib/seo";

export const metadata: Metadata = publicPageMetadata({
  title: "Sonalit — document to audiobook",
  description:
    "Upload a PDF, EPUB, Word, text, or DRM-free Kindle document and turn it into a natural-sounding audiobook. Start listening while the rest is made.",
  path: "/",
});

const jsonLd = {
  "@context": "https://schema.org",
  "@graph": [organizationJsonLd(), softwareApplicationJsonLd()],
};

export default function Page() {
  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: jsonLdString(jsonLd) }}
      />
      <LandingPage />
    </>
  );
}
