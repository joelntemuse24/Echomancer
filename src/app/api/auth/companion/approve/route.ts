import type { NextRequest } from "next/server";
import { z } from "zod";
import { issueCode, validateClient } from "@/lib/auth/companion";
import { accountOwner, companionError, jsonBody, reply } from "@/lib/auth/companion-http";
import { getReadingVoice } from "@/lib/reader/voice";

const approval = z.object({
  userId: z.string(), clientId: z.string(), redirectUri: z.string(),
  challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  state: z.string().regex(/^[A-Za-z0-9_-]+$/),
}).strict();

export async function POST(request: NextRequest) {
  try {
    const userId = await accountOwner(request);
    const input = approval.safeParse(await jsonBody(request));
    if (!input.success || !validateClient(input.data.clientId, input.data.redirectUri)) {
      return reply({ error: "Invalid connection request." }, 400);
    }
    if (input.data.userId !== userId) return reply({ error: "Account changed. Reload and try again." }, 409);
    if (!(await getReadingVoice(userId))) return reply({ error: "Confirm a reading voice first." }, 409);
    const code = await issueCode(input.data);
    const callback = new URL(input.data.redirectUri);
    callback.searchParams.set("code", code);
    callback.searchParams.set("state", input.data.state);
    return reply({ redirectUrl: callback.href });
  } catch (error) {
    return companionError(error);
  }
}
