import type { NextRequest } from "next/server";
import { z } from "zod";
import { exchangeCode, rotateRefresh } from "@/lib/auth/companion";
import { companionError, jsonBody, reply } from "@/lib/auth/companion-http";

const grant = z.discriminatedUnion("grantType", [
  z.object({
    grantType: z.literal("authorization_code"), code: z.string(), clientId: z.string(),
    redirectUri: z.string(), verifier: z.string(), state: z.string(),
  }).strict(),
  z.object({ grantType: z.literal("refresh_token"), refreshToken: z.string() }).strict(),
]);

export async function POST(request: NextRequest) {
  try {
    const input = grant.safeParse(await jsonBody(request));
    if (!input.success) return reply({ error: "Invalid grant." }, 400);
    const result = input.data.grantType === "authorization_code"
      ? await exchangeCode(input.data)
      : await rotateRefresh(input.data.refreshToken);
    return result ? reply(result) : reply({ error: "Connect to Sonalit." }, 401);
  } catch (error) {
    return companionError(error);
  }
}
