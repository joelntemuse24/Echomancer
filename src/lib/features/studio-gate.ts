import { NextResponse } from "next/server";
import { isStudioEnabled } from "@/lib/features/studio";

/** Studio-only APIs answer 404 while the feature is off. */
export function studioUnavailableResponse(): NextResponse | null {
  if (isStudioEnabled()) return null;
  return NextResponse.json({ error: "Not found" }, { status: 404 });
}
