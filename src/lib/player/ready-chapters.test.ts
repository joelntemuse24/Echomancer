import { beforeEach, describe, expect, it } from "vitest";
import { uploadFile } from "@/lib/storage";
import { resetDatabase, USER_A, seedJob, seedUpload, buildRequest, routeParams } from "@/test/harness";
import { execute } from "@/lib/turso";
import { chaptersForReadyJob, overlayConsistentWithStored } from "@/lib/player/ready-chapters";
import { writeChapterOverlay } from "@/lib/tts/chapter-overlay";
import { PLAYBACK_CHAPTERS_NAME, SECTION_STARTS_NAME } from "@/lib/tts/frozen-script";

const JOB_ID = "bbbbbbbb-0000-4000-8000-0000000000c1";

beforeEach(async () => {
  await resetDatabase();
});

describe("overlayConsistentWithStored", () => {
  it("refuses a one-chapter overlay and a list that dropped a chapter prefix", () => {
    expect(overlayConsistentWithStored([{ title: "The Monkey's Paw" }], [{ title: "I." }, { title: "II." }])).toBe(
      false
    );
    expect(
      overlayConsistentWithStored(
        [{ title: "Introduction" }, { title: "Background" }, { title: "Results" }],
        [{ title: "I." }, { title: "II." }, { title: "III." }]
      )
    ).toBe(false);
    expect(
      overlayConsistentWithStored(
        [
          { title: "CHAPTER I. Down the Rabbit-Hole" },
          { title: "CHAPTER II. The Pool of Tears" },
          { title: "The Rabbit Sends in a Little Bill" },
          { title: "CHAPTER IV. The Rabbit Sends in a Little Bill" },
        ],
        [
          { title: "CHAPTER I. Down the Rabbit-Hole" },
          { title: "CHAPTER II. The Pool of Tears" },
          { title: "CHAPTER III. The Rabbit Sends in a Little Bill" },
          { title: "CHAPTER IV. The Rabbit Sends in a Little Bill" },
        ]
      )
    ).toBe(false);
  });
});

describe("chaptersForReadyJob", () => {
  it("times an untimed ready list from section starts instead of serving fractions", async () => {
    const pdfPath = await seedUpload({
      id: "88888888-8888-4888-8888-888888888888",
      userId: USER_A,
      text: "I.\n\nThe first part of the story continues for a while.\n\nII.\n\nThe second part follows.",
    });
    await seedJob({
      id: JOB_ID,
      userId: USER_A,
      pdfStoragePath: pdfPath,
      status: "ready",
      audioStoragePath: `audiobooks/${JOB_ID}/full.mp3`,
      ttsProvider: "drew",
      catalogVoiceId: "drew",
      model: "kokoro/drew",
    });
    await uploadFile(
      `audiobooks/${JOB_ID}`,
      PLAYBACK_CHAPTERS_NAME,
      Buffer.from(
        JSON.stringify({
          chapters: [
            { index: 0, title: "I.", startFraction: 0, charStart: 0 },
            { index: 1, title: "II.", startFraction: 0.5, charStart: 50 },
          ],
        })
      ),
      "application/json"
    );
    await uploadFile(
      `audiobooks/${JOB_ID}`,
      SECTION_STARTS_NAME,
      Buffer.from(JSON.stringify({ sectionStarts: [0, 600], totalSeconds: 1200 })),
      "application/json"
    );
    await uploadFile(
      `audiobooks/${JOB_ID}`,
      "sections.json",
      Buffer.from(
        JSON.stringify([
          {
            index: 0,
            text: "I.\n\nThe first part of the story continues for a while.",
            chapterIndex: 0,
            chapterTitle: "I.",
            charStart: 0,
            charEnd: 50,
          },
          {
            index: 1,
            text: "II.\n\nThe second part follows.",
            chapterIndex: 1,
            chapterTitle: "II.",
            charStart: 50,
            charEnd: 90,
          },
        ])
      ),
      "application/json"
    );

    const chapters = await chaptersForReadyJob({
      id: JOB_ID,
      status: "ready",
      job_kind: "takehome",
      audio_storage_path: `audiobooks/${JOB_ID}/full.mp3`,
      duration_seconds: 1200,
    });
    expect(chapters.map((chapter) => chapter.title)).toEqual(["I.", "II."]);
    expect(chapters.every((chapter) => typeof chapter.startSeconds === "number")).toBe(true);
    expect(chapters[1]!.startSeconds).toBeGreaterThan(100);

    await execute("UPDATE jobs SET duration_seconds = ? WHERE id = ?", [1200, JOB_ID]);
    const { GET } = await import("@/app/api/jobs/[id]/route");
    const response = await GET(
      await buildRequest(`/api/jobs/${JOB_ID}`, { userId: USER_A }),
      routeParams({ id: JOB_ID })
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.job.chapters.map((chapter: { title: string }) => chapter.title)).toEqual(["I.", "II."]);
    expect(
      body.job.chapters.every((chapter: { startSeconds?: number }) => typeof chapter.startSeconds === "number")
    ).toBe(true);
    expect(body.job.chapters[1].startSeconds).toBeGreaterThan(100);
  });

  it("does not let a one-chapter overlay replace the stored list", async () => {
    const pdfPath = await seedUpload({
      id: "99999999-9999-4999-8999-999999999999",
      userId: USER_A,
      text: "I.\n\nStory.",
    });
    await seedJob({
      id: JOB_ID,
      userId: USER_A,
      pdfStoragePath: pdfPath,
      status: "ready",
      audioStoragePath: `audiobooks/${JOB_ID}/full.mp3`,
      ttsProvider: "drew",
      catalogVoiceId: "drew",
      model: "kokoro/drew",
    });
    await uploadFile(
      `audiobooks/${JOB_ID}`,
      PLAYBACK_CHAPTERS_NAME,
      Buffer.from(
        JSON.stringify({
          chapters: [
            { index: 0, title: "I.", startFraction: 0, startSeconds: 0 },
            { index: 1, title: "II.", startFraction: 0.4, startSeconds: 400 },
            { index: 2, title: "III.", startFraction: 0.7, startSeconds: 800 },
          ],
        })
      ),
      "application/json"
    );
    await writeChapterOverlay(JOB_ID, {
      version: 1,
      source: "openrouter",
      model: "m",
      generatedAt: new Date().toISOString(),
      totalSeconds: 1200,
      chapters: [{ index: 0, title: "The Monkey's Paw", startFraction: 0, startSeconds: 5, endSeconds: 1200 }],
    });
    const chapters = await chaptersForReadyJob({
      id: JOB_ID,
      status: "ready",
      job_kind: "takehome",
      audio_storage_path: `audiobooks/${JOB_ID}/full.mp3`,
      duration_seconds: 1200,
    });
    expect(chapters.map((chapter) => chapter.title)).toEqual(["I.", "II.", "III."]);
  });
});
