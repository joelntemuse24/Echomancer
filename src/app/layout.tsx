import type { Metadata, Viewport } from "next";
import { Cormorant_Garamond, Inter } from "next/font/google";
import { Toaster } from "sonner";
import { AUTH_HINT_BOOT } from "@/lib/auth/auth-hint";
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

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  // The page is already responsive; letting a control scale to 1500px on tap
  // makes a button look broken on iOS.
  maximumScale: 1,
  themeColor: "#0a0a0a",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning className="dark">
      <body
        className={`${cormorantGaramond.variable} ${inter.variable} antialiased min-h-screen bg-background font-serif`}
      >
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
        <script dangerouslySetInnerHTML={{ __html: AUTH_HINT_BOOT }} />
      </body>
    </html>
  );
}
