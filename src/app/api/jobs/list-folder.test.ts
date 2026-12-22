/**
 * Library folder pages must come from the server. A folder whose titles sit
 * behind the newest page of the whole library cannot be reconstructed by
 * filtering that first page on the client.
 */

import { beforeEach, describe, expect, it } from "vitest";
import { execute } from "@/lib/turso";
import {
  UPLOAD_ID_A,
  USER_A,
  USER_B,
  buildRequest,
  resetDatabase,
  seedJob,
  seedUpload,
} from "@/test/harness";

const FOLDER_A = "aaaaaaaa-0000-4000-8000-0000000000a1";
const FOLDER_B = "bbbbbbbb-0000-4000-8000-0000000000b1";
const OLD_FOLDER_JOB = "cccccccc-0000-4000-8000-0000000000c1";

beforeEach(async () => {
  await resetDatabase();
});

async function seedFolder(id: string, userId: string, name: string) {
  await execute(
    `INSERT INTO library_folders (id, user_id, name) VALUES (?, ?, ?)`,
    [id, userId, name]
  );
}

async function seedTitledJob(opts: {
  id: string;
  userId: string;
  pdfStoragePath: string;
  title: string;
  createdAt: number;
  folderId?: string | null;
}) {
  await seedJob({
    id: opts.id,
    userId: opts.userId,
    pdfStoragePath: opts.pdfStoragePath,
    status: "ready",
  });
  await execute(
    `UPDATE jobs SET book_title = ?, created_at = ?, library_folder_id = ? WHERE id = ?`,
    [opts.title, opts.createdAt, opts.folderId ?? null, opts.id]
  );
}

