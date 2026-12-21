import { beforeEach, describe, expect, it } from "vitest";
import JSZip from "jszip";
import { execute, queryOne } from "@/lib/turso";
import { ensureBillingSchema } from "@/lib/billing/store";
import { buildFrozenScript, persistFrozenScript } from "@/lib/tts/frozen-script";
import { uploadFile } from "@/lib/storage";
import { insertSectionTake } from "@/lib/tts/studio-sections";
import { POST as regeneratePost } from "@/app/api/jobs/[id]/sections/[index]/regenerate/route";
import { GET as takesGet } from "@/app/api/jobs/[id]/sections/[index]/takes/route";
import { POST as bookPronunciationPost } from "@/app/api/jobs/[id]/pronunciation/route";
import { GET as exportGet } from "@/app/api/jobs/[id]/export/route";
import { POST as musicPost } from "@/app/api/jobs/[id]/studio/music/route";
import {
  UPLOAD_ID_A,
  buildRequest,
  fakeMp3,
  resetDatabase,
  routeParams,
  seedJob,
  seedUpload,
} from "@/test/harness";

const JOB = "studio-book-0002";
const OWNER = "user_" + "a".repeat(32);
const TEXT = "Siobhan walked to the quay. The lamp stayed lit.";

async function seedPremiumBook() {
  await execute(
    `INSERT INTO users (id, google_sub, email, name, email_verified, plan_id, plan_renews_at)
     VALUES (?, ?, ?, ?, 1, 'premium', ?)`,
    [OWNER, `sub-${OWNER}`, "owner@example.com", "Owner", Math.floor(Date.now() / 1000) + 86400]
  );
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
    segments: [{ index: 0, status: "ready", path: `audiobooks/${JOB}/sections/0000.mp3` }],
    totalSections: 1,
  });
  const built = buildFrozenScript({ rawText: TEXT, maxChars: 400 });
  await persistFrozenScript(JOB, { speakable: TEXT, sections: built.sections });
  await uploadFile(`audiobooks/${JOB}/sections`, "0000.mp3", fakeMp3(), "audio/mpeg");
}

beforeEach(async () => {
  await resetDatabase();
  await ensureBillingSchema();
  await seedPremiumBook();
});

describe("section regenerate and takes", () => {
  it("requeues only the named section", async () => {
    const response = await regeneratePost(
      await buildRequest(`/api/jobs/${JOB}/sections/0/regenerate`, {
        method: "POST",
        userId: OWNER,
        body: { speed: 0.9 },
      }),
      routeParams({ id: JOB, index: "0" })
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.requeued).toBe(1);
  });

  it("refuses to regenerate while the book is still processing", async () => {
    await execute(`UPDATE jobs SET status = 'processing', processing_lease_token = 'lease-1' WHERE id = ?`, [
      JOB,
    ]);
    const response = await regeneratePost(
      await buildRequest(`/api/jobs/${JOB}/sections/0/regenerate`, {
        method: "POST",
        userId: OWNER,
        body: { speed: 0.9 },
      }),
      routeParams({ id: JOB, index: "0" })
    );
    expect(response.status).toBe(409);
    const job = await queryOne<{ status: string; processing_lease_token: string | null }>(
      `SELECT status, processing_lease_token FROM jobs WHERE id = ?`,
      [JOB]
    );
    expect(job?.status).toBe("processing");
    expect(job?.processing_lease_token).toBe("lease-1");
  });

  it("lists a stored take for the owner", async () => {
    await insertSectionTake({
      jobId: JOB,
      sectionIndex: 0,
      storageKey: `audiobooks/${JOB}/takes/0000/one.mp3`,
      voiceId: "drew",
    });
    const response = await takesGet(
      await buildRequest(`/api/jobs/${JOB}/sections/0/takes`, { userId: OWNER }),
      routeParams({ id: JOB, index: "0" })
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.takes).toHaveLength(1);
  });
});

