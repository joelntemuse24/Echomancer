import Link from "next/link";
import { cn } from "@/lib/utils";

/**
 * The Speaking Page symbol: an open book with two copper sound ripples.
 * Geometry from `speaking-page-symbol.svg` (viewBox 3 -2 70 70).
 * The book follows `currentColor` so it reads on the dark theme (#f5f5f5)
 * and inverts on a light background; the ripples stay copper #D97757.
 */
export function SonalitSymbol({ className }: { className?: string }) {
  return (
    <svg
      viewBox="3 -2 70 70"
      fill="none"
      aria-hidden="true"
      focusable="false"
      className={className}
    >
      <g
        strokeWidth="2.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path
          stroke="currentColor"
          d="M38 35C29 27.5 18 25 5 25v27c13-1 24 2 33 9 9-7 20-10 33-9V25c-13 0-24 2.5-33 10zm0 0v26"
        />
        <path
          stroke="#D97757"
          d="M28 19q10-10 20 0M21 12q17-17 34 0"
        />
      </g>
    </svg>
  );
}

/**
 * Stacked lockup: symbol centred above the wordmark.
 * The wordmark is live text in Cormorant Garamond Light (300), as the
 * pre-#535 `Wordmark` rendered it: letter-spacing −0.03em at weight 300.
 */
export function SonalitStackedLockup({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex flex-col items-center font-serif font-light leading-none",
        className
      )}
    >
      <SonalitSymbol className="h-[0.64em] w-[0.64em]" />
      <span
        style={{ letterSpacing: "-0.03em", fontWeight: 300 }}
        className="mt-[0.12em] tracking-tight"
      >
        Sonalit
      </span>
    </span>
  );
}

/**
 * Corner home button fixed to the top-left of the viewport: 16px from the
 * left edge, centred in a 64px top band. Fixed (not absolute or in-flow)
 * because pages centre their content (`mx-auto max-w-*` / `container`),
 * which would otherwise offset the symbol by the column's inset at wide
 * viewports. The dashboard renders this inside its sticky `h-16` header,
 * so the symbol stays in the header band without covering page content.
 */
export function SonalitHomeCorner() {
  return <SonalitHomeLink className="fixed left-4 top-4 z-50" />;
}

/** The home symbol link itself; placement is the caller's (see Corner). */
export function SonalitHomeLink({ className }: { className?: string }) {
  return (
    <Link
      href="/"
      aria-label="Sonalit home"
      className={cn(
        // The 32px symbol sits in a 44px hit area: the negative margin keeps
        // the glyph at the same place the 16px corner inset puts it.
        "-m-1.5 inline-flex p-1.5 text-foreground transition-opacity hover:opacity-70",
        className
      )}
    >
      <SonalitSymbol className="h-8 w-8" />
    </Link>
  );
}
