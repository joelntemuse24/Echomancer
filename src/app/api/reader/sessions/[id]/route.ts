import type { NextRequest } from "next/server";
import { stopReading } from "@/lib/reader/sessions";

export async function DELETE(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  return stopReading(request, (await context.params).id);
}
