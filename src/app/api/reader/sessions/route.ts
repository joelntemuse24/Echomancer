import type { NextRequest } from "next/server";
import { readSentence } from "@/lib/reader/sessions";

export const maxDuration = 300;

export function POST(request: NextRequest) {
  return readSentence(request);
}
