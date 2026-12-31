import { redirect } from "next/navigation";
import { VOICES_HREF } from "@/lib/nav/routes";

/**
 * `/dashboard` is not a screen: Voices is. Checkout sends a new subscriber
 * here with `?upgraded=1`, so that flag rides along instead of being dropped
 * by the redirect.
 */
export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ upgraded?: string }>;
}) {
  const { upgraded } = await searchParams;
  redirect(upgraded ? `${VOICES_HREF}?upgraded=${encodeURIComponent(upgraded)}` : VOICES_HREF);
}
