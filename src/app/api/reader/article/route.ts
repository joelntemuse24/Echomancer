import type { NextRequest } from "next/server";
import { z } from "zod";
import { authenticateCompanion } from "@/lib/auth/companion";
import { companionError, jsonBody, reply } from "@/lib/auth/companion-http";
import { readPublicArticle } from "@/lib/fetch-public-page";
import { PublicUrlError } from "@/lib/public-url";
import { createRateLimiter } from "@/lib/rate-limit";

const allowFetch = createRateLimiter("reader-article", 20, 60_000, { onError: "closed" });
const link = z.object({ url: z.string() }).strict();
const responseHeaders = {
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
  "Content-Type": "text/plain; charset=utf-8",
};
const TEXT_CHUNK_CHARS = 64 * 1024;

export const maxDuration = 60;

export async function POST(request: NextRequest) {
  try {
    const client = await authenticateCompanion(request);
    if (!client) return reply({ error: "Connect to Sonalit." }, 401);
    const input = link.safeParse(await jsonBody(request));
    if (!input.success) return reply({ error: "Share one public link." }, 400);
    if (!(await allowFetch(client.userId))) return reply({ error: "Try again shortly." }, 429);
    const text = await readPublicArticle(input.data.url, request.signal);
    // Stream the extracted text instead of serializing a potentially large JSON body.
    // Pull one bounded UTF-8 chunk at a time, keeping surrogate pairs together.
    const encoder = new TextEncoder();
    let offset = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= text.length) {
          controller.close();
          return;
        }
        let end = Math.min(offset + TEXT_CHUNK_CHARS, text.length);
        if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end -= 1;
        controller.enqueue(encoder.encode(text.slice(offset, end)));
        offset = end;
      },
    });
    return new Response(body, { headers: responseHeaders });
  } catch (error) {
    if (error instanceof PublicUrlError) return reply({ error: error.message, code: error.code }, 422);
    return companionError(error);
  }
}
