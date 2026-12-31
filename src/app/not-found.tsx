import Link from "next/link";
import { SonalitHomeCorner } from "@/components/sonalit-logo";

/** Unmatched routes, including /terms. /privacy is a real page; terms are not. */
export default function NotFound() {
  return (
    <main className="relative min-h-screen px-8 py-24 font-sans text-foreground">
      <SonalitHomeCorner />
      <div className="mx-auto max-w-xl space-y-12">
        <h1
          className="font-serif text-5xl tracking-tight"
          style={{ fontWeight: 300 }}
        >
          This page is not here.
        </h1>
        <p>
          <Link
            href="/"
            className="-mx-1.5 inline-flex min-h-11 min-w-11 items-center justify-center px-1.5 text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            Home
          </Link>
        </p>
      </div>
    </main>
  );
}
