import { describe, expect, it } from "vitest";
import {
  OG_IMAGE,
  PUBLIC_PATHS,
  SITE_URL,
  publicPageMetadata,
} from "@/lib/seo";

describe("public SEO constants", () => {
  it("pins the canonical origin to sonalit.io", () => {
    expect(SITE_URL).toBe("https://sonalit.io");
    for (const path of PUBLIC_PATHS) {
      expect(path.startsWith("/")).toBe(true);
      expect(path).not.toContain("echomancer");
    }
  });

  it("lists the format and intent landing pages", () => {
    for (const path of [
      "/pdf-to-audiobook",
      "/epub-to-audiobook",
      "/kindle-to-audiobook",
      "/docx-to-audiobook",
      "/text-to-audiobook",
      "/listen-to-pdfs",
      "/read-along-audiobook",
      "/clone-your-voice-audiobook",
    ]) {
      expect(PUBLIC_PATHS).toContain(path);
    }
    expect(PUBLIC_PATHS).toContain("/");
    expect(PUBLIC_PATHS).toContain("/about");
    expect(PUBLIC_PATHS).toContain("/privacy");
    expect(PUBLIC_PATHS).toContain("/pricing");
  });

  it("never lists app, auth, or API routes", () => {
    for (const path of PUBLIC_PATHS) {
      expect(path.startsWith("/dashboard")).toBe(false);
      expect(path.startsWith("/api")).toBe(false);
      expect(path.startsWith("/auth")).toBe(false);
      expect(path.startsWith("/sign-in")).toBe(false);
    }
  });
});

describe("publicPageMetadata", () => {
  it("sets a canonical URL plus Open Graph and Twitter tags on sonalit.io", () => {
    const meta = publicPageMetadata({
      title: "About · Sonalit",
      description: "About Sonalit.",
      path: "/about",
    });
    expect(meta.title).toBe("About · Sonalit");
    expect(meta.description).toBe("About Sonalit.");
    expect(meta.alternates?.canonical).toBe("/about");

    const og = meta.openGraph as {
      url?: string;
      siteName?: string;
      images?: Array<{ url: string }>;
    };
    expect(og.url).toBe("https://sonalit.io/about");
    expect(og.siteName).toBe("Sonalit");
    expect(og.images?.[0]?.url).toBe(OG_IMAGE.url);

    const twitter = meta.twitter as {
      card?: string;
      images?: string[];
    };
    expect(twitter.card).toBe("summary_large_image");
    expect(twitter.images).toEqual([OG_IMAGE.url]);
  });

  it("maps the homepage canonical to the bare origin", () => {
    const meta = publicPageMetadata({
      title: "Sonalit",
      description: "Home.",
      path: "/",
    });
    const og = meta.openGraph as { url?: string };
    expect(og.url).toBe(SITE_URL);
    expect(meta.alternates?.canonical).toBe("/");
  });
});