describe("pronunciation dictionary", () => {
  it("saves a book entry and reports the sections that contain the phrase", async () => {
    const response = await bookPronunciationPost(
      await buildRequest(`/api/jobs/${JOB}/pronunciation`, {
        method: "POST",
        userId: OWNER,
        body: { phrase: "Siobhan", spoken: "Shivawn" },
      }),
      routeParams({ id: JOB })
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.entry.phrase).toBe("Siobhan");
    expect(body.rerenderCount).toBeGreaterThan(0);
  });
});

describe("export and music bed", () => {
  it("exports SRT from stored section text", async () => {
    const response = await exportGet(
      await buildRequest(`/api/jobs/${JOB}/export?format=srt`, { userId: OWNER }),
      routeParams({ id: JOB })
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain("Siobhan walked");
  });

  it("does not mix a stored full book a second time", async () => {
    const stored = fakeMp3(4096, 7);
    await uploadFile(`audiobooks/${JOB}`, "full.mp3", stored, "audio/mpeg");
    await execute(`UPDATE jobs SET audio_storage_path = ? WHERE id = ?`, [
      `audiobooks/${JOB}/full.mp3`,
      JOB,
    ]);
    const { writeStudioState } = await import("@/lib/tts/studio-sections");
    await writeStudioState(JOB, {
      musicEnabled: true,
      musicStorageKey: `audiobooks/${JOB}/studio-bed.audio`,
    });
    await uploadFile(`audiobooks/${JOB}`, "studio-bed.audio", fakeMp3(2048, 3), "audio/mpeg");
    const response = await exportGet(
      await buildRequest(`/api/jobs/${JOB}/export?format=mp3&pack=file`, { userId: OWNER }),
      routeParams({ id: JOB })
    );
    expect(response.status).toBe(200);
    const bytes = Buffer.from(await response.arrayBuffer());
    expect(bytes.equals(stored)).toBe(true);
  });

  it("keeps the MP3 when a single-file export also asks for SRT", async () => {
    await uploadFile(`audiobooks/${JOB}`, "full.mp3", fakeMp3(), "audio/mpeg");
    await execute(`UPDATE jobs SET audio_storage_path = ? WHERE id = ?`, [
      `audiobooks/${JOB}/full.mp3`,
      JOB,
    ]);
    const response = await exportGet(
      await buildRequest(`/api/jobs/${JOB}/export?format=mp3&pack=file&srt=1`, {
        userId: OWNER,
      }),
      routeParams({ id: JOB })
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/zip");
    const bytes = Buffer.from(await response.arrayBuffer());
    expect(bytes.subarray(0, 2).toString("ascii")).toBe("PK");
    const zip = await JSZip.loadAsync(bytes);
    const names = Object.keys(zip.files);
    expect(names.some((name) => name.endsWith(".mp3"))).toBe(true);
    const srtName = names.find((name) => name.endsWith(".srt"));
    expect(srtName).toBeTruthy();
    expect(await zip.file(srtName!)!.async("string")).toContain("Siobhan walked");
  });

  it("clears the stored full book when music settings change", async () => {
    await execute(
      `UPDATE jobs SET audio_storage_path = ?, download_ready_at = unixepoch() WHERE id = ?`,
      [`audiobooks/${JOB}/full.mp3`, JOB]
    );
    const response = await musicPost(
      await buildRequest(`/api/jobs/${JOB}/studio/music`, {
        method: "POST",
        userId: OWNER,
        body: { enabled: true, volumeDb: -18 },
      }),
      routeParams({ id: JOB })
    );
    expect(response.status).toBe(200);
    const job = await queryOne<{ audio_storage_path: string | null; download_ready_at: number | null }>(
      `SELECT audio_storage_path, download_ready_at FROM jobs WHERE id = ?`,
      [JOB]
    );
    expect(job?.audio_storage_path).toBeNull();
    expect(job?.download_ready_at).toBeNull();
  });

  it("rejects a non-audio music upload", async () => {
    const response = await musicPost(
      await buildRequest(`/api/jobs/${JOB}/studio/music`, {
        method: "POST",
        userId: OWNER,
        rawBody: Buffer.from("not audio"),
        headers: { "content-type": "application/octet-stream" },
      }),
      routeParams({ id: JOB })
    );
    expect(response.status).toBe(400);
  });
});
