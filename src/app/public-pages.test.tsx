/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PublicFooter } from "@/components/public-footer";
import AboutPage from "@/app/about/page";
import PrivacyPage from "@/app/privacy/page";
import TermsPage from "@/app/terms/page";
import RefundPage from "@/app/refund/page";
import ContactPage from "@/app/contact/page";
import PdfPage, { metadata as pdfMeta } from "@/app/pdf-to-audiobook/page";
import EpubPage, { metadata as epubMeta } from "@/app/epub-to-audiobook/page";
import KindlePage, { metadata as kindleMeta } from "@/app/kindle-to-audiobook/page";
import DocxPage, { metadata as docxMeta } from "@/app/docx-to-audiobook/page";
import TextPage, { metadata as textMeta } from "@/app/text-to-audiobook/page";
import ListenToPdfsPage, { metadata as listenMeta } from "@/app/listen-to-pdfs/page";
import ReadAlongPage, { metadata as readAlongMeta } from "@/app/read-along-audiobook/page";
import CloneVoicePage, { metadata as cloneMeta } from "@/app/clone-your-voice-audiobook/page";
import type { Metadata } from "next";
import { PUBLIC_PATHS, SITE_URL } from "@/lib/seo";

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
  /\b(R2|Modal|Turso|Cloudflare|Vercel|Polar|Resend|Fish|Kokoro|OmniVoice|Whisper|Deepgram)\b/;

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

describe("terms page", () => {
  it("lists the plans, merchant of record, and support contact", () => {
    const { container } = render(<TermsPage />);
    expect(headings(container, "h1")).toEqual(["Terms of service"]);
    const text = container.textContent ?? "";
    expect(text).toContain("EUR 8 per month");
    expect(text).toContain("120 hours");
    expect(text).toContain("EUR 16 per month");
    expect(text).toContain("Dodo Payments");
    expect(text).toContain("merchant of record");
    expect(text).toContain("support@sonalit.io");
    expect(
      container.querySelector('a[href="mailto:support@sonalit.io"]')
    ).not.toBeNull();
  });
});

describe("refund page", () => {
  it("states the 7-day request window and cancellation until the paid period ends", () => {
    const { container } = render(<RefundPage />);
    expect(headings(container, "h1")).toEqual([
      "Refund and cancellation policy",
    ]);
    const text = container.textContent ?? "";
    expect(text).toContain("7 days of purchase");
    expect(text).toContain("cancel your subscription at any time");
    expect(text).toContain("end of the period you have already paid for");
    expect(text).toContain("Dodo Payments");
    expect(
      container.querySelector('a[href="mailto:support@sonalit.io"]')
    ).not.toBeNull();
  });
});

