import type { Metadata } from "next";
import { DashboardChrome } from "./chrome";

/** App, auth, and player pages stay out of search results. */
export const metadata: Metadata = {
  title: "Sonalit",
  robots: { index: false, follow: false },
};

export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return <DashboardChrome>{children}</DashboardChrome>;
}
