import type { Metadata } from "next";
import Link from "next/link";
import { AppReturnTrigger } from "@/components/app-return-trigger";
import { Wordmark } from "@/components/wordmark";
import { isValidCode } from "@/lib/auth/app-handoff-format";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Sign in — Echomancer",
  robots: { index: false },
  referrer: "no-referrer",
};

type SearchParams = Promise<{ code?: string }>;

export default async function AppReturnPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const params = await searchParams;
  const code = typeof params.code === "string" ? params.code : "";
  const valid = isValidCode(code);
  const deepLink = valid
    ? `echomancer://auth/callback?code=${encodeURIComponent(code)}`
    : null;

  return (
    <main className="min-h-screen px-8 py-24 font-serif text-foreground">
      <div className="mx-auto max-w-sm space-y-12 font-sans">
        <p>
          <Link href="/" aria-label="Echomancer" className="text-foreground hover:opacity-70">
            <Wordmark size="mark" />
          </Link>
        </p>
        <h1
          className="font-serif text-5xl tracking-tight"
          style={{ fontWeight: 300 }}
        >
          Sign in
        </h1>
        {deepLink ? (
          <AppReturnTrigger deepLink={deepLink} />
        ) : (
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">
              This sign-in link is incomplete. Return to the app and try again.
            </p>
            <Link
              href="/sign-in"
              className="text-sm text-foreground underline underline-offset-4"
            >
              Sign in
            </Link>
          </div>
        )}
      </div>
    </main>
  );
}
