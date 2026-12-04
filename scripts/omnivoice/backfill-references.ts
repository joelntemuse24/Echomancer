/**
 * Build the stored OmniVoice reference for every clone that is not deleted.
 * A row without `omnivoice_sample_wpm` is rebuilt, so this also records
 * the whole-sample pace. Do not run this from a deploy. It uses the
 * worker's faster-whisper.
 *
 *   npx tsx scripts/omnivoice/backfill-references.ts
 */

import { query } from "@/lib/turso";
import {
  ensureOmniVoiceReference,
  omnivoiceReferenceWordCount,
} from "@/lib/tts/omnivoice-reference";

async function main(): Promise<void> {
  const rows = await query<{ id: string; fish_voice_id: string }>(
    `SELECT id, fish_voice_id FROM cloned_voices WHERE deleted_at IS NULL`
  );
  console.info(`[omnivoice-ref] ${rows.length} clone(s)`);
  for (const row of rows) {
    try {
      const prepared = await ensureOmniVoiceReference({
        catalogVoiceId: `clone:${row.id}`,
        voiceId: row.fish_voice_id,
      });
      console.info(
        `[omnivoice-ref] ${row.id} wpm=${prepared.wpm ?? "na"} words=${omnivoiceReferenceWordCount(prepared.transcript)} speed=${prepared.speed.toFixed(2)}`
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[omnivoice-ref] ${row.id} failed: ${message}`);
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
