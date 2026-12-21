import { beforeEach, describe, expect, it } from "vitest";
import { query } from "@/lib/turso";
import { resetDatabase } from "@/test/harness";
import { ensureTtsJobColumns } from "@/lib/tts/schema-migrate";
import {
  JOB_SECTIONS_BY_JOB_SQL,
  JOB_TAKES_BY_SECTION_SQL,
  insertSectionTake,
  listJobSections,
  listSectionTakes,
  upsertJobSection,
} from "@/lib/tts/studio-sections";
import { PRONUNCIATION_LIST_SQL, upsertPronunciationEntry } from "@/lib/tts/pronunciation-dict";
import { USER_TAKEHOME_JOBS_SQL } from "@/lib/tts/studio-requeue";

async function plan(sql: string, args: Array<string | number>): Promise<string> {
  const rows = await query<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, args);
  return rows.map((row) => String(row.detail ?? "")).join("\n");
}

describe("studio normalized storage", () => {
  beforeEach(async () => {
    await resetDatabase();
    await ensureTtsJobColumns();
  });

  it("creates the Studio tables", async () => {
    const rows = await query<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN
       ('job_sections', 'job_section_takes', 'pronunciation_entries', 'job_studio_state')`
    );
    expect(rows.map((row) => row.name).sort()).toEqual([
      "job_section_takes",
      "job_sections",
      "job_studio_state",
      "pronunciation_entries",
    ]);
  });

  it("reads sections, takes, and pronunciation through indexes", async () => {
    const sections = await plan(JOB_SECTIONS_BY_JOB_SQL, ["book"]);
    expect(sections).not.toMatch(/\bSCAN job_sections\b/);
    expect(sections).toMatch(/SEARCH|USING INDEX/);

    const takes = await plan(JOB_TAKES_BY_SECTION_SQL, ["book", 0]);
    expect(takes).not.toMatch(/\bSCAN job_section_takes\b/);
    expect(takes).toMatch(/SEARCH|USING INDEX/);

    const dict = await plan(PRONUNCIATION_LIST_SQL, ["user_a", "book"]);
    expect(dict).not.toMatch(/\bSCAN pronunciation_entries\b/);
    expect(dict).toMatch(/SEARCH|USING INDEX/);

    const books = await plan(USER_TAKEHOME_JOBS_SQL, ["user_a"]);
    expect(books).not.toMatch(/\bSCAN jobs\b/);
    expect(books).toMatch(/SEARCH|USING INDEX/);
  });

  it("stores a section override and a take without touching segments_json", async () => {
    await upsertJobSection("book", 2, { preDelayMs: 800, speed: 0.9, volumeDb: -2 });
    const rows = await listJobSections("book");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.preDelayMs).toBe(800);
    expect(rows[0]?.speed).toBe(0.9);

    const take = await insertSectionTake({
      jobId: "book",
      sectionIndex: 2,
      storageKey: "audiobooks/book/takes/0002/a.mp3",
      voiceId: "drew",
      selected: true,
    });
    const listed = await listSectionTakes("book", 2);
    expect(listed[0]?.id).toBe(take.id);
    expect(listed[0]?.selected).toBe(true);
  });

  it("keeps a user-wide pronunciation row with an empty job id", async () => {
    const entry = await upsertPronunciationEntry({
      userId: "user_a",
      phrase: "Siobhan",
      spoken: "Shivawn",
    });
    expect(entry.jobId).toBeNull();
  });
});
