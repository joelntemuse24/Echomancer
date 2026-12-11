import type { Metadata } from "next";
import { StudioPanel } from "@/components/studio-panel";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  robots: { index: false, follow: false },
  title: "Studio",
};

/**
 * Studio, for one book. The panel owns loading and saving; the page only
 * carries the route so a book's Studio is a real address that survives a
 * reload and can be linked to.
 */
export default async function StudioPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return <StudioPanel jobId={id} />;
}
