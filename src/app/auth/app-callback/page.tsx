import type { Metadata } from "next";
import Link from "next/link";
import { AppCallbackClient } from "@/components/app-callback-client";
import { Wordmark } from "@/components/wordmark";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Sign in — Echomancer",
  robots: { index: false },
  referrer: "no-referrer",
};

type SearchParams = Promise<{ code?: string }>;

export default async function AppCallbackPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const params = await searchParams;
  const code = typeof params.code === "string" ? params.code : "";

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
        <AppCallbackClient code={code} />
      </div>
    </main>
  );
}
