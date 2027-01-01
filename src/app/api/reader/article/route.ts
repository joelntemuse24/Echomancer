import type { NextRequest } from "next/server";
import { z } from "zod";
import { authenticateCompanion } from "@/lib/auth/companion";
import { companionError, jsonBody, reply } from "@/lib/auth/companion-http";
import { readPublicArticle } from "@/lib/fetch-public-page";
import { PublicUrlError } from "@/lib/public-url";
import { createRateLimiter } from "@/lib/rate-limit";

const allowFetch = createRateLimiter("reader-article", 20, 60_000, { onError: "closed" });
const link = z.object({ url: z.string() }).strict();

export const maxDuration = 60;

export async function POST(request: NextRequest) {
  try {
    const client = await authenticateCompanion(request);
    if (!client) return reply({ error: "Connect to Sonalit." }, 401);
    const input = link.safeParse(await jsonBody(request));
    if (!input.success) return reply({ error: "Share one public link." }, 400);
    if (!(await allowFetch(client.userId))) return reply({ error: "Try again shortly." }, 429);
    const text = await readPublicArticle(input.data.url, request.signal);
    return reply({ text });
  } catch (error) {
    if (error instanceof PublicUrlError) return reply({ error: error.message, code: error.code }, 422);
    return companionError(error);
  }
}
