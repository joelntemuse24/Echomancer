/**
 * Which mastering graph a stored book uses. Arthur is gentle loudnorm
 * only; every other catalog voice keeps the podcast chain.
 */

import { queryOne } from "@/lib/turso";
import {
  masterChainForCatalogVoice,
  parseMasterChain,
  type MasterChain,
} from "@/lib/tts/mastering";

export async function masterChainForJob(
  jobId: string | null | undefined,
  catalogVoiceId?: string | null
): Promise<MasterChain> {
  // A caller that already loaded the job must not lose Arthur to a failed lookup.
  if (catalogVoiceId !== undefined) {
    return masterChainForCatalogVoice(catalogVoiceId);
  }
  if (!jobId) return "podcast";
  try {
    const row = await queryOne<{ catalog_voice_id: string | null }>(
      `SELECT catalog_voice_id FROM jobs WHERE id = ?`,
      [jobId]
    );
    return masterChainForCatalogVoice(row?.catalog_voice_id);
  } catch {
    // Finalize tests and a missing jobs table keep the podcast chain.
    return "podcast";
  }
}

export function masterChainFromPayload(
  payloadChain: unknown,
  fallback: MasterChain
): MasterChain {
  if (payloadChain === "arthur" || payloadChain === "s2" || payloadChain === "podcast") {
    return parseMasterChain(payloadChain);
  }
  return fallback;
}
