import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { SonalitHomeCorner } from "@/components/sonalit-logo";
import { getViewerIdentity } from "@/lib/auth/identity";
import { READER_NAME } from "@/lib/reader/name";

export const metadata: Metadata = {
  title: "Signed in — Sonalit",
  robots: { index: false },
};

export default async function CompanionReturnPage() {
  const viewer = await getViewerIdentity();
  if (!viewer.signedIn) redirect("/sign-in?next=/sign-in/companion-return");

  return (
    <main className="relative min-h-screen px-8 py-24 text-foreground">
      <SonalitHomeCorner />
      <div className="mx-auto max-w-sm space-y-8 font-sans">
        <h1 className="font-serif text-5xl font-light tracking-tight">Signed in</h1>
        <p>Return to the {READER_NAME} sign-in window to review the connection. You can close this tab.</p>
      </div>
    </main>
  );
}
