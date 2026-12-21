import { beforeEach, describe, expect, it } from "vitest";
import { execute, queryOne } from "@/lib/turso";
import { ensureBillingSchema } from "@/lib/billing/store";
import { buildFrozenScript, persistFrozenScript } from "@/lib/tts/frozen-script";
import { listJobSections } from "@/lib/tts/studio-sections";
import {
  UPLOAD_ID_A,
  buildRequest,
  resetDatabase,
  routeParams,
  seedJob,
  seedUpload,
} from "@/test/harness";
import { GET, PUT } from "./route";

const JOB = "studio-book-0001";
const OWNER = "user_" + "d".repeat(32);
const OTHER = "user_" + "e".repeat(32);
const TEXT = [
  "Chapter 1",
  `"The road is closed," said Mara.`,
  `Hale asked, "Then we wait?"`,
  "Chapter 2",
  "The lamp stayed lit.",
].join("\n\n");

async function seedOwner(plan: "standard" | "premium") {
  await execute(
    `INSERT INTO users (id, google_sub, email, name, email_verified, plan_id, plan_renews_at)
     VALUES (?, ?, ?, ?, 1, ?, ?)`,
    [OWNER, `sub-${OWNER}`, "owner@example.com", "Owner", plan, Math.floor(Date.now() / 1000) + 86400]
  );
  await execute(
    `INSERT INTO users (id, google_sub, email, name, email_verified, plan_id, plan_renews_at)
     VALUES (?, ?, ?, ?, 1, ?, ?)`,
    [OTHER, `sub-${OTHER}`, "other@example.com", "Other", "premium", Math.floor(Date.now() / 1000) + 86400]
  );
}

async function seedBook() {
  const pdfPath = await seedUpload({
    id: UPLOAD_ID_A,
    userId: OWNER,
    text: TEXT,
  });
  await seedJob({
    id: JOB,
    userId: OWNER,
    pdfStoragePath: pdfPath,
    jobKind: "takehome",
    status: "ready",
    catalogVoiceId: "drew",
    segments: [
      { index: 0, status: "ready", path: `audiobooks/${JOB}/sections/0000.mp3` },
      { index: 1, status: "ready", path: `audiobooks/${JOB}/sections/0001.mp3` },
    ],
    totalSections: 2,
  });
  const built = buildFrozenScript({ rawText: TEXT, maxChars: 400 });
  await persistFrozenScript(JOB, { speakable: TEXT, sections: built.sections });
}

beforeEach(async () => {
  await resetDatabase();
  await ensureBillingSchema();
});

describe("GET /api/jobs/[id]/studio", () => {
  it("returns chapters to the owner and 404 to anyone else", async () => {
    await seedOwner("standard");
    await seedBook();
    const ok = await GET(
      await buildRequest(`/api/jobs/${JOB}/studio`, { userId: OWNER }),
      routeParams({ id: JOB })
    );
    expect(ok.status).toBe(200);
    const body = await ok.json();
    expect(body.entitled).toBe(false);
    expect(body.chapters.length).toBeGreaterThan(0);
    expect(body.speakers).toEqual(expect.arrayContaining(["Mara"]));
    expect(body.speakerStats?.Mara?.lines).toBeGreaterThan(0);
    expect(Array.isArray(body.suggestions)).toBe(true);
    expect(body.sections[0]?.audioUrl).toBe(
      `/api/storage/audiobooks/${JOB}/sections/0000.mp3`
    );

    const hidden = await GET(
      await buildRequest(`/api/jobs/${JOB}/studio`, { userId: OTHER }),
      routeParams({ id: JOB })
    );
    expect(hidden.status).toBe(404);
  });

  it("returns the stored WAV section path instead of a hardcoded mp3 URL", async () => {
    await seedOwner("premium");
    const pdfPath = await seedUpload({
      id: UPLOAD_ID_A,
      userId: OWNER,
      text: TEXT,
    });
    await seedJob({
      id: JOB,
      userId: OWNER,
      pdfStoragePath: pdfPath,
      jobKind: "takehome",
      status: "ready",
      catalogVoiceId: "drew",
      segments: [
        { index: 0, status: "ready", path: `audiobooks/${JOB}/sections/0000.wav` },
        { index: 1, status: "ready", path: `audiobooks/${JOB}/sections/0001.wav` },
      ],
      totalSections: 2,
    });
    const built = buildFrozenScript({ rawText: TEXT, maxChars: 400 });
    await persistFrozenScript(JOB, { speakable: TEXT, sections: built.sections });
    const ok = await GET(
      await buildRequest(`/api/jobs/${JOB}/studio`, { userId: OWNER }),
      routeParams({ id: JOB })
    );
    expect(ok.status).toBe(200);
    const body = await ok.json();
    expect(body.sections[0]?.audioUrl).toBe(
      `/api/storage/audiobooks/${JOB}/sections/0000.wav`
    );
  });
});

