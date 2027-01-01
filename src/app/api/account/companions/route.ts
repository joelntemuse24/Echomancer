import type { NextRequest } from "next/server";
import { z } from "zod";
import { listCompanions, revokeCompanion } from "@/lib/auth/companion";
import { accountOwner, companionError, jsonBody, reply } from "@/lib/auth/companion-http";

export async function GET(request: NextRequest) {
  try {
    const userId = await accountOwner(request);
    return reply({ clients: await listCompanions(userId) });
  } catch (error) {
    return companionError(error);
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const userId = await accountOwner(request);
    const input = z.object({ familyId: z.string().min(1) }).strict().safeParse(await jsonBody(request));
    if (!input.success) return reply({ error: "Choose a connected device." }, 400);
    await revokeCompanion(userId, input.data.familyId);
    return reply(null, 204);
  } catch (error) {
    return companionError(error);
  }
}