describe("GET /api/jobs folderId", () => {
  it("pages titles inside one folder and leaves the default list unfiltered", async () => {
    const pdfPath = await seedUpload({
      id: UPLOAD_ID_A,
      userId: USER_A,
      text: "Chapter one. ".repeat(8),
    });
    await seedFolder(FOLDER_A, USER_A, "Older reading");
    await seedTitledJob({
      id: OLD_FOLDER_JOB,
      userId: USER_A,
      pdfStoragePath: pdfPath,
      title: "Breakneck",
      createdAt: 1,
      folderId: FOLDER_A,
    });
    for (let i = 0; i < 21; i += 1) {
      await seedTitledJob({
        id: `dddddddd-0000-4000-8000-${String(i).padStart(12, "0")}`,
        userId: USER_A,
        pdfStoragePath: pdfPath,
        title: `Newer ${i}`,
        createdAt: 100 + i,
      });
    }
    await seedTitledJob({
      id: "eeeeeeee-0000-4000-8000-0000000000e1",
      userId: USER_A,
      pdfStoragePath: pdfPath,
      title: "Folder neighbour",
      createdAt: 50,
      folderId: FOLDER_A,
    });

    const { GET } = await import("./route");
    const newest = await GET(await buildRequest("/api/jobs?limit=20", { userId: USER_A }));
    expect(newest.status).toBe(200);
    const newestBody = await newest.json();
    expect(newestBody.jobs.map((job: { id: string }) => job.id)).not.toContain(OLD_FOLDER_JOB);
    expect(newestBody.pagination.total).toBe(23);

    const folderPage = await GET(
      await buildRequest(`/api/jobs?folderId=${FOLDER_A}&limit=1`, { userId: USER_A })
    );
    expect(folderPage.status).toBe(200);
    const folderBody = await folderPage.json();
    expect(folderBody.jobs).toHaveLength(1);
    expect(folderBody.jobs[0].book_title).toBe("Folder neighbour");
    expect(folderBody.pagination).toMatchObject({ page: 1, limit: 1, total: 2, totalPages: 2 });

    const older = await GET(
      await buildRequest(`/api/jobs?folderId=${FOLDER_A}&limit=1&page=2`, { userId: USER_A })
    );
    const olderBody = await older.json();
    expect(olderBody.jobs).toHaveLength(1);
    expect(olderBody.jobs[0].id).toBe(OLD_FOLDER_JOB);
    expect(olderBody.jobs[0].book_title).toBe("Breakneck");

    const unfiled = await GET(
      await buildRequest("/api/jobs?folderId=unfiled&limit=20", { userId: USER_A })
    );
    const unfiledBody = await unfiled.json();
    expect(unfiledBody.pagination.total).toBe(21);
    expect(unfiledBody.jobs.every((job: { book_title: string }) => job.book_title.startsWith("Newer"))).toBe(true);

    const unfiledOlder = await GET(
      await buildRequest("/api/jobs?folderId=unfiled&limit=20&page=2", { userId: USER_A })
    );
    const unfiledOlderBody = await unfiledOlder.json();
    expect(unfiledOlderBody.jobs).toHaveLength(1);
    expect(unfiledOlderBody.jobs[0].book_title.startsWith("Newer")).toBe(true);
    expect(unfiledOlderBody.pagination).toMatchObject({ page: 2, total: 21, totalPages: 2 });
  });

  it("excludes a deleted title from a folder page and its total", async () => {
    const pdfPath = await seedUpload({
      id: UPLOAD_ID_A,
      userId: USER_A,
      text: "Chapter one. ".repeat(8),
    });
    await seedFolder(FOLDER_A, USER_A, "Older reading");
    await seedTitledJob({
      id: OLD_FOLDER_JOB,
      userId: USER_A,
      pdfStoragePath: pdfPath,
      title: "Breakneck",
      createdAt: 1,
      folderId: FOLDER_A,
    });
    await seedTitledJob({
      id: "eeeeeeee-0000-4000-8000-0000000000e1",
      userId: USER_A,
      pdfStoragePath: pdfPath,
      title: "Folder neighbour",
      createdAt: 50,
      folderId: FOLDER_A,
    });
    await execute(`UPDATE jobs SET deleted_at = 1 WHERE id = ?`, [OLD_FOLDER_JOB]);

    const { GET } = await import("./route");
    const folderPage = await GET(
      await buildRequest(`/api/jobs?folderId=${FOLDER_A}`, { userId: USER_A })
    );
    expect(folderPage.status).toBe(200);
    const body = await folderPage.json();
    expect(body.jobs.map((job: { id: string }) => job.id)).toEqual([
      "eeeeeeee-0000-4000-8000-0000000000e1",
    ]);
    expect(body.pagination.total).toBe(1);
  });

  it("hides another user's folder and rejects a malformed folder id", async () => {
    const pdfPath = await seedUpload({
      id: UPLOAD_ID_A,
      userId: USER_A,
      text: "Chapter one. ".repeat(8),
    });
    await seedFolder(FOLDER_A, USER_A, "Mine");
    await seedFolder(FOLDER_B, USER_B, "Theirs");
    await seedTitledJob({
      id: OLD_FOLDER_JOB,
      userId: USER_A,
      pdfStoragePath: pdfPath,
      title: "Breakneck",
      createdAt: 1,
      folderId: FOLDER_A,
    });

    const { GET } = await import("./route");
    const stolen = await GET(
      await buildRequest(`/api/jobs?folderId=${FOLDER_A}`, { userId: USER_B })
    );
    expect(stolen.status).toBe(404);

    const otherFolder = await GET(
      await buildRequest(`/api/jobs?folderId=${FOLDER_B}`, { userId: USER_A })
    );
    expect(otherFolder.status).toBe(404);

    const invalid = await GET(
      await buildRequest("/api/jobs?folderId=not-a-folder", { userId: USER_A })
    );
    expect(invalid.status).toBe(400);

    const mine = await GET(
      await buildRequest(`/api/jobs?folderId=${FOLDER_A}`, { userId: USER_A })
    );
    expect(mine.status).toBe(200);
    expect((await mine.json()).jobs.map((job: { id: string }) => job.id)).toEqual([OLD_FOLDER_JOB]);
  });
});
