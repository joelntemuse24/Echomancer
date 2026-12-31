import { describe, expect, it } from "vitest";
import sitemap from "@/app/sitemap";
import robots from "@/app/robots";
import { PUBLIC_PATHS, SITE_URL } from "@/lib/seo";

describe("sitemap", () => {
  it("lists exactly the public pages, all on sonalit.io", () => {
    const entries = sitemap();
    expect(entries.map((e) => e.url)).toEqual(
      PUBLIC_PATHS.map((p) => (p === "/" ? SITE_URL : `${SITE_URL}${p}`))
    );
    for (const entry of entries) {
      expect(entry.url.startsWith("https://sonalit.io")).toBe(true);
      expect(entry.url).not.toContain("echomancer");
      expect(entry.lastModified).toBeInstanceOf(Date);
    }
  });

  it("includes every format and intent landing page", () => {
    const urls = sitemap().map((e) => e.url);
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
      expect(urls).toContain(`https://sonalit.io${path}`);
    }
  });
});

describe("robots", () => {
  it("allows public pages and disallows the app, auth, and API", () => {
    const result = robots();
    const rules = Array.isArray(result.rules) ? result.rules[0] : result.rules;
    expect(rules?.userAgent).toBe("*");
    expect(rules?.allow).toBe("/");
    expect(rules?.disallow).toEqual(["/api", "/dashboard", "/auth", "/sign-in"]);
  });

  it("points at the sonalit.io sitemap only", () => {
    const result = robots();
    expect(result.sitemap).toBe("https://sonalit.io/sitemap.xml");
    expect(result.host).toBe("https://sonalit.io");
  });
});
