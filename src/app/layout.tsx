import type { Metadata } from "next";
import { cookies } from "next/headers";
import { Cormorant_Garamond, Inter } from "next/font/google";
import { Toaster } from "sonner";
import { AUTH_HINT_BOOT, AUTH_HINT_COOKIE, NAME_HINT_COOKIE, authHintFromCookiePair } from "@/lib/auth/auth-hint";
import { AuthHintProvider } from "@/components/auth-hint-provider";
import { NavigationWarmup } from "@/components/navigation-warmup";
import { PlaybackProvider } from "@/components/playback-provider";
import { ThemeProvider } from "@/components/theme-provider";
import "./globals.css";

const cormorantGaramond = Cormorant_Garamond({
  variable: "--font-cormorant-garamond",
  subsets: ["latin"],
  weight: ["300", "400", "500", "600", "700"],
  style: ["normal", "italic"],
});

// Next 16.4.3+ encodes Google's extensionless /l/font?kit= URLs. On 16.1.6
// a response that contains `&` fails the Vercel build. The families stay.
const inter = Inter({
  variable: "--font-inter",
  subsets: ["latin"],
  weight: ["300", "400", "500", "600", "700"],
});

export const metadata: Metadata = {
  title: "Echomancer — document to audiobook",
  description:
    "Upload a book or paste text. Turn it into an audiobook.",
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const jar = await cookies();
  const hint = authHintFromCookiePair(
    jar.get(AUTH_HINT_COOKIE)?.value,
    jar.get(NAME_HINT_COOKIE)?.value
  );
  return (
    <html
      lang="en"
      suppressHydrationWarning
      className="dark"
      data-auth={hint.auth === "unknown" ? undefined : hint.auth}
      data-name={hint.name ? "1" : undefined}
    >
      <body
        className={`${cormorantGaramond.variable} ${inter.variable} antialiased min-h-screen bg-background font-serif`}
      >
        <script dangerouslySetInnerHTML={{ __html: AUTH_HINT_BOOT }} />
        <AuthHintProvider name={hint.name}>
          <ThemeProvider
            attribute="class"
            defaultTheme="dark"
            enableSystem={false}
            disableTransitionOnChange={false}
          >
            <NavigationWarmup />
            <PlaybackProvider>{children}</PlaybackProvider>
            <Toaster position="bottom-right" />
          </ThemeProvider>
        </AuthHintProvider>
      </body>
    </html>
  );
}
