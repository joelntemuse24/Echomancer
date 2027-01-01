import Link from "next/link";

/**
 * Subtle footer for the public pages only (home, pricing, about, privacy,
 * and the format landing pages). App and player pages keep their own chrome
 * and never render this.
 */
const LINKS = [
  { href: "/about", label: "About" },
  { href: "/pricing", label: "Pricing" },
  { href: "/terms", label: "Terms" },
  { href: "/privacy", label: "Privacy" },
  { href: "/refund", label: "Refunds" },
  { href: "/contact", label: "Contact" },
  { href: "/pdf-to-audiobook", label: "PDF to audiobook" },
  { href: "/epub-to-audiobook", label: "EPUB to audiobook" },
  { href: "/kindle-to-audiobook", label: "Kindle to audiobook" },
] as const;

export function PublicFooter() {
  return (
    <footer className="mt-auto border-t border-border font-sans">
      <nav
        aria-label="Site"
        className="mx-auto flex w-full max-w-5xl flex-wrap items-center gap-x-3 px-6 py-3 md:px-10"
      >
        {LINKS.map((link) => (
          <Link
            key={link.href}
            href={link.href}
            className="inline-flex min-h-11 min-w-11 items-center justify-center px-1.5 text-xs text-muted-foreground underline-offset-4 transition-colors hover:text-foreground hover:underline"
          >
            {link.label}
          </Link>
        ))}
      </nav>
    </footer>
  );
}