describe("contact page", () => {
  it("shows the support email", () => {
    const { container } = render(<ContactPage />);
    expect(headings(container, "h1")).toEqual(["Contact"]);
    const mail = container.querySelector('a[href="mailto:support@sonalit.io"]');
    expect(mail?.textContent).toBe("support@sonalit.io");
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

const LANDINGS: readonly {
  name: string;
  path: string;
  Page: () => React.ReactElement;
  meta: Metadata;
  h1: string;
  cta: string;
}[] = [
  {
    name: "PDF",
    path: "/pdf-to-audiobook",
    Page: PdfPage,
    meta: pdfMeta,
    h1: "Turn a PDF into an audiobook",
    cta: "Turn a PDF into an audiobook",
  },
  {
    name: "EPUB",
    path: "/epub-to-audiobook",
    Page: EpubPage,
    meta: epubMeta,
    h1: "Turn an EPUB into an audiobook",
    cta: "Turn an EPUB into an audiobook",
  },
  {
    name: "Kindle",
    path: "/kindle-to-audiobook",
    Page: KindlePage,
    meta: kindleMeta,
    h1: "Turn a DRM-free Kindle file into an audiobook",
    cta: "Turn a Kindle file into an audiobook",
  },
  {
    name: "Word",
    path: "/docx-to-audiobook",
    Page: DocxPage,
    meta: docxMeta,
    h1: "Turn a Word document into an audiobook",
    cta: "Turn a Word document into an audiobook",
  },
  {
    name: "Text",
    path: "/text-to-audiobook",
    Page: TextPage,
    meta: textMeta,
    h1: "Turn text or an article into audio",
    cta: "Turn text into audio",
  },
  {
    name: "Listen to PDFs",
    path: "/listen-to-pdfs",
    Page: ListenToPdfsPage,
    meta: listenMeta,
    h1: "Listen to your PDFs",
    cta: "Listen to a PDF",
  },
  {
    name: "Read along",
    path: "/read-along-audiobook",
    Page: ReadAlongPage,
    meta: readAlongMeta,
    h1: "Read along while you listen",
    cta: "Make a read-along audiobook",
  },
  {
    name: "Clone voice",
    path: "/clone-your-voice-audiobook",
    Page: CloneVoicePage,
    meta: cloneMeta,
    h1: "Clone your voice for your audiobooks",
    cta: "Clone a voice and make an audiobook",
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

  it.each(LANDINGS)(
    "$name has metadata on sonalit.io and FAQPage JSON-LD matching its visible questions",
    ({ Page, path, meta }) => {
      expect(meta.alternates?.canonical).toBe(path);
      expect((meta.openGraph as { url?: string }).url).toBe(`${SITE_URL}${path}`);
      expect(meta.description).toBeTruthy();

      const { container } = render(<Page />);
      const scripts = container.querySelectorAll(
        'script[type="application/ld+json"]'
      );
      expect(scripts).toHaveLength(1);
      const data = JSON.parse(scripts[0]?.textContent ?? "{}");
      expect(data["@type"]).toBe("FAQPage");
      expect(data.url).toBe(`${SITE_URL}${path}`);
      const asked = (data.mainEntity as Array<{ name: string }>).map(
        (q) => q.name
      );
      const visible = headings(container, "dt");
      expect(asked).toEqual(visible);
      expect(asked.length).toBeGreaterThanOrEqual(3);
    }
  );

  it.each(LANDINGS)(
    "$name links to other intent pages and has a how-it-works, formats, and FAQ section",
    ({ Page, path }) => {
      const { container } = render(<Page />);
      const h2s = headings(container, "h2");
      expect(h2s).toContain("How it works");
      expect(h2s).toContain("Supported formats");
      expect(h2s).toContain("Questions");
      expect(h2s).toContain("More ways to listen");
      const internal = Array.from(container.querySelectorAll("a"))
        .map((a) => a.getAttribute("href") ?? "")
        .filter((href) => href.startsWith("/") && href !== "/");
      const others = internal.filter((href) => href !== path);
      expect(new Set(others).size).toBeGreaterThanOrEqual(3);
      for (const href of others) {
        expect(PUBLIC_PATHS).toContain(href);
      }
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

  it("every public path has a landing page with its own H1, title, and description", () => {
    const h1s = new Set<string>();
    const titles = new Set<string>();
    const descriptions = new Set<string>();
    for (const { Page, path, h1, meta } of LANDINGS) {
      expect(PUBLIC_PATHS).toContain(path);
      expect(meta.title).toBeTruthy();
      expect(meta.description).toBeTruthy();
      h1s.add(h1);
      titles.add(String(meta.title));
      descriptions.add(String(meta.description));
      expect(headings(render(<Page />).container, "h1")).toEqual([h1]);
      cleanup();
    }
    expect(h1s.size).toBe(LANDINGS.length);
    expect(titles.size).toBe(LANDINGS.length);
    expect(descriptions.size).toBe(LANDINGS.length);
  });
});

describe("public footer", () => {
  it("links About, Pricing, Terms, Privacy, Refunds, Contact, and the three landing pages", () => {
    render(<PublicFooter />);
    const hrefs = screen
      .getAllByRole("link")
      .map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual([
      "/about",
      "/pricing",
      "/terms",
      "/privacy",
      "/refund",
      "/contact",
      "/pdf-to-audiobook",
      "/epub-to-audiobook",
      "/kindle-to-audiobook",
    ]);
  });
});
