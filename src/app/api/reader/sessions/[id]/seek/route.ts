import type { NextRequest } from "next/server";
import { readSentence } from "@/lib/reader/sessions";

export const maxDuration = 300;

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  return readSentence(request, (await context.params).id);
}
