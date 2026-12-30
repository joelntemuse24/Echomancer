import type { Metadata } from "next";

/** Canonical origin for every public page, sitemap entry, and share card. */
export const SITE_URL = "https://sonalit.io";

/**
 * Public pages a crawler may index. The app itself (`/dashboard`, `/auth`,
 * `/api`) is walled off in `robots.ts` and stays out of the sitemap.
 */
export const PUBLIC_PATHS = [
  "/",
  "/about",
  "/privacy",
  "/pricing",
  "/pdf-to-audiobook",
  "/epub-to-audiobook",
  "/kindle-to-audiobook",
] as const;

export type PublicPath = (typeof PUBLIC_PATHS)[number];

/** Shared 1200x630 share image (see `public/og-image.png`). */
export const OG_IMAGE = {
  url: "/og-image.png",
  width: 1200,
  height: 630,
  alt: "Sonalit",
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
      siteName: "Sonalit",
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
