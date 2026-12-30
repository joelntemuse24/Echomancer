/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PublicFooter } from "@/components/public-footer";
import AboutPage from "@/app/about/page";
import PrivacyPage from "@/app/privacy/page";
import PdfPage from "@/app/pdf-to-audiobook/page";
import EpubPage from "@/app/epub-to-audiobook/page";
import KindlePage from "@/app/kindle-to-audiobook/page";

vi.mock("next/link", () => ({
  default: ({
    children,
    href,
    className,
    "aria-label": ariaLabel,
  }: {
    children?: React.ReactNode;
    href: string;
    className?: string;
    "aria-label"?: string;
  }) => (
    <a href={href} className={className} aria-label={ariaLabel}>
      {children}
    </a>
  ),
}));

afterEach(cleanup);

/** Words in the article only (the footer sits outside it). */
function articleWordCount(container: HTMLElement): number {
  const article = container.querySelector("article");
  if (!article) throw new Error("article missing");
  return (article.textContent ?? "").trim().split(/\s+/).filter(Boolean).length;
}

function headings(container: HTMLElement, tag: string): string[] {
  return Array.from(container.querySelectorAll(tag)).map(
    (el) => el.textContent?.trim() ?? ""
  );
}

const VENDOR_NAMES =
  /\b(R2|Modal|Turso|Cloudflare|Vercel|Stripe|Resend|Fish|Kokoro|OmniVoice|Whisper|Deepgram)\b/;

describe("privacy page", () => {
  it("has the standard sections, the updated date, and the contact email", () => {
    const { container } = render(<PrivacyPage />);
    expect(headings(container, "h1")).toEqual(["Privacy policy"]);
    expect(container.textContent).toContain("Last updated: 30 December 2026");
    for (const heading of [
      "Who we are",
      "Information we collect",
      "How we use your information",
      "Legal bases for using your information",
      "Sharing your information",
      "How long we keep it",
      "Your rights",
      "Cookies",
      "Children",
      "International transfers",
      "Security",
      "Changes to this policy",
      "Contact us",
    ]) {
      expect(headings(container, "h2")).toContain(heading);
    }
    expect(container.textContent).toContain("Irish Data Protection Commission");
    expect(container.textContent).toContain("under 16");
    const mail = container.querySelector('a[href="mailto:privacy@sonalit.io"]');
    expect(mail?.textContent).toBe("privacy@sonalit.io");
  });

  it("names no vendors or infrastructure in the public copy", () => {
    const { container } = render(<PrivacyPage />);
    expect(container.textContent ?? "").not.toMatch(VENDOR_NAMES);
    expect(container.textContent ?? "").not.toContain("echomancer.xyz");
  });
});

describe("about page", () => {
  it("explains the service in three steps with a call to action, no invented numbers", () => {
    const { container } = render(<AboutPage />);
    expect(headings(container, "h1")).toEqual(["About Sonalit"]);
    expect(headings(container, "h3")).toEqual([
      "1. Upload your document",
      "2. Choose a voice",
      "3. Listen as it is made",
    ]);
    const text = container.textContent ?? "";
    expect(text).toContain("PDF, EPUB, Word, text");
    expect(text).not.toMatch(VENDOR_NAMES);
    expect(text).not.toMatch(/\b\d{2,}\s*(users|books|downloads|stars|ratings)\b/i);
    const cta = screen.getByRole("link", { name: "Make an audiobook" });
    expect(cta.getAttribute("href")).toBe("/");
  });
});

const LANDINGS = [
  {
    name: "PDF",
    Page: PdfPage,
    h1: "Turn a PDF into an audiobook",
    cta: "Turn a PDF into an audiobook",
  },
  {
    name: "EPUB",
    Page: EpubPage,
    h1: "Turn an EPUB into an audiobook",
    cta: "Turn an EPUB into an audiobook",
  },
  {
    name: "Kindle",
    Page: KindlePage,
    h1: "Turn a DRM-free Kindle file into an audiobook",
    cta: "Turn a Kindle file into an audiobook",
  },
] as const;

describe("format landing pages", () => {
  it.each(LANDINGS)(
    "$name has a unique H1, 300-500 words, and a CTA to the uploader",
    ({ Page, h1, cta }) => {
      const { container } = render(<Page />);
      expect(headings(container, "h1")).toEqual([h1]);
      const words = articleWordCount(container);
      expect(words).toBeGreaterThanOrEqual(300);
      expect(words).toBeLessThanOrEqual(500);
      const link = screen.getByRole("link", { name: cta });
      expect(link.getAttribute("href")).toBe("/");
      expect(container.textContent ?? "").not.toMatch(VENDOR_NAMES);
    }
  );

  it("Kindle copy is accurate about supported and unsupported files", () => {
    const { container } = render(<KindlePage />);
    const text = container.textContent ?? "";
    expect(text).toContain("MOBI");
    expect(text).toContain("AZW3");
    expect(text).toContain("DRM-protected Kindle store purchases do not work");
    expect(text).toContain("KFX files do not work");
  });

  it("the three H1s are all different", () => {
    const seen = new Set<string>();
    for (const { Page } of LANDINGS) {
      const { container, unmount } = render(<Page />);
      const [h1] = headings(container, "h1");
      expect(h1).toBeTruthy();
      expect(seen.has(h1 ?? "")).toBe(false);
      seen.add(h1 ?? "");
      unmount();
    }
    expect(seen.size).toBe(3);
  });
});

describe("public footer", () => {
  it("links About, Pricing, Privacy, and the three landing pages", () => {
    render(<PublicFooter />);
    const hrefs = screen
      .getAllByRole("link")
      .map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual([
      "/about",
      "/pricing",
      "/privacy",
      "/pdf-to-audiobook",
      "/epub-to-audiobook",
      "/kindle-to-audiobook",
    ]);
  });
});
