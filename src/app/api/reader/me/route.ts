import { authenticateCompanion } from "@/lib/auth/companion";
import { companionError, reply } from "@/lib/auth/companion-http";
import { getPlan, monthlyUsage } from "@/lib/billing/store";
import { getReadingVoice } from "@/lib/reader/voice";
import { DEFAULT_VOICE_ID, getCatalogVoice } from "@/lib/tts/catalog";
import { cloneRowIdFromCatalogId } from "@/lib/tts/fish-clone";
import { getClonedVoiceForUser } from "@/lib/turso/cloned-voices";

// The web host knows the clone title, but only the worker knows engine availability.
async function voiceName(userId: string) {
  const id = (await getReadingVoice(userId)) ?? DEFAULT_VOICE_ID;
  const clone = cloneRowIdFromCatalogId(id);
  if (clone) return (await getClonedVoiceForUser(userId, clone))?.title;
  return (await getCatalogVoice(id))?.displayName;
}

export async function GET(request: Request) {
  try {
    const client = await authenticateCompanion(request);
    if (!client) return reply({ error: "Connect to Sonalit." }, 401);
    const { userId } = client;
    const [voice, plan, usage] = await Promise.all([voiceName(userId), getPlan(userId), monthlyUsage(userId)]);
    if (!voice) return reply({ error: "Choose another reading voice.", settingsUrl: "/dashboard/voice" }, 409);
    const usedHours = usage.hours + (usage.reservedHours ?? 0);
    const remainingHours = plan.monthlyHours === null ? null : Math.max(0, plan.monthlyHours - usedHours);
    return reply({ voice, remainingHours });
  } catch (error) {
    return companionError(error);
  }
}
