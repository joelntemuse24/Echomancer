import type { Metadata } from "next";
import { LandingPage } from "@/components/landing-page";
import { SITE_URL, publicPageMetadata } from "@/lib/seo";

export const metadata: Metadata = publicPageMetadata({
  title: "Sonalit — document to audiobook",
  description:
    "Upload a PDF, EPUB, Word, text, or DRM-free Kindle document and turn it into a natural-sounding audiobook. Start listening while the rest is made.",
  path: "/",
});

const jsonLd = {
  "@context": "https://schema.org",
  "@type": "SoftwareApplication",
  name: "Sonalit",
  url: `${SITE_URL}/`,
  description:
    "Turn PDF, EPUB, Word, text, and DRM-free Kindle documents into natural-sounding audiobooks in the browser.",
  applicationCategory: "MultimediaApplication",
  operatingSystem: "Web",
  isAccessibleForFree: true,
};

export default function Page() {
  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
      />
      <LandingPage />
    </>
  );
}
