import { SessionRequiredError } from "@/lib/auth/guard";
import { AppError } from "@/lib/errors";
import { queryOne } from "@/lib/turso";
import { getClonedVoiceForUser } from "@/lib/turso/cloned-voices";
import { DEFAULT_VOICE_ID, listCatalogVoices } from "@/lib/tts/catalog";
import { clonedVoiceToCatalog, cloneRowIdFromCatalogId } from "@/lib/tts/fish-clone";
import { heartReady } from "@/lib/tts/heart-voice";
import { omnivoiceConfigured } from "@/lib/tts/providers/omnivoice-config";
import { ensureTtsJobColumns } from "@/lib/tts/schema-migrate";
import { coercePlainCatalogVoiceId, isBaselineStockCatalogId } from "@/lib/tts/standard-voice";

type Preference = { reading_voice_id: string | null };

function stockId(id: string): string {
  const mapped = coercePlainCatalogVoiceId(id, { heart: heartReady() });
  if (!isBaselineStockCatalogId(mapped)) {
    throw new AppError("INVALID_VOICE", "Unknown reading voice.", 400);
  }
  return mapped;
}

function preference(row: Preference | null): string | null {
  if (!row) throw new SessionRequiredError();
  const id = row.reading_voice_id;
  // Keep an unavailable clone selected so settings can offer an explicit change.
  return id === null || cloneRowIdFromCatalogId(id) ? id : stockId(id);
}

export async function getReadingVoice(userId: string) {
  await ensureTtsJobColumns();
  return preference(await queryOne<Preference>(
    "SELECT reading_voice_id FROM users WHERE id = ?", [userId]
  ));
}

async function ownedClone(userId: string, cloneId: string) {
  const clone = await getClonedVoiceForUser(userId, cloneId);
  if (!clone) {
    throw new AppError("VOICE_NOT_FOUND", "Choose another voice in voice settings.", 404, {
      settingsUrl: "/dashboard/voice",
    });
  }
  return clone;
}

export async function saveReadingVoice(userId: string, id: string, onlyIfUnset = false) {
  await ensureTtsJobColumns();
  const cloneId = cloneRowIdFromCatalogId(id);
  if (cloneId) await ownedClone(userId, cloneId);
  const voice = cloneId ? id : stockId(id);
  // Decide the winner and return it in the same statement across browser visits.
  return preference(await queryOne<Preference>(
    `UPDATE users SET reading_voice_id = CASE WHEN ? THEN COALESCE(reading_voice_id, ?) ELSE ? END
     WHERE id = ? RETURNING reading_voice_id`,
    [Number(onlyIfUnset), voice, voice, userId]
  ));
}

/** Resolve once on the synthesis worker and pin this result for the entire read. */
export async function resolveReadingVoice(userId: string) {
  const id = (await getReadingVoice(userId)) ?? DEFAULT_VOICE_ID;
  return resolvePinnedReadingVoice(userId, id);
}

/** No preference lookup or retirement remapping once a read has started. */
export async function resolvePinnedReadingVoice(userId: string, id: string) {
  const cloneId = cloneRowIdFromCatalogId(id);
  if (cloneId) {
    const clone = await ownedClone(userId, cloneId);
    if (omnivoiceConfigured() && clone.sample_storage_path) {
      return { voice: clonedVoiceToCatalog(clone), providerPin: "omnivoice" as const };
    }
  } else {
    const voice = (await listCatalogVoices()).find((item) => item.id === id);
    if (voice) return { voice, providerPin: null };
  }
  throw new AppError("VOICE_UNAVAILABLE", "This reading voice is unavailable. Check voice settings.", 503, {
    settingsUrl: "/dashboard/voice",
  });
}
