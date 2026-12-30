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
 * Stacked lockup: symbol centred above the wordmark, matching
 * `sonalit-stacked-lockup.svg` proportions (symbol content ≈0.60em wide at
 * a 64-unit wordmark size, ≈0.18em gap, letter-spacing −0.065em).
 * The wordmark is live text in EB Garamond Regular (400).
 */
export function SonalitStackedLockup({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex flex-col items-center font-serif font-normal leading-none",
        className
      )}
    >
      <SonalitSymbol className="h-[0.64em] w-[0.64em]" />
      <span style={{ letterSpacing: "-0.065em" }} className="mt-[0.12em]">
        Sonalit
      </span>
    </span>
  );
}

/**
 * Corner home button fixed to the top-left of the viewport.
 * 16px left inset and centred in a 64px top band, matching the dashboard
 * chrome header (`px-4`, sticky `h-16`) so the symbol does not jump between
 * pages. Fixed (not absolute) because some pages centre their `<main>`
 * column (`mx-auto max-w-*`), which would offset an absolute anchor.
 */
export function SonalitHomeCorner() {
  return <SonalitHomeLink className="fixed left-4 top-4 z-50" />;
}

/** Corner home button shown on every page except the homepage. */
export function SonalitHomeLink({ className }: { className?: string }) {
  return (
    <Link
      href="/"
      aria-label="Sonalit home"
      className={cn(
        "inline-flex text-foreground transition-opacity hover:opacity-70",
        className
      )}
    >
      <SonalitSymbol className="h-8 w-8" />
    </Link>
  );
}
