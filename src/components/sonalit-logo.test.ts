import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The corner home symbol sits at the same viewport position on every
 * non-home page: `fixed left-4 top-4` (x=16, y=16), never inside a centred
 * page container, which pushed it ~200px from the left at wide widths.
 * The homepage keeps its stacked lockup and gains no corner symbol.
 */
describe("sonalit corner home placement", () => {
  const logo = readFileSync("src/components/sonalit-logo.tsx", "utf8");
  const chrome = readFileSync("src/app/dashboard/chrome.tsx", "utf8");
  const landing = readFileSync("src/components/landing-page.tsx", "utf8");
  const pricing = readFileSync("src/app/pricing/page.tsx", "utf8");

  it("fixes the corner at 16px, 16px with the home label and link", () => {
    expect(logo).toContain('className="fixed left-4 top-4 z-50"');
    expect(logo).toContain('aria-label="Sonalit home"');
    expect(logo).toContain('href="/"');
  });

  it("renders the fixed corner in the dashboard chrome, not the in-flow link", () => {
    expect(chrome).toContain("<SonalitHomeCorner />");
    expect(chrome).not.toContain("SonalitHomeLink");
    // The in-flow symbol left the header flex; the right-hand nav stays put.
    expect(chrome).toContain("justify-end");
    expect(chrome).not.toContain("justify-between");
  });

  it("keeps the same corner on pricing", () => {
    expect(pricing).toContain("<SonalitHomeCorner />");
  });

  it("leaves the homepage with only its stacked lockup", () => {
    expect(landing).toContain("SonalitStackedLockup");
    expect(landing).not.toContain("SonalitHomeCorner");
    expect(landing).not.toContain("Sonalit home");
  });

  it("renders the stacked wordmark as live Cormorant Garamond Light text", () => {
    // Symbol centred above the wordmark, wordmark at the pre-#535 hero size.
    expect(logo).toContain("flex-col items-center");
    expect(logo.indexOf("<SonalitSymbol")).toBeLessThan(logo.indexOf("Sonalit\n"));
    expect(landing).toContain('<SonalitStackedLockup className="text-5xl sm:text-6xl" />');
    // Pre-#535 Wordmark: font-light / weight 300, letter-spacing -0.03em.
    expect(logo).toContain("font-light");
    expect(logo).toContain("fontWeight: 300");
    expect(logo).toContain('letterSpacing: "-0.03em"');
    expect(logo).not.toContain("EB Garamond");
    expect(logo).not.toContain("font-normal");
  });
});
