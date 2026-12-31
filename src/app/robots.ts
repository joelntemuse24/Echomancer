import type { MetadataRoute } from "next";
import { SITE_URL } from "@/lib/seo";

/**
 * Public pages are crawlable; the app, sign-in machinery, and API are not.
 * The sitemap URL is absolute on the canonical host so it stays correct
 * however this file is fetched.
 */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: "*",
      allow: "/",
      disallow: ["/api", "/dashboard", "/auth", "/sign-in"],
    },
    sitemap: `${SITE_URL}/sitemap.xml`,
    host: SITE_URL,
  };
}
