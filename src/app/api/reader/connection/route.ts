import { authenticateCompanion, revokeCompanion } from "@/lib/auth/companion";
import { companionError, reply } from "@/lib/auth/companion-http";

export async function DELETE(request: Request) {
  try {
    const client = await authenticateCompanion(request);
    if (!client) return reply({ error: "Connect to Sonalit." }, 401);
    await revokeCompanion(client.userId, client.familyId);
    return reply(null, 204);
  } catch (error) {
    return companionError(error);
  }
}
