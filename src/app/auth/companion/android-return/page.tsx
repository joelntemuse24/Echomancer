import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Return to Sonalit for Android",
  robots: { index: false },
  referrer: "no-referrer",
};

export default function AndroidReturn() {
  return (
    <main className="mx-auto max-w-sm space-y-4 px-6 py-24">
      <h1 className="font-serif text-3xl">Open Sonalit for Android</h1>
      <p>If the app did not open, allow supported links for Sonalit in Android settings, then start connecting again from the app.</p>
    </main>
  );
}
