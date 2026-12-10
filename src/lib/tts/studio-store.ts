/**
 * Studio assignments on a book.
 *
 * Stored as JSON on the job so a second tab, or a worker restart, reads the
 * same assignment the person set. An absent or empty value is the
 * single-voice flow.
 */

import { execute, queryOne } from "@/lib/turso";
import { ensureTtsJobColumns } from "@/lib/tts/schema-migrate";
import { getPlan } from "@/lib/billing/store";
import {
  EMPTY_ASSIGNMENT,
  isEmptyAssignment,
  type StudioAssignment,
} from "@/lib/tts/studio";

let ensured = false;

async function ensureStudioColumn(): Promise<void> {
  if (ensured) return;
  ensured = true;
  await ensureTtsJobColumns().catch(() => undefined);
  await execute(`ALTER TABLE jobs ADD COLUMN studio_json TEXT`).catch(() => undefined);
}

/** Studio is a Premium feature, so the plan decides, not the request. */
export async function studioEntitled(userId: string): Promise<boolean> {
  const plan = await getPlan(userId);
  return plan.studio;
}

export async function readStudioAssignment(jobId: string): Promise<StudioAssignment> {
  await ensureStudioColumn();
  const row = await queryOne<{ studio_json: string | null }>(
    `SELECT studio_json FROM jobs WHERE id = ?`,
    [jobId]
  ).catch(() => null);
  if (!row?.studio_json) return EMPTY_ASSIGNMENT;
  try {
    const parsed = JSON.parse(row.studio_json) as Partial<StudioAssignment>;
    return {
      byChapter: normaliseNumbers(parsed.byChapter),
      bySpeaker: normaliseStrings(parsed.bySpeaker),
    };
  } catch {
    // A corrupt value must not fail a book that could still be narrated.
    return EMPTY_ASSIGNMENT;
  }
}

export async function writeStudioAssignment(
  jobId: string,
  assignment: StudioAssignment
): Promise<void> {
  await ensureStudioColumn();
  const value = isEmptyAssignment(assignment) ? null : JSON.stringify(assignment);
  await execute(`UPDATE jobs SET studio_json = ?, updated_at = unixepoch() WHERE id = ?`, [
    value,
    jobId,
  ]);
}

function normaliseNumbers(input: unknown): Record<number, string> {
  if (!input || typeof input !== "object") return {};
  const out: Record<number, string> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    const index = Number(key);
    if (!Number.isInteger(index) || index < 0) continue;
    if (typeof value !== "string" || !value.trim()) continue;
    out[index] = value.trim();
  }
  return out;
}

function normaliseStrings(input: unknown): Record<string, string> {
  if (!input || typeof input !== "object") return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (typeof value !== "string" || !value.trim()) continue;
    out[key.trim()] = value.trim();
  }
  return out;
}
