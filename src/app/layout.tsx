import type { Metadata, Viewport } from "next";
import { Cormorant_Garamond, Inter } from "next/font/google";
import { Toaster } from "sonner";
import { AUTH_HINT_BOOT } from "@/lib/auth/auth-hint";
import { OG_IMAGE, SITE_URL } from "@/lib/seo";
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
  metadataBase: new URL(SITE_URL),
  title: "Sonalit — document to audiobook",
  description:
    "Upload a PDF, EPUB, Word, text, or DRM-free Kindle document and turn it into a natural-sounding audiobook. Start listening while the rest is made.",
  alternates: { canonical: "/" },
  openGraph: {
    title: "Sonalit — document to audiobook",
    description:
      "Upload a PDF, EPUB, Word, text, or DRM-free Kindle document and turn it into a natural-sounding audiobook. Start listening while the rest is made.",
    url: SITE_URL,
    siteName: "Sonalit",
    type: "website",
    images: [OG_IMAGE],
  },
  twitter: {
    card: "summary_large_image",
    title: "Sonalit — document to audiobook",
    description:
      "Upload a PDF, EPUB, Word, text, or DRM-free Kindle document and turn it into a natural-sounding audiobook. Start listening while the rest is made.",
    images: [OG_IMAGE.url],
  },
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