describe("PUT /api/jobs/[id]/studio", () => {
  it("refuses a Standard plan and previews a Premium chapter recast", async () => {
    await seedOwner("standard");
    await seedBook();
    const denied = await PUT(
      await buildRequest(`/api/jobs/${JOB}/studio`, {
        method: "PUT",
        userId: OWNER,
        body: { preview: true, scope: "chapter", chapterIndex: 0, voiceId: "heart" },
      }),
      routeParams({ id: JOB })
    );
    expect(denied.status).toBe(402);

    await execute(
      `UPDATE users SET plan_id = 'premium', plan_renews_at = ? WHERE id = ?`,
      [Math.floor(Date.now() / 1000) + 86400, OWNER]
    );
    const preview = await PUT(
      await buildRequest(`/api/jobs/${JOB}/studio`, {
        method: "PUT",
        userId: OWNER,
        body: { preview: true, scope: "chapter", chapterIndex: 0, voiceId: "heart" },
      }),
      routeParams({ id: JOB })
    );
    expect(preview.status).toBe(200);
    const body = await preview.json();
    expect(body.preview).toBe(true);
    expect(body.label).toMatch(/Will re-render \d+ sections?/);
    expect(body.rerenderCount).toBeGreaterThan(0);
  });

  it("stores a section pause without rewriting untouched sections", async () => {
    await seedOwner("premium");
    await seedBook();
    const saved = await PUT(
      await buildRequest(`/api/jobs/${JOB}/studio`, {
        method: "PUT",
        userId: OWNER,
        body: { scope: "section", sectionIndex: 0, preDelayMs: 1200 },
      }),
      routeParams({ id: JOB })
    );
    expect(saved.status).toBe(200);
    const rows = await listJobSections(JOB);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.sectionIndex).toBe(0);
    expect(rows[0]?.preDelayMs).toBe(1200);
  });

  it("refuses to requeue a book that is still processing", async () => {
    await seedOwner("premium");
    await seedBook();
    await execute(`UPDATE jobs SET status = 'processing' WHERE id = ?`, [JOB]);
    const saved = await PUT(
      await buildRequest(`/api/jobs/${JOB}/studio`, {
        method: "PUT",
        userId: OWNER,
        body: { scope: "chapter", chapterIndex: 0, voiceId: "heart" },
      }),
      routeParams({ id: JOB })
    );
    expect(saved.status).toBe(409);
    const job = await queryOne<{ status: string }>(`SELECT status FROM jobs WHERE id = ?`, [JOB]);
    expect(job?.status).toBe("processing");
  });

  it("remasters a delay and volume edit without re-rendering when speed stays 1", async () => {
    await seedOwner("premium");
    await seedBook();
    const saved = await PUT(
      await buildRequest(`/api/jobs/${JOB}/studio`, {
        method: "PUT",
        userId: OWNER,
        body: {
          scope: "section",
          sectionIndex: 0,
          preDelayMs: 500,
          speed: 1,
          volumeDb: -1,
        },
      }),
      routeParams({ id: JOB })
    );
    expect(saved.status).toBe(200);
    const body = await saved.json();
    expect(body.rerenderCount).toBe(0);
    const job = await queryOne<{ status: string }>(`SELECT status FROM jobs WHERE id = ?`, [JOB]);
    expect(job?.status).toBe("ready");
    const rows = await listJobSections(JOB);
    expect(rows[0]?.preDelayMs).toBe(500);
    expect(rows[0]?.volumeDb).toBe(-1);
  });
});
