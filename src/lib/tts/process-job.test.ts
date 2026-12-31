/**
 * Worker lease behaviour.
 *
 * The failure this guards against is silent and expensive: two invocations
 * synthesizing the same section, double-billing OpenRouter and racing on
 * `segments_json`. The previous implementation reclaimed any job that had been
 * `processing` for 75 seconds, which cannot distinguish a hung worker from a
 * slow one — so every section slower than the timeout was generated twice.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  UPLOAD_ID_A,
  USER_A,
  USER_B,
  createFakeProvider,
  fakeMp3,
  jobRow,
  resetDatabase,
  seedJob,
  seedUpload,
} from "@/test/harness";
import { execute, query } from "@/lib/turso";

const JOB_ID = "cccccccc-0000-4000-8000-000000000001";

async function seedTakehomeJob(text = "A sentence. ".repeat(300)) {
  const pdfPath = await seedUpload({
    id: UPLOAD_ID_A,
    userId: USER_A,
    text,
  });
  await seedJob({ id: JOB_ID, userId: USER_A, pdfStoragePath: pdfPath });
}

async function useProvider(
  respond?: Parameters<typeof createFakeProvider>[0]
) {
  const providers = await import("@/lib/tts/providers");
  const fake = createFakeProvider(respond);
  vi.spyOn(providers, "resolveStockAdapter").mockReturnValue(fake);
  return fake;
}

beforeEach(async () => {
  vi.restoreAllMocks();
  await resetDatabase();
  process.env.TTS_SECTIONS_PER_TICK = "2";
  delete process.env.TTS_TAKEHOME_FANOUT;
  delete process.env.TTS_EDGE_GOOGLE_SECTION_CONCURRENCY;
});

describe("claimTakehomeLease", () => {
  it("grants the lease to exactly one of two racing workers", async () => {
    await seedTakehomeJob();
    const { claimTakehomeLease } = await import("@/lib/tts/process-job");

    const first = await claimTakehomeLease(JOB_ID);
    const second = await claimTakehomeLease(JOB_ID);

    expect(first).toBeTruthy();
    expect(second).toBeNull();
    expect((await jobRow(JOB_ID))?.processing_lease_token).toBe(first);
  });

  it("refuses to reclaim a lease that is still alive, however long the section takes", async () => {
    await seedTakehomeJob();
    const { claimTakehomeLease } = await import("@/lib/tts/process-job");

    const held = await claimTakehomeLease(JOB_ID, 90);
    expect(held).toBeTruthy();

    // Simulate a worker that has been synthesizing one slow section for ten
    // minutes but is still heartbeating: the lease has not expired.
    await execute(
      `UPDATE jobs SET processing_started_at = unixepoch() - 600,
        lease_expires_at = unixepoch() + 60 WHERE id = ?`,
      [JOB_ID]
    );

    expect(await claimTakehomeLease(JOB_ID)).toBeNull();
  });

  it("reclaims a lease that expired because the worker died", async () => {
    await seedTakehomeJob();
    const { claimTakehomeLease } = await import("@/lib/tts/process-job");

    const abandoned = await claimTakehomeLease(JOB_ID, 90);
    await execute(
      `UPDATE jobs SET lease_expires_at = unixepoch() - 1 WHERE id = ?`,
      [JOB_ID]
    );

    const reclaimed = await claimTakehomeLease(JOB_ID);
    expect(reclaimed).toBeTruthy();
    expect(reclaimed).not.toBe(abandoned);
  });
});

describe("processTakehomeTick", () => {
  /**
   * The Andrew migration contract, executed end to end: a stored book whose
   * row still says `standard` / `edge` / `en-US-AndrewNeural` must render,
   * publish and finish on Edge. It must not be re-routed to Drew, and must
   * not be failed for naming a narrator the picker no longer lists.
   */
  it("finishes a stored Andrew book on Edge and never routes it to Drew", async () => {
    const pdfPath = await seedUpload({
      id: UPLOAD_ID_A,
      userId: USER_A,
      text: "The lamps were lit along the quay. ".repeat(120),
    });
    await seedJob({
      id: JOB_ID,
      userId: USER_A,
      pdfStoragePath: pdfPath,
      ttsProvider: "edge",
      providerVoiceId: "en-US-AndrewNeural",
      catalogVoiceId: "standard",
      model: "edge/en-US-AndrewNeural",
    });
    const providers = await import("@/lib/tts/providers");
    const adapterSpy = vi.spyOn(providers, "resolveStockAdapter");
    const fake = createFakeProvider();
    adapterSpy.mockReturnValue(fake);
    const { processTakehomeTick } = await import("@/lib/tts/process-job");

    await processTakehomeTick(JOB_ID);

    expect(fake.calls.length).toBeGreaterThan(0);
    // Every call went through the Edge adapter, and the voice id is Andrew's.
    for (const call of adapterSpy.mock.calls) {
      expect(call[0]?.provider).toBe("edge");
      expect(call[0]?.catalogVoiceId).toBe("standard");
    }
    expect(fake.calls.every((call) => call.voiceId === "en-US-AndrewNeural")).toBe(
      true
    );
    const row = await jobRow(JOB_ID);
    // The stored row is untouched: the book keeps its own narrator identity.
    expect(row?.catalog_voice_id).toBe("standard");
    expect(row?.tts_provider).toBe("edge");
    expect(row?.provider_voice_id).toBe("en-US-AndrewNeural");
  });

  it("passes normalized fallback sections within the engine ceiling to synthesis", async () => {
    const pdfPath = await seedUpload({
      id: UPLOAD_ID_A, userId: USER_A,
      text: "Dr. Jones paid $3.50 for 2 books; ".repeat(100),
    });
    await seedJob({ id: JOB_ID, userId: USER_A, pdfStoragePath: pdfPath,
      ttsProvider: "openrouter", model: "zonos" });
    const fake = await useProvider();
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID);
    expect(fake.calls.length).toBeGreaterThan(0);
    expect(fake.calls.every((call) => call.text.length <= 350)).toBe(true);
    expect(fake.calls[0]!.text).toContain("Doctor Jones paid three dollars and fifty cents for two books;");
  });

  it("reports busy without synthesizing when another worker holds the lease", async () => {
    await seedTakehomeJob();
    const fake = await useProvider();
    const { claimTakehomeLease, processTakehomeTick } = await import(
      "@/lib/tts/process-job"
    );

    await claimTakehomeLease(JOB_ID, 90);
    const result = await processTakehomeTick(JOB_ID);

    expect(result.busy).toBe(true);
    expect(result.done).toBe(false);
    expect(fake.calls).toHaveLength(0);
  });

  it("defers without synthesizing while the upload is still extracting", async () => {
    await seedTakehomeJob();
    await execute(
      `UPDATE uploads SET status = 'extracting', char_count = 0 WHERE id = ?`,
      [UPLOAD_ID_A]
    );
    const fake = await useProvider();
    const { processTakehomeTick } = await import("@/lib/tts/process-job");

    const result = await processTakehomeTick(JOB_ID);

    expect(result.done).toBe(false);
    expect(result.busy).toBe(true);
    expect(result.deferred).toBe(true);
    expect(fake.calls).toHaveLength(0);
    const row = await jobRow(JOB_ID);
    expect(row?.status).toBe("waiting");
    expect(row?.processing_lease_token).toBeNull();

    // The upload lands; the next tick synthesizes instead of deferring.
    await execute(
      `UPDATE uploads SET status = 'ready', char_count = 4800 WHERE id = ?`,
      [UPLOAD_ID_A]
    );
    const next = await processTakehomeTick(JOB_ID);
    expect((next as { deferred?: boolean }).deferred ?? false).toBe(false);
    expect(fake.calls.length).toBeGreaterThan(0);
  });

  it("reclaims in the same wave when extract completes between the upload read and park", async () => {
    await seedTakehomeJob();
    const uploads = await import("@/lib/turso/uploads");
    const read = uploads.getUploadByStoragePath;
    vi.spyOn(uploads, "getUploadByStoragePath").mockImplementationOnce(async (path) => {
      const row = await read(path);
      return row && { ...row, status: "extracting" };
    });
    const fake = await useProvider();
    const { processTakehomeTick, takehomeWaveAfterTick } = await import("@/lib/tts/process-job");
    expect(takehomeWaveAfterTick(await processTakehomeTick(JOB_ID))).toBe("again");
    await processTakehomeTick(JOB_ID);
    expect(fake.calls.length).toBeGreaterThan(0);
  });

  it("requeues a stale extracting read when the upload is ready and the wake already ran", async () => {
    await seedTakehomeJob();
    const uploads = await import("@/lib/turso/uploads");
    const read = uploads.getUploadByStoragePath;
    let identity: unknown = null;
    const spy = vi.spyOn(uploads, "getUploadByStoragePath").mockImplementation(async (path) => {
      if (identity === null) {
        identity = path;
        const row = await read(path);
        return row && { ...row, status: "extracting" };
      }
      if (path === identity) throw new Error("transient upload read failure");
      return read(path);
    });
    const { releaseWaitingTakehomesForUpload } = await import(
      "@/lib/jobs/release-waiting-takehomes"
    );
    try {
      // The extract wake has already seen a processing row and could not
      // queue it. The tick must not park it behind that lost wake.
      await releaseWaitingTakehomesForUpload(UPLOAD_ID_A);
      const fake = await useProvider();
      const { processTakehomeTick, takehomeWaveAfterTick } = await import(
        "@/lib/tts/process-job"
      );
      expect(takehomeWaveAfterTick(await processTakehomeTick(JOB_ID))).toBe("again");
      spy.mockRestore();
      await processTakehomeTick(JOB_ID);
      expect(fake.calls.length).toBeGreaterThan(0);
    } finally {
      spy.mockRestore();
    }
  });

  it("requeues a stale extracting read when the upload failed", async () => {
    await seedTakehomeJob();
    await execute(
      `UPDATE uploads SET status = 'failed', error_message = 'damaged archive' WHERE id = ?`,
      [UPLOAD_ID_A]
    );
    const uploads = await import("@/lib/turso/uploads");
    const read = uploads.getUploadByStoragePath;
    let pathToFail: string | null = null;
    const spy = vi.spyOn(uploads, "getUploadByStoragePath").mockImplementation(async (path) => {
      if (pathToFail === null) {
        pathToFail = path;
        const row = await read(path);
        return row && { ...row, status: "extracting" };
      }
      if (path === pathToFail) throw new Error("transient upload read failure");
      return read(path);
    });
    try {
      const { processTakehomeTick, takehomeWaveAfterTick } = await import(
        "@/lib/tts/process-job"
      );
      expect(takehomeWaveAfterTick(await processTakehomeTick(JOB_ID))).toBe("again");
      spy.mockRestore();
      const next = await processTakehomeTick(JOB_ID);
      expect(next.done).toBe(true);
      const row = await jobRow(JOB_ID);
      expect(row?.status).toBe("failed");
      expect(row?.error_message).toContain("damaged archive");
    } finally {
      spy.mockRestore();
    }
  });

  it("requeues when extract settles while the tick is paused before parking", async () => {
    await seedTakehomeJob();
    const uploads = await import("@/lib/turso/uploads");
    const read = uploads.getUploadByStoragePath;
    let entered!: () => void;
    let release!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let first = true;
    const spy = vi.spyOn(uploads, "getUploadByStoragePath").mockImplementation(async (path) => {
      if (first) {
        first = false;
        const row = await read(path);
        entered();
        await gate;
        return row && { ...row, status: "extracting" };
      }
      return read(path);
    });
    try {
      const fake = await useProvider();
      const { processTakehomeTick, takehomeWaveAfterTick } = await import(
        "@/lib/tts/process-job"
      );
      const tick = processTakehomeTick(JOB_ID);
      await enteredPromise;
      await execute(
        `UPDATE uploads SET status = 'ready', char_count = 4800 WHERE id = ?`,
        [UPLOAD_ID_A]
      );
      const { releaseWaitingTakehomesForUpload } = await import(
        "@/lib/jobs/release-waiting-takehomes"
      );
      expect(await releaseWaitingTakehomesForUpload(UPLOAD_ID_A)).toEqual({
        queued: 0,
        failed: 0,
      });
      release();
      expect(takehomeWaveAfterTick(await tick)).toBe("again");
      await processTakehomeTick(JOB_ID);
      expect(fake.calls.length).toBeGreaterThan(0);
    } finally {
      release();
      spy.mockRestore();
    }
  });

  it("returns a deferred wave on the first tick instead of spinning", async () => {
    await seedTakehomeJob();
    await execute(
      `UPDATE uploads SET status = 'extracting', char_count = 0 WHERE id = ?`,
      [UPLOAD_ID_A]
    );
    const fake = await useProvider();
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((message) => {
      logs.push(String(message));
    });
    const { runTakehomeWave } = await import("@/lib/tts/process-job");

    const wave = await runTakehomeWave(JOB_ID, 60_000);

    expect(wave).toEqual({ deferred: true, changed: true });
    expect(fake.calls).toHaveLength(0);
    expect(logs.filter((line) => line.includes("waiting for extract"))).toHaveLength(1);
    expect(logs.some((line) => line.includes("tick "))).toBe(false);
    const row = await jobRow(JOB_ID);
    expect(row?.status).toBe("waiting");
    expect(row?.processing_lease_token).toBeNull();
  });

  it("is not matched by a queued-or-processing claim while parked", async () => {
    await seedTakehomeJob();
    await execute(
      `UPDATE uploads SET status = 'extracting', char_count = 0 WHERE id = ?`,
      [UPLOAD_ID_A]
    );
    const queuedPath = await seedUpload({
      id: "22222222-2222-4222-8222-222222222222",
      userId: USER_A,
      text: "Ready book. ".repeat(40),
    });
    await seedJob({
      id: "cccccccc-0000-4000-8000-000000000099",
      userId: USER_A,
      pdfStoragePath: queuedPath,
      status: "queued",
    });
    const { processTakehomeTick, listDrainableTakehomeJobs } = await import(
      "@/lib/tts/process-job"
    );
    await processTakehomeTick(JOB_ID);
    expect((await jobRow(JOB_ID))?.status).toBe("waiting");

    // A selector that only sees queued rows and expired processing leases.
    const legacyList = await query<{ id: string }>(
      `SELECT id FROM jobs
       WHERE deleted_at IS NULL
         AND job_kind = 'takehome'
         AND (
           status = 'queued'
           OR (
             status = 'processing'
             AND lease_expires_at IS NOT NULL
             AND lease_expires_at <= unixepoch()
           )
         )`
    );
    expect(legacyList.map((row) => row.id)).not.toContain(JOB_ID);
    expect(legacyList.map((row) => row.id)).toContain(
      "cccccccc-0000-4000-8000-000000000099"
    );

    const legacyClaim = await execute(
      `UPDATE jobs SET status = 'processing',
         processing_lease_token = ?,
         lease_expires_at = unixepoch() + ?,
         processing_started_at = unixepoch(),
         generation_started_at = COALESCE(generation_started_at, unixepoch()),
         updated_at = unixepoch()
       WHERE id = ? AND deleted_at IS NULL
         AND status IN ('queued', 'processing')
         AND (processing_lease_token IS NULL
              OR lease_expires_at IS NULL
              OR lease_expires_at <= unixepoch())`,
      ["legacy-token", 90, JOB_ID]
    );
    expect(legacyClaim.rowsAffected).toBe(0);
    expect((await jobRow(JOB_ID))?.status).toBe("waiting");
    expect(await listDrainableTakehomeJobs()).toContain(JOB_ID);
  });

  it("fails the job with the upload's message when the upload failed", async () => {
    await seedTakehomeJob();
    await execute(
      `UPDATE uploads SET status = 'failed',
        error_message = 'This file took too long to read. Try again.' WHERE id = ?`,
      [UPLOAD_ID_A]
    );
    const fake = await useProvider();
    const { processTakehomeTick } = await import("@/lib/tts/process-job");

    await processTakehomeTick(JOB_ID);

    expect(fake.calls).toHaveLength(0);
    const row = await jobRow(JOB_ID);
    expect(row?.status).toBe("failed");
    expect(String(row?.error_message)).toBe(
      "This file took too long to read. Try again."
    );
    expect(row?.processing_lease_token).toBeNull();
  });

  it("abandons its work instead of clobbering a successor that took the lease", async () => {
    await seedTakehomeJob();
    const { processTakehomeTick } = await import("@/lib/tts/process-job");

    // The first synthesis succeeds, but before the progress write lands another
    // worker has taken over. The losing worker must not overwrite its state.
    await useProvider(async () => {
      await execute(
        `UPDATE jobs SET processing_lease_token = 'usurper',
         lease_expires_at = unixepoch() + 90 WHERE id = ?`,
        [JOB_ID]
      );
      return { audio: fakeMp3(), contentType: "audio/mpeg" };
    });

    const result = await processTakehomeTick(JOB_ID);

    expect(result.busy).toBe(true);
    const row = await jobRow(JOB_ID);
    expect(row?.processing_lease_token).toBe("usurper");
    // Claim cursor may have moved; the losing worker must not store audio.
    expect(row?.segments_json).toBeFalsy();
  });

  it("skips sections that are already stored", async () => {
    const pdfPath = await seedUpload({
      id: UPLOAD_ID_A,
      userId: USER_A,
      text: Array.from({ length: 400 }, (_, i) => `Sentence number ${i}. `).join(
        ""
      ),
    });
    await seedJob({ id: JOB_ID, userId: USER_A, pdfStoragePath: pdfPath });

    const fake = await useProvider();
    const { processTakehomeTick } = await import("@/lib/tts/process-job");

    const first = await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });
    expect(fake.calls).toHaveLength(1);

    // Rewind the cursor as a crashed worker would have left it; the stored
    // section must be reused rather than paid for twice.
    await execute(`UPDATE jobs SET next_section_index = 0 WHERE id = ?`, [
      JOB_ID,
    ]);
    const second = await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });

    // Skip stored index 0; resume the lowest unready index (do not rebill 0).
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[0]!.text).not.toBe(fake.calls[1]!.text);
    expect(second.nextIndex).toBeGreaterThan(first.nextIndex);
  });

  it("first tick claims the full fan-out starting at 0, not only [0,1]", async () => {
    // Five chapter-sized blocks so ≥3 sections remain after packing.
    const text = ["AAAA", "BBBB", "CCCC", "DDDD", "EEEE"]
      .map((word) => `${word}. `.repeat(600))
      .join("\n\n");
    await seedTakehomeJob(text);
    process.env.TTS_TAKEHOME_FANOUT = "3";
    process.env.TTS_SECTIONS_PER_TICK = "3";

    const fake = await useProvider();
    const { processTakehomeTick } = await import("@/lib/tts/process-job");

    await processTakehomeTick(JOB_ID, { sectionsPerTick: 3 });

    const row = await jobRow(JOB_ID);
    expect(Number(row?.total_sections)).toBeGreaterThanOrEqual(5);
    expect(fake.calls).toHaveLength(3);
    const segments = JSON.parse(String(row?.segments_json || "[]")) as Array<{
      index: number;
    }>;
    expect(
      [...segments].sort((a, b) => a.index - b.index).map((s) => s.index)
    ).toEqual([0, 1, 2]);
    expect(Number(row?.next_section_index)).toBe(3);
  });

  it("returns the job to the queue when a tick throws", async () => {
    await seedTakehomeJob();
    await useProvider(() => {
      throw new Error("network unreachable");
    });
    const { processTakehomeTick } = await import("@/lib/tts/process-job");

    await processTakehomeTick(JOB_ID);
    const row = await jobRow(JOB_ID);

    // Three attempts exhausted → the job fails with a message, and no lease is
    // left behind to block a retry.
    expect(row?.status).toBe("failed");
    expect(String(row?.error_message)).toContain("network unreachable");
    expect(row?.processing_lease_token).toBeNull();
  });

  it("reuses frozen sections.json and does not re-split on later ticks", async () => {
    const original = [
      "Chapter 1",
      "The opening chapter stays frozen even if the cleaner later changes. ".repeat(40),
      "Chapter 2",
      "The second chapter is also frozen at first claim. ".repeat(40),
    ].join("\n\n");
    await seedTakehomeJob(original);
    const fake = await useProvider();
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const { frozenSectionsPath } = await import("@/lib/tts/frozen-script");
    const { downloadFile, uploadFile } = await import("@/lib/storage");

    await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });
    const frozenRaw = (await downloadFile(frozenSectionsPath(JOB_ID))).toString(
      "utf8"
    );
    const frozen = JSON.parse(frozenRaw) as Array<{ index: number; text: string }>;
    expect(frozen.length).toBeGreaterThan(1);
    const firstText = frozen[0]!.text;

    const pdfPath = String((await jobRow(JOB_ID))?.pdf_storage_path);
    await uploadFile(
      pdfPath.replace(/\/content\.txt$/, ""),
      "content.txt",
      Buffer.from(
        "THIS WOULD SPLIT DIFFERENTLY AFTER A CLEANER CHANGE. ".repeat(200),
        "utf8"
      ),
      "text/plain"
    );

    await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });
    expect(fake.calls.length).toBeGreaterThanOrEqual(2);
    expect(firstText).toContain("opening chapter stays frozen");
    expect(fake.calls[0]!.text).toContain("opening chapter stays frozen");
    expect(fake.calls[1]!.text).not.toContain("THIS WOULD SPLIT DIFFERENTLY");
    expect(fake.calls[1]!.text).toBe(frozen[1]!.text);
    expect(frozen.some((section) => section.text.includes("second chapter is also frozen"))).toBe(
      true
    );
  });

  it("requeues when a deferred sections.json upload fails, with no unhandled rejection", async () => {
    await seedTakehomeJob("A sentence of narration continues. ".repeat(400));
    await useProvider();
    const storage = await import("@/lib/storage");
    const original = storage.uploadFile;
    const upload = vi.spyOn(storage, "uploadFile").mockImplementation(async (prefix, name, data, contentType) => {
      if (name === "sections.json") throw new Error("sections upload failed");
      return original(prefix, name, data, contentType);
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const { processTakehomeTick } = await import("@/lib/tts/process-job");
      await expect(processTakehomeTick(JOB_ID, { sectionsPerTick: 2 })).rejects.toThrow(
        /sections upload failed/
      );
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      const row = await jobRow(JOB_ID);
      expect(row?.status).toBe("queued");
      expect(row?.processing_lease_token).toBeNull();
    } finally {
      process.off("unhandledRejection", onUnhandled);
      upload.mockRestore();
    }
  });

  it("keeps the good sections when one section fails, without calling it complete", async () => {
    const text = [
      "Chapter 1",
      "Successful opening narration occupies this first window. ".repeat(30),
      "Chapter 2",
      "This chapter is forced to fail at the provider. ".repeat(30),
      "Chapter 3",
      "A later chapter can still succeed after the hole. ".repeat(30),
    ].join("\n\n");
    await seedTakehomeJob(text);
    let calls = 0;
    await useProvider(async (input) => {
      calls += 1;
      if (input.text.includes("forced to fail")) {
        throw new Error("provider 500");
      }
      return { audio: fakeMp3(), contentType: "audio/mpeg" };
    });
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { sectionsPerTick: 5 });
    await processTakehomeTick(JOB_ID, { sectionsPerTick: 5 });
    const row = await jobRow(JOB_ID);
    // The audio that does exist is kept: a listener can still play the sections
    // that rendered, and nothing is deleted. ffmpeg is off in tests, so the join
    // falls back to a section zip, which is never the book's audio file.
    expect(String(row?.audio_storage_path ?? "")).not.toMatch(/sections\.zip/);
    const segments = JSON.parse(String(row?.segments_json || "[]")) as Array<{
      index: number;
      status: string;
      path?: string;
    }>;
    expect(segments.some((s) => s.status === "ready")).toBe(true);
    expect(
      segments.some((s) => s.status === "failed" || s.status === "retry")
    ).toBe(true);
    expect(calls).toBeGreaterThanOrEqual(2);

    // But a book with a hole is NOT the finished book. This used to assert the
    // opposite (`not.toBe("failed")`), which is the policy `job 75944dc9`
    // exploited: 5 of 11 sections, published `ready`, 55% of the book absent.
    // The status must say incomplete and the message must state the shortfall.
    expect(row?.status).toBe("failed");
    expect(String(row?.error_message ?? "")).toMatch(/not a complete audiobook/i);
    expect(String(row?.error_message ?? "")).not.toMatch(/could not be narrated/i);
    expect(String(row?.error_message ?? "")).not.toMatch(/Only \d+ section/i);
    const ready = segments.filter((s) => s.status === "ready").length;
    const total = Number(row?.total_sections ?? 0);
    expect(String(row?.error_message ?? "")).toContain(`${ready} of ${total}`);
  });

  it("claims six Edge sections and does not take a Fish slot", async () => {    const text = Array.from(
      { length: 8 },
      (_, i) =>
        `Chapter ${i + 1}. ${"The harbor was quiet after the rain. ".repeat(80)}`
    ).join("\n\n");
    const pdfPath = await seedUpload({
      id: UPLOAD_ID_A,
      userId: USER_A,
      text,
    });
    await seedJob({
      id: JOB_ID,
      userId: USER_A,
      pdfStoragePath: pdfPath,
      ttsProvider: "edge",
      providerVoiceId: "en-US-AndrewNeural",
      catalogVoiceId: "standard",
      model: "edge/en-US-AndrewNeural",
    });
    process.env.TTS_EDGE_GOOGLE_SECTION_CONCURRENCY = "6";
    process.env.TTS_TAKEHOME_FANOUT = "4";
    process.env.TTS_SECTIONS_PER_TICK = "8";
    const slots = await import("@/lib/tts/fish-slots");
    const slotSpy = vi.spyOn(slots, "withFishSlot");
    const fake = await useProvider();
    fake.id = "edge";
    const { processTakehomeTick } = await import("@/lib/tts/process-job");

    await processTakehomeTick(JOB_ID, { sectionsPerTick: 8 });

    expect(fake.calls).toHaveLength(6);
    expect(slotSpy).not.toHaveBeenCalled();
  });

  it("keeps a Fish job on the Fish fan-out when Edge concurrency is higher", async () => {
    const text = Array.from(
      { length: 8 },
      (_, i) =>
        `Chapter ${i + 1}. ${"The harbor was quiet after the rain. ".repeat(120)}`
    ).join("\n\n");
    const pdfPath = await seedUpload({
      id: UPLOAD_ID_A,
      userId: USER_A,
      text,
    });
    await seedJob({
      id: JOB_ID,
      userId: USER_A,
      pdfStoragePath: pdfPath,
      ttsProvider: "fish",
      providerVoiceId: "clone-ref",
      model: "s2.1-pro-free",
    });
    process.env.TTS_EDGE_GOOGLE_SECTION_CONCURRENCY = "8";
    process.env.TTS_TAKEHOME_FANOUT = "4";
    process.env.TTS_SECTIONS_PER_TICK = "8";
    const slots = await import("@/lib/tts/fish-slots");
    const slotSpy = vi.spyOn(slots, "withFishSlot");
    const fake = await useProvider();
    fake.id = "fish";
    const { processTakehomeTick } = await import("@/lib/tts/process-job");

    await processTakehomeTick(JOB_ID, { sectionsPerTick: 8 });

    expect(fake.calls).toHaveLength(4);
    expect(slotSpy).toHaveBeenCalled();
  });

  it("claims the next Edge section over a stalled one, then resumes cleanly", async () => {
    await seedJob({
      id: JOB_ID,
      userId: USER_A,
      pdfStoragePath: (
        await seedUpload({
          id: UPLOAD_ID_A,
          userId: USER_A,
          text: Array.from(
            { length: 8 },
            (_, i) =>
              `Chapter ${i + 1}. ${"The harbor was quiet after the rain. ".repeat(80)}`
          ).join("\n\n"),
        })
      ),
      ttsProvider: "edge",
      providerVoiceId: "en-US-AndrewNeural",
      catalogVoiceId: "standard",
      model: "edge/en-US-AndrewNeural",
    });

    let releaser!: () => void;
    let hung: Promise<void> | null = null;
    const finished: number[] = [];
    let readyMid: number[] = [];
    let calls = 0;
    await useProvider(async () => {
      const call = calls;
      calls += 1;
      // Claims come lowest-first: the very first synthesize call is section 0.
      if (call === 0) {
        hung = new Promise<void>((resolve) => {
          releaser = resolve;
        });
        await hung;
      }
      finished.push(call);
      return { audio: fakeMp3(), contentType: "audio/mpeg" };
    });

    // Full-book finals are assembled elsewhere; this test stops at one tick
    // of section work.
    const concat = await import("@/lib/tts/concat-audio");
    const concatSpy = vi
      .spyOn(concat, "materializeFullAudiobook")
      .mockImplementation(async (jobId, _segments, _total, opts) => {
        const path = `audiobooks/${jobId}/full.mp3`;
        await opts?.onDryUploaded?.(path);
        return path;
      });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const tick = processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });

    // Section 0 is still hung; the freed slots must have claimed and finished
    // the other sections over it before it resolves. Eight chapters pack as
    // eight sections once the opening is 1,500 characters.
    for (let i = 0; i < 800; i++) {
      const row = await jobRow(JOB_ID);
      const segments = JSON.parse(String(row?.segments_json || "[]")) as Array<{
        index: number;
        status: string;
      }>;
      readyMid = segments.filter((s) => s.status === "ready").map((s) => s.index);
      if (readyMid.includes(0) && readyMid.length < 8) break;
      if (readyMid.length >= 7 && !readyMid.includes(0)) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    // Section 0 is still hung; the other sections must be ready over it.
    expect(readyMid.filter((i) => i !== 0)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    releaser();
    const result = await tick;
    const row = await jobRow(JOB_ID);
    const segments = JSON.parse(String(row?.segments_json || "[]")) as Array<{
      index: number;
      status: string;
    }>;
    expect(segments.every((s) => s.status === "ready")).toBe(true);
    expect(result.done).toBe(true);
    expect(row?.status).toBe("ready");
    concatSpy.mockRestore();
  });

  it("does not claim more Edge sections in one tick without a deadline", async () => {
    await seedJob({
      id: JOB_ID,
      userId: USER_A,
      pdfStoragePath: (
        await seedUpload({
          id: UPLOAD_ID_A,
          userId: USER_A,
          text: Array.from(
            { length: 8 },
            (_, i) =>
              `Chapter ${i + 1}. ${"The harbor was quiet after the rain. ".repeat(80)}`
          ).join("\n\n"),
        })
      ),
      ttsProvider: "edge",
      providerVoiceId: "en-US-AndrewNeural",
      catalogVoiceId: "standard",
      model: "edge/en-US-AndrewNeural",
    });
    process.env.TTS_EDGE_GOOGLE_SECTION_CONCURRENCY = "6";
    const fake = await useProvider();
    fake.id = "edge";
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    fake.calls.length = 0;

    // No deadline → the claim budget stays at the fan-out (6 here).
    await processTakehomeTick(JOB_ID, { sectionsPerTick: 8 });

    expect(fake.calls).toHaveLength(6);
  });
});

describe("releaseExpiredTakehomeLeases", () => {
  it("requeues a job whose worker vanished", async () => {
    await seedTakehomeJob();
    const { claimTakehomeLease, releaseExpiredTakehomeLeases } = await import(
      "@/lib/tts/process-job"
    );

    await claimTakehomeLease(JOB_ID, 90);
    await execute(
      `UPDATE jobs SET lease_expires_at = unixepoch() - 5 WHERE id = ?`,
      [JOB_ID]
    );

    expect(await releaseExpiredTakehomeLeases()).toBe(1);
    const row = await jobRow(JOB_ID);
    expect(row?.status).toBe("queued");
    expect(row?.processing_lease_token).toBeNull();
  });

  it("leaves a live lease alone", async () => {
    await seedTakehomeJob();
    const { claimTakehomeLease, releaseExpiredTakehomeLeases } = await import(
      "@/lib/tts/process-job"
    );

    await claimTakehomeLease(JOB_ID, 90);
    expect(await releaseExpiredTakehomeLeases()).toBe(0);
    expect((await jobRow(JOB_ID))?.status).toBe("processing");
  });
});

describe("tickWriteHeadroomMs", () => {
  it("does not consume an entire short poll-nudge budget", async () => {
    const { tickWriteHeadroomMs } = await import("@/lib/tts/process-job");
    // Former bug: flat 8s headroom on an 8s nudge left zero time for section 0.
    expect(tickWriteHeadroomMs(8_000)).toBeLessThan(8_000);
    expect(tickWriteHeadroomMs(8_000)).toBeLessThanOrEqual(800);
    expect(tickWriteHeadroomMs(45_000)).toBe(2_000);
    expect(tickWriteHeadroomMs(240_000)).toBe(8_000);
  });
});

describe("Whole book Fish quality settings", () => {
  it("synthesizes section 0 at latency balanced and later sections at normal", async () => {
    await seedTakehomeJob(
      [
        "Abstract",
        "The dominant sequence transduction models are based on complex recurrent or convolutional neural networks that include an encoder and a decoder. ".repeat(
          30
        ),
        "1 Introduction",
        "Recurrent neural networks have been firmly established as state of the art approaches in sequence modeling and machine translation. ".repeat(
          30
        ),
      ].join("\n\n")
    );
    const fake = await useProvider();
    const { processTakehomeTick } = await import("@/lib/tts/process-job");

    await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });
    await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });

    expect(fake.calls.length).toBeGreaterThanOrEqual(2);
    expect(fake.calls[0]!.latency).toBe("balanced");
    expect(fake.calls[1]!.latency).toBe("normal");
    expect(fake.calls[0]!.chunkLength).toBe(300);
    expect(fake.calls[1]!.chunkLength).toBe(300);
    // Academic prose starts below 1.0 so section 0 is not rushed.
    expect(fake.calls[0]!.speed).toBeGreaterThanOrEqual(0.82);
    expect(fake.calls[0]!.speed).toBeLessThanOrEqual(0.88);
  });

  it("starts a clone's first section below 1.0", async () => {
    const pdfPath = await seedUpload({
      id: UPLOAD_ID_A,
      userId: USER_A,
      text: "Hello there. How are you today? Fine thanks.",
    });
    await seedJob({
      id: JOB_ID,
      userId: USER_A,
      pdfStoragePath: pdfPath,
      catalogVoiceId: "clone:96a74157-aaaa-4bbb-8ccc-ddddeeeeffff",
    });
    const fake = await useProvider();
    const { processTakehomeTick } = await import("@/lib/tts/process-job");

    await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });

    expect(fake.calls.length).toBeGreaterThanOrEqual(1);
    expect(fake.calls[0]!.speed).toBeGreaterThanOrEqual(0.82);
    expect(fake.calls[0]!.speed).toBeLessThan(1);
    expect(fake.calls[0]!.latency).toBe("balanced");
  });

  it("sends Fish plain text, keeps Edge pause tags, and parks a stored Google job", async () => {
    const previousKey = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = "sk-or-test";
    const chapter1 =
      "Chapter 1\n\nShe whispered UNIQUEONE softly near the quay. " +
      "The tide turned along the stones while evening settled in. ".repeat(60);
    const chapter2 =
      "Chapter 2\n\nHe sighed UNIQUETWO and looked away across the dark water. " +
      "Night held its breath over the river until dawn. ".repeat(60);
    const full = `${chapter1}\n\n${chapter2}`;
    const taggedBodies: string[] = [];
    const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body || "{}")) as {
        messages?: Array<{ role: string; content: string }>;
      };
      const user =
        parsed.messages?.find((m) => m.role === "user")?.content || "";
      if (user.includes("You list chapter boundaries for an audiobook")) {
        return new Response(JSON.stringify({ choices: [{ message: { content: '{"chapters":[]}' } }] }));
      }
      taggedBodies.push(user);
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: `[sarcastic] ${user}` } }],
        }),
      } as Response;
    });
    vi.stubGlobal("fetch", fetchFn);

    try {
      const providers = await import("@/lib/tts/providers");
      const fake = createFakeProvider();
      vi.spyOn(providers, "resolveStockAdapter").mockReturnValue(fake);

      const { processTakehomeTick } = await import("@/lib/tts/process-job");

      const runTaggedJob = async (opts: {
        id: string;
        uploadId: string;
        provider: "fish" | "edge" | "google";
        catalogVoiceId: string;
        model: string;
      }) => {
        fetchFn.mockClear();
        taggedBodies.length = 0;
        fake.calls.length = 0;
        fake.id = opts.provider;
        const path = await seedUpload({
          id: opts.uploadId,
          userId: USER_A,
          text: full,
        });
        await seedJob({
          id: opts.id,
          userId: USER_A,
          pdfStoragePath: path,
          ttsProvider: opts.provider,
          catalogVoiceId: opts.catalogVoiceId,
          model: opts.model,
        });
        await processTakehomeTick(opts.id, { sectionsPerTick: 5 });
        // Listen-prep and the markup model are gone. A chat completion
        // would land in taggedBodies; the spoken text is the book itself.
        expect(taggedBodies).toEqual([]);
        expect(fake.calls.length).toBeGreaterThanOrEqual(1);
        expect(fake.calls.some((c) => c.text.includes("UNIQUEONE"))).toBe(true);
        if (opts.provider === "fish") {
          expect(fake.calls.every((c) => !/\[[^\]]+\]/.test(c.text))).toBe(
            true
          );
        } else {
          expect(
            fake.calls.every(
              (c) => !/\[calm\]|\[sarcastic\]|\[whispering\]|\[sighing\]/.test(c.text)
            )
          ).toBe(true);
          expect(
            fake.calls.some((c) => /\[(?:long-)?break\]/.test(c.text))
          ).toBe(true);
        }
      };

      await runTaggedJob({
        id: JOB_ID,
        uploadId: UPLOAD_ID_A,
        provider: "fish",
        catalogVoiceId: "clone:96a74157-aaaa-4bbb-8ccc-ddddeeeeffff",
        model: "s2.1-pro-free",
      });
      await runTaggedJob({
        id: "cccccccc-0000-4000-8000-000000000099",
        uploadId: "11111111-1111-4111-8111-111111111199",
        provider: "edge",
        catalogVoiceId: "standard",
        model: "edge-tts",
      });

      fake.calls.length = 0;
      const googleId = "cccccccc-0000-4000-8000-000000000098";
      const googlePath = await seedUpload({
        id: "11111111-1111-4111-8111-111111111198",
        userId: USER_A,
        text: full,
      });
      await seedJob({
        id: googleId,
        userId: USER_A,
        pdfStoragePath: googlePath,
        ttsProvider: "google",
        catalogVoiceId: "randolph",
        providerVoiceId: "en-GB-Neural2-O",
        model: "en-GB-Neural2-O",
      });
      await processTakehomeTick(googleId, { sectionsPerTick: 5 });
      expect(fake.calls).toHaveLength(0);
      const parked = await jobRow(googleId);
      expect(parked?.status).toBe("failed");
      expect(parked?.segments_json ?? null).toBeNull();
      expect(String(parked?.error_message || "")).toMatch(/unchanged/i);
    } finally {
      vi.unstubAllGlobals();
      if (previousKey === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = previousKey;
    }
  });

  it("marks the job ready on dry concat before remaster finishes", async () => {
    await seedTakehomeJob("Hello world. ".repeat(40));
    await useProvider();
    const concat = await import("@/lib/tts/concat-audio");
    let statusDuringRemaster = "";
    vi.spyOn(concat, "materializeFullAudiobook").mockImplementation(
      async (jobId, _segments, _total, opts) => {
        const path = `audiobooks/${jobId}/full.mp3`;
        await opts?.onDryUploaded?.(path);
        statusDuringRemaster = String((await jobRow(jobId))?.status || "");
        await new Promise((r) => setTimeout(r, 20));
        return path;
      }
    );

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const result = await processTakehomeTick(JOB_ID, { sectionsPerTick: 5 });
    expect(result.done).toBe(true);
    expect(statusDuringRemaster).toBe("ready");
    expect((await jobRow(JOB_ID))?.status).toBe("ready");
  });

  it("leaves the successor processing when the lease is gone during upload", async () => {
    await seedTakehomeJob("Hello world. ".repeat(40));
    await useProvider();
    const concat = await import("@/lib/tts/concat-audio");
    vi.spyOn(concat, "materializeFullAudiobook").mockImplementation(
      async (jobId, _segments, _total, opts) => {
        const path = `audiobooks/${jobId}/full.mp3`;
        await execute(
          `UPDATE jobs SET processing_lease_token = 'stolen', lease_expires_at = unixepoch() + 300,
             status = 'processing' WHERE id = ?`,
          [jobId]
        );
        await opts?.onDryUploaded?.(path);
        return path;
      }
    );

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const result = await processTakehomeTick(JOB_ID, { sectionsPerTick: 5 });
    const row = await jobRow(JOB_ID);
    expect(result.done).toBe(false);
    expect(row?.status).toBe("processing");
    expect(row?.processing_lease_token).toBe("stolen");
    expect(row?.audio_storage_path ?? null).toBeNull();
    expect(String(row?.error_message || "")).not.toMatch(/remux failed/);
  });

  it("never publishes the section zip as a ready audiobook", async () => {
    await seedTakehomeJob("Hello world. ".repeat(40));
    await useProvider();
    const concat = await import("@/lib/tts/concat-audio");
    vi.spyOn(concat, "materializeFullAudiobook").mockImplementation(
      async (jobId, _segments, _total, opts) => {
        // Concat failed, so the fallback shipped audiobooks/<id>/sections.zip.
        const zipped = `audiobooks/${jobId}/sections.zip`;
        await opts?.onDryUploaded?.(zipped);
        return zipped;
      }
    );

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const result = await processTakehomeTick(JOB_ID, { sectionsPerTick: 5 });
    const row = await jobRow(JOB_ID);
    expect(result.done).toBe(true);
    // Ready, but without a full file: the player streams the sections and
    // the warning explains why there is no single download.
    expect(row?.status).toBe("ready");
    expect(row?.audio_storage_path ?? null).toBeNull();
    expect(row?.download_ready_at).toBeNull();
    expect(String(row?.warning || "")).toMatch(/plays section by section/);
  });

  it("does not mark a published book failed when assemble returns nothing", async () => {
    await seedTakehomeJob("Hello world. ".repeat(40));
    await useProvider();
    const concat = await import("@/lib/tts/concat-audio");
    vi.spyOn(concat, "materializeFullAudiobook").mockImplementation(async (jobId) => {
      await execute(
        `UPDATE jobs SET status = 'ready', audio_storage_path = ?, processing_lease_token = NULL,
           lease_expires_at = NULL WHERE id = ?`,
        [`audiobooks/${jobId}/full.mp3`, jobId]
      );
      return null;
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { sectionsPerTick: 5 });
    const row = await jobRow(JOB_ID);
    expect(row?.status).toBe("ready");
    expect(String(row?.error_message || "")).not.toMatch(/remux failed/);
  });
});

describe("poll nudge budget", () => {
  it("defaults to read-only; a mis-set env is hard-capped at 45s", async () => {
    const { DEFAULT_POLL_NUDGE_BUDGET_MS, MAX_POLL_NUDGE_BUDGET_MS } =
      await import("@/lib/tts/process-job");
    expect(DEFAULT_POLL_NUDGE_BUDGET_MS).toBe(0);
    expect(MAX_POLL_NUDGE_BUDGET_MS).toBe(45_000);
  });
});

describe("nudgeStaleTakehomeJobIfNeeded", () => {
  const watched = {
    id: JOB_ID,
    job_kind: "takehome",
    status: "processing",
    updated_at: 0,
  };

  beforeEach(async () => {
    const { resetPollSweepThrottle } = await import("@/lib/tts/process-job");
    resetPollSweepThrottle();
    delete process.env.TTS_POLL_NUDGE_BUDGET_MS;
  });

  it("runs no UPDATE when the poll-nudge budget is zero", async () => {
    await seedTakehomeJob();
    const turso = await import("@/lib/turso");
    const run = vi.spyOn(turso, "execute");
    const { nudgeStaleTakehomeJobIfNeeded } = await import(
      "@/lib/tts/process-job"
    );

    expect(await nudgeStaleTakehomeJobIfNeeded(watched)).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it("sweeps expired leases at most once per 30s when the budget is positive", async () => {
    await seedTakehomeJob();
    process.env.TTS_POLL_NUDGE_BUDGET_MS = "15000";
    const { claimTakehomeLease, nudgeStaleTakehomeJobIfNeeded } = await import(
      "@/lib/tts/process-job"
    );
    // A live lease keeps each wave short: the tick reports `busy` and returns.
    await claimTakehomeLease(JOB_ID, 300);
    const turso = await import("@/lib/turso");
    const run = vi.spyOn(turso, "execute");

    expect(await nudgeStaleTakehomeJobIfNeeded(watched)).toBe(false);
    expect(await nudgeStaleTakehomeJobIfNeeded(watched)).toBe(false);

    const sweeps = run.mock.calls.filter(([sql]) => {
      const text = String(sql);
      return (
        text.includes("SET status = 'queued'") &&
        text.includes("lease_expires_at IS NOT NULL")
      );
    });
    expect(sweeps).toHaveLength(1);
  });
});

describe("freeze does not wait on a model pass", () => {
  it("starts speech in the same tick because the clean makes no model call", async () => {
    await seedTakehomeJob("Hello world. ".repeat(40));
    const fake = await useProvider();
    const { runTakehomeWave } = await import("@/lib/tts/process-job");

    // No cleaned file and no model key for this upload. The old path ran a
    // model pass here (24.8 s on job 252d55ad) and could requeue the whole
    // book when it did not fit. Freeze is deterministic now.
    await runTakehomeWave(JOB_ID, 8_000);

    expect(fake.calls.length).toBeGreaterThan(0);
    const row = await jobRow(JOB_ID);
    expect(row?.status).not.toBe("queued");
  });
});

describe("parallel section order", () => {
  it("writes NNNN.mp3 by index even when later sections finish first", async () => {
    const text = "AAAA. ".repeat(80) + "\n\n" + "BBBB. ".repeat(80) + "\n\n"
      + "CCCC. ".repeat(80) + "\n\n" + "DDDD. ".repeat(80) + "\n\n"
      + "EEEE. ".repeat(80);
    await seedTakehomeJob(text);
    process.env.TTS_TAKEHOME_FANOUT = "5";
    process.env.TTS_SECTIONS_PER_TICK = "5";

    const delays = [40, 25, 8, 30, 5];
    let call = 0;
    await useProvider(async () => {
      const index = call;
      call += 1;
      await new Promise((r) => setTimeout(r, delays[index] ?? 10));
      return { audio: fakeMp3(2048, index + 1), contentType: "audio/mpeg" };
    });

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const { splitTextForTts } = await import("@/lib/tts/split-text");
    const { maxCharsForModel } = await import("@/lib/tts/section-size");
    const sections = splitTextForTts(text, maxCharsForModel({ provider: "openrouter" }));
    const result = await processTakehomeTick(JOB_ID, {
      sectionsPerTick: Math.min(5, sections.length),
    });

    const row = await jobRow(JOB_ID);
    const segments = JSON.parse(String(row?.segments_json || "[]")) as Array<{
      index: number;
      path: string;
    }>;
    const byIndex = [...segments].sort((a, b) => a.index - b.index);
    for (const seg of byIndex) {
      expect(seg.path).toMatch(
        new RegExp(`/sections/${String(seg.index).padStart(4, "0")}\\.`)
      );
    }
    expect(byIndex.map((s) => s.index)).toEqual(
      Array.from({ length: byIndex.length }, (_, i) => i)
    );
    if (result.done) {
      // No ffmpeg in the test env, so the join falls back to a section zip,
      // which must never reach audio_storage_path.
      expect(String(row?.audio_storage_path)).not.toMatch(/sections\.zip/);
    }
  });
});

describe("drainTakehomeQueue", () => {
  it("ignores cancelled and failed jobs", async () => {
    const pdfPath = await seedUpload({
      id: UPLOAD_ID_A,
      userId: USER_A,
      text: "A sentence. ".repeat(50),
    });
    await seedJob({
      id: JOB_ID,
      userId: USER_A,
      pdfStoragePath: pdfPath,
      status: "cancelled",
    });
    const fake = await useProvider();

    const { drainTakehomeQueue } = await import("@/lib/tts/process-job");
    const { picked } = await drainTakehomeQueue();

    expect(picked).toBe(0);
    expect(fake.calls).toHaveLength(0);
    expect((await jobRow(JOB_ID))?.status).toBe("cancelled");
  });
});

describe("section attempt budget", () => {
  it("does not abort a 9,000-character Fish section, and slot wait is not on the clock", async () => {
    const chars = 9_000;
    const sentence = "The harbor was quiet after the rain. ";
    let body = "";
    while (body.length < chars) body += sentence;
    body = body.slice(0, chars);

    const { sectionAttemptBudgetMs, processTakehomeTick } = await import(
      "@/lib/tts/process-job"
    );
    const budget = sectionAttemptBudgetMs("fish", body);
    expect(budget).toBe(Math.ceil(chars / 10) * 1000 + 60_000);

    // Edge covers every chunk wave and retry, not one stream cap.
    const { edgeSectionBudgetMs } = await import("@/lib/tts/edge-tts");
    expect(sectionAttemptBudgetMs("edge", body)).toBe(edgeSectionBudgetMs(body));
    expect(sectionAttemptBudgetMs("edge", body)).toBeGreaterThan(
      sectionAttemptBudgetMs("fish", body)
    );
    // Real Fish jobs run near 37 chars/s, so 9,000 characters need about 243s.
    // The previous cap was the Edge ceiling plus 20s, about 200s.
    expect(budget).toBeGreaterThanOrEqual(Math.ceil((chars / 37) * 1000));
    expect(budget).toBeGreaterThan(250_000);

    await seedTakehomeJob(body);
    await execute(
      `UPDATE jobs SET tts_provider = 'fish', provider_voice_id = 'clone-ref' WHERE id = ?`,
      [JOB_ID]
    );
    const { uploadFile } = await import("@/lib/storage");
    await uploadFile(
      `audiobooks/${JOB_ID}`,
      "sections.json",
      Buffer.from(
        JSON.stringify([
          {
            index: 0,
            text: body,
            chapterIndex: 0,
            chapterTitle: null,
            charStart: 0,
            charEnd: body.length,
          },
        ]),
        "utf8"
      ),
      "application/json"
    );

    const timeouts: number[] = [];
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      timeouts.push(ms);
      return realTimeout(ms);
    });
    const slots = await import("@/lib/tts/fish-slots");
    const slotSpy = vi.spyOn(slots, "withFishSlot").mockImplementation(async (fn) => {
      await new Promise((r) => setTimeout(r, 200));
      expect(timeouts).toHaveLength(0);
      return fn();
    });
    const fake = await useProvider(async () => ({
      audio: fakeMp3(),
      contentType: "audio/mpeg",
    }));
    fake.id = "fish";

    try {
      await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });
      expect(slotSpy).toHaveBeenCalled();
      expect(fake.calls.length).toBeGreaterThan(0);
      const sent = fake.calls[0]!.text.length;
      expect(sent).toBeGreaterThanOrEqual(8_000);
      expect(timeouts[0]).toBe(sectionAttemptBudgetMs("fish", fake.calls[0]!.text));
      expect(timeouts[0]!).toBeGreaterThanOrEqual(Math.ceil((sent / 37) * 1000));
      expect(fake.calls[0]?.signal?.aborted).toBe(false);
    } finally {
      timeoutSpy.mockRestore();
      slotSpy.mockRestore();
    }
  });

  it("keeps heartbeating while an attempt is still inside its own deadline", async () => {
    const { coverLeaseUntil, shouldRenewTakehomeLease } = await import(
      "@/lib/tts/process-job"
    );
    const now = Date.now();
    const waveDeadlineMs = now - 8_000;
    expect(
      shouldRenewTakehomeLease({ now, waveDeadlineMs, jobId: JOB_ID })
    ).toBe(false);

    const cover = coverLeaseUntil(JOB_ID, now + 149_000);
    try {
      expect(
        shouldRenewTakehomeLease({
          now: Date.now(),
          waveDeadlineMs,
          jobId: JOB_ID,
        })
      ).toBe(true);
      cover.until(Date.now() - 1);
      expect(
        shouldRenewTakehomeLease({
          now: Date.now(),
          waveDeadlineMs,
          jobId: JOB_ID,
        })
      ).toBe(false);
    } finally {
      cover.end();
    }
  });
});

describe("releaseInFlightTakehomeLeases", () => {
  it("returns a hung take-home to queued and leaves another worker's lease", async () => {
    await seedTakehomeJob("A short paragraph for the stall.");
    const pdfPath = String((await jobRow(JOB_ID))?.pdf_storage_path);
    const otherId = "dddddddd-0000-4000-8000-000000000002";
    await seedJob({
      id: otherId,
      userId: USER_B,
      pdfStoragePath: pdfPath,
      status: "processing",
    });
    await execute(
      `UPDATE jobs SET processing_lease_token = ?, lease_expires_at = unixepoch() + 300
       WHERE id = ?`,
      ["foreign-token", otherId]
    );

    let rejectHang: (err: Error) => void = () => {};
    const hang = new Promise<never>((_, reject) => {
      rejectHang = reject;
    });
    const fake = await useProvider(() => hang);
    const { processTakehomeTick, releaseInFlightTakehomeLeases } = await import(
      "@/lib/tts/process-job"
    );
    const tick = processTakehomeTick(JOB_ID);
    try {
      for (let i = 0; i < 100; i++) {
        if (fake.calls.length > 0) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(fake.calls.length).toBeGreaterThan(0);
      expect(fake.calls[0]?.signal).toBeInstanceOf(AbortSignal);
      expect(fake.calls[0]?.signal?.aborted).toBe(false);

      const released = await releaseInFlightTakehomeLeases();
      expect(released).toBe(1);
      const row = await jobRow(JOB_ID);
      expect(row?.status).toBe("queued");
      expect(row?.processing_lease_token).toBeNull();
      expect(row?.lease_expires_at).toBeNull();
      const other = await jobRow(otherId);
      expect(other?.status).toBe("processing");
      expect(other?.processing_lease_token).toBe("foreign-token");
    } finally {
      rejectHang(new Error("bad request"));
      await tick.catch(() => {});
    }
  });
});

describe("section lifecycle lease", () => {
  it("does not nest provider retries inside QA regeneration calls", async () => {
    await seedTakehomeJob("The harbor was quiet after the rain. ".repeat(40));
    let regenerating = false;
    const fake = await useProvider(async () => {
      if (regenerating) throw new Error("provider 500");
      return { audio: fakeMp3(), contentType: "audio/mpeg" };
    });
    const qa = await import("./transcript-qa");
    vi.spyOn(qa, "settleSectionTake").mockImplementation(async (opts) => {
      regenerating = true;
      const before = fake.calls.length;
      expect(await opts.synthesize(opts.sourceText, 1_000)).toBeNull();
      expect(fake.calls.length - before).toBe(1);
      regenerating = false;
      return { ...opts.first, durationSec: null };
    });
    const { processTakehomeTick } = await import("./process-job");
    await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });
  });

  it("reserves the entire QA regeneration budget after initial retries", async () => {
    const { sectionAttemptBudgetMs, sectionLifecycleCapMs, SECTION_MASTER_LEASE_MS } = await import("./process-job");
    const { qaRegenerationBudgetMs } = await import("./transcript-qa");
    const text = "x".repeat(9_000);
    const attempt = sectionAttemptBudgetMs("fish", text);
    expect(sectionLifecycleCapMs("fish", text)).toBeGreaterThanOrEqual(
      3 * attempt + qaRegenerationBudgetMs(attempt) + SECTION_MASTER_LEASE_MS
    );
  });

  it("keeps the lease while mastering runs past the synth deadlines", async () => {
    await seedTakehomeJob("Chapter 1.\n\nThe harbor was quiet after the rain. ".repeat(40));
    const master = await import("@/lib/tts/section-master");
    let sawMaster = false;
    process.env.TTS_SECTION_MASTER = "1";
    process.env.WORKER = "1";
    const masterSpy = vi
      .spyOn(master, "masterSectionBuffer")
      .mockImplementation(async () => {
        sawMaster = true;
        const { shouldRenewTakehomeLease } = await import("@/lib/tts/process-job");
        // Synth attempt covers have already ended. The wave budget is over.
        // Mastering still has to hold the lease.
        expect(
          shouldRenewTakehomeLease({
            now: Date.now(),
            waveDeadlineMs: Date.now() - 1_000,
            jobId: JOB_ID,
          })
        ).toBe(true);
        await new Promise((r) => setTimeout(r, 30));
        return Buffer.from("mastered-section");
      });
    await useProvider();
    const { processTakehomeTick, shouldRenewTakehomeLease } = await import(
      "@/lib/tts/process-job"
    );
    try {
      await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });
      expect(sawMaster).toBe(true);
      const row = await jobRow(JOB_ID);
      const segments = JSON.parse(String(row?.segments_json || "[]")) as Array<{
        status: string;
      }>;
      expect(segments.some((segment) => segment.status === "ready")).toBe(true);
      expect(
        shouldRenewTakehomeLease({
          now: Date.now(),
          waveDeadlineMs: Date.now() - 1_000,
          jobId: JOB_ID,
        })
      ).toBe(false);
    } finally {
      masterSpy.mockRestore();
      delete process.env.TTS_SECTION_MASTER;
      delete process.env.WORKER;
    }
  });
});

describe("full-book finalize lease", () => {
  it("renews past the wave deadline while finalizing and stops once it ends", async () => {
    const { markJobFinalizing, shouldRenewTakehomeLease } = await import(
      "@/lib/tts/process-job"
    );
    const waveDeadlineMs = Date.now() - 8_000;
    const now = Date.now();
    expect(
      shouldRenewTakehomeLease({ now, waveDeadlineMs, jobId: JOB_ID })
    ).toBe(false);

    const finalizing = markJobFinalizing(JOB_ID);
    try {
      // A 30+ minute whole-book concat is far past the wave budget.
      expect(
        shouldRenewTakehomeLease({
          now: now + 30 * 60_000,
          waveDeadlineMs,
          jobId: JOB_ID,
        })
      ).toBe(true);
      expect(
        shouldRenewTakehomeLease({
          now: now + 30 * 60_000,
          waveDeadlineMs,
          jobId: "cccccccc-0000-4000-8000-0000000000ff",
        })
      ).toBe(false);
    } finally {
      finalizing.end();
    }

    expect(
      shouldRenewTakehomeLease({ now, waveDeadlineMs, jobId: JOB_ID })
    ).toBe(false);
  });

  it("marks the job finalizing for the whole materialize call", async () => {
    await seedTakehomeJob("Hello world. ".repeat(40));
    await useProvider();
    const concat = await import("@/lib/tts/concat-audio");
    const { shouldRenewTakehomeLease } = await import("@/lib/tts/process-job");
    const seen: boolean[] = [];
    vi.spyOn(concat, "materializeFullAudiobook").mockImplementation(
      async (jobId, _segments, _total, opts) => {
        const path = `audiobooks/${jobId}/full.mp3`;
        seen.push(
          shouldRenewTakehomeLease({
            now: Date.now(),
            waveDeadlineMs: Date.now() - 8_000,
            jobId,
          })
        );
        await opts?.onDryUploaded?.(path);
        return path;
      }
    );

    await (await import("@/lib/tts/process-job")).processTakehomeTick(JOB_ID, {
      sectionsPerTick: 5,
    });

    expect(seen).toEqual([true]);
    expect(
      shouldRenewTakehomeLease({
        now: Date.now(),
        waveDeadlineMs: Date.now() - 8_000,
        jobId: JOB_ID,
      })
    ).toBe(false);
  });
});

describe("full-book finalize after a delete", () => {
  it("does not publish over a successor that took the lease during concat", async () => {
    await seedTakehomeJob("Hello world. ".repeat(40));
    await useProvider();
    const concat = await import("@/lib/tts/concat-audio");
    const { uploadFile, downloadFile, fileExists } = await import("@/lib/storage");
    const winningPath = `audiobooks/${JOB_ID}/final/successor/full.mp3`;
    let stalePath = "";
    vi.spyOn(concat, "materializeFullAudiobook").mockImplementation(
      async (jobId, _segments, _total, opts) => {
        await execute(
          `UPDATE jobs SET status = 'ready', processing_lease_token = 'successor',
             lease_expires_at = unixepoch() + 300, audio_storage_path = ?,
             duration_seconds = 123, warning = 'winner' WHERE id = ?`,
          [winningPath, jobId]
        );
        await uploadFile(`audiobooks/${jobId}/final/successor`, "full.mp3", Buffer.from("winner"));
        expect(opts?.outputPrefix).toMatch(new RegExp(`^audiobooks/${jobId}/final/`));
        stalePath = (await uploadFile(opts!.outputPrefix!, "full.mp3", Buffer.from("stale"))).path;
        await opts?.onDryUploaded?.(stalePath);
        return stalePath;
      }
    );
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { sectionsPerTick: 5 });
    const row = await jobRow(JOB_ID);
    expect(row?.audio_storage_path).toBe(winningPath);
    expect(row?.processing_lease_token).toBe("successor");
    expect(row?.duration_seconds).toBe(123);
    expect(row?.warning).toBe("winner");
    expect(await downloadFile(winningPath)).toEqual(Buffer.from("winner"));
    expect(await fileExists(stalePath)).toBe(false);
  });

  it("keeps a deleted job cancelled and removes the full file it uploaded", async () => {
    await seedTakehomeJob("Hello world. ".repeat(40));
    await useProvider();
    const concat = await import("@/lib/tts/concat-audio");
    const { uploadFile, fileExists } = await import("@/lib/storage");
    const fullPath = `audiobooks/${JOB_ID}/full.mp3`;

    vi.spyOn(concat, "materializeFullAudiobook").mockImplementation(
      async (jobId, _segments, _total, opts) => {
        // DELETE lands while the worker is still assembling. The route clears
        // the lease and soft-deletes the row before removing its files.
        await execute(
          `UPDATE jobs SET status = 'cancelled', error_message = 'Deleted by user',
             processing_lease_token = NULL, lease_expires_at = NULL,
             processing_started_at = NULL, deleted_at = unixepoch()
           WHERE id = ?`,
          [jobId]
        );
        // The upload finishes after the delete.
        await uploadFile(`audiobooks/${jobId}`, "full.mp3", fakeMp3(), "audio/mpeg");
        await opts?.onDryUploaded?.(fullPath);
        return fullPath;
      }
    );

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { sectionsPerTick: 5 });

    const row = await jobRow(JOB_ID);
    expect(row?.status).toBe("cancelled");
    expect(row?.deleted_at).toBeTruthy();
    expect(row?.audio_storage_path ?? null).toBeNull();
    expect(await fileExists(fullPath)).toBe(false);
  });

  it("refuses the lease-lost fallback when the row was deleted and removes the upload", async () => {
    await seedTakehomeJob("Hello world. ".repeat(40));
    await useProvider();
    const concat = await import("@/lib/tts/concat-audio");
    const { uploadFile, fileExists } = await import("@/lib/storage");
    const fullPath = `audiobooks/${JOB_ID}/full.mp3`;

    vi.spyOn(concat, "materializeFullAudiobook").mockImplementation(
      async (jobId, _segments, _total, opts) => {
        // A worker that already lost its lease must not publish a row the
        // user deleted, even when the row still says `processing`.
        await execute(
          `UPDATE jobs SET processing_lease_token = 'stolen',
             lease_expires_at = unixepoch() + 300, deleted_at = unixepoch()
           WHERE id = ?`,
          [jobId]
        );
        await uploadFile(`audiobooks/${jobId}`, "full.mp3", fakeMp3(), "audio/mpeg");
        await opts?.onDryUploaded?.(fullPath);
        return fullPath;
      }
    );

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { sectionsPerTick: 5 });

    const row = await jobRow(JOB_ID);
    expect(row?.deleted_at).toBeTruthy();
    expect(row?.status).not.toBe("ready");
    expect(await fileExists(fullPath)).toBe(false);
  });
});

describe("take-home fairness", () => {
  function longBook(): string {
    return Array.from(
      { length: 8 },
      (_, i) =>
        `Chapter ${i + 1}.\n\n${"The harbor was quiet after the rain. ".repeat(20)}`
    ).join("\n\n");
  }

  it("yields a resumable lease when another take-home is queued", async () => {
    await seedTakehomeJob(longBook());
    const pdfPath = String((await jobRow(JOB_ID))?.pdf_storage_path);
    const otherId = "dddddddd-0000-4000-8000-000000000099";
    await seedJob({
      id: otherId,
      userId: USER_A,
      pdfStoragePath: pdfPath,
      status: "queued",
    });
    await execute(`UPDATE jobs SET updated_at = unixepoch() - 120 WHERE id = ?`, [
      otherId,
    ]);
    await useProvider();
    const { runTakehomeUntilSettled, listDrainableTakehomeJobs } = await import(
      "@/lib/tts/process-job"
    );
    process.env.TTS_MAX_TICKS_PER_WAVE = "1";

    let first: { status: string };
    try {
    first = await runTakehomeUntilSettled(JOB_ID, 60_000);
    expect(first.status).toBe("yielded");
    const row = await jobRow(JOB_ID);
    expect(row?.status).toBe("queued");
    expect(row?.processing_lease_token).toBeNull();
    const segments = JSON.parse(String(row?.segments_json || "[]")) as Array<{
      status: string;
      path?: string;
    }>;
    const ready = segments.filter((segment) => segment.status === "ready");
    expect(ready.length).toBeGreaterThan(0);
    expect(ready.every((segment) => segment.path)).toBe(true);

    const order = await listDrainableTakehomeJobs();
    expect(order[0]).toBe(otherId);
    expect(order).toContain(JOB_ID);

    const second = await runTakehomeUntilSettled(JOB_ID, 8_000);
    expect(second.status).toBe("yielded");
    const again = JSON.parse(
      String((await jobRow(JOB_ID))?.segments_json || "[]")
    ) as Array<{ status: string; path?: string }>;
    for (const section of ready) {
      const kept = again.find((segment) => segment.path === section.path);
      expect(kept?.status).toBe("ready");
    }
    } finally {
      delete process.env.TTS_MAX_TICKS_PER_WAVE;
    }
  });

  it("finishes the book when no other take-home is queued", async () => {
    await seedTakehomeJob("A short chapter.\n\nThe harbor was quiet.");
    await useProvider();
    const { runTakehomeUntilSettled } = await import("@/lib/tts/process-job");
    const result = await runTakehomeUntilSettled(JOB_ID, 60_000);
    expect(result.status).toBe("ready");
    expect((await jobRow(JOB_ID))?.status).toBe("ready");
  });

  it("does not yield to a book that is still waiting on extract", async () => {
    await seedTakehomeJob("A short chapter.\n\nThe harbor was quiet.");
    const extractingId = "33333333-3333-4333-8333-333333333333";
    const extractingPath = `pdfs/${extractingId}/content.txt`;
    await execute(
      `INSERT INTO uploads (id, user_id, storage_path, file_name, format, status)
       VALUES (?, ?, ?, 'other.txt', 'txt', 'extracting')`,
      [extractingId, USER_A, extractingPath]
    );
    const waitingId = "dddddddd-0000-4000-8000-000000000098";
    await seedJob({
      id: waitingId,
      userId: USER_A,
      pdfStoragePath: extractingPath,
      status: "waiting",
    });
    await useProvider();
    const { runTakehomeUntilSettled } = await import("@/lib/tts/process-job");
    const result = await runTakehomeUntilSettled(JOB_ID, 60_000);
    expect(result.status).toBe("ready");
    expect((await jobRow(waitingId))?.status).toBe("waiting");
  });

  it("yields to a waiting book whose file is already read, and the claim runs it", async () => {
    await seedTakehomeJob(longBook());
    const otherPath = await seedUpload({
      id: "22222222-2222-4222-8222-222222222222",
      userId: USER_A,
      text: "A short chapter.\n\nThe harbor was quiet.",
    });
    const otherId = "dddddddd-0000-4000-8000-000000000097";
    await seedJob({
      id: otherId,
      userId: USER_A,
      pdfStoragePath: otherPath,
      status: "waiting",
    });
    await execute(`UPDATE jobs SET updated_at = unixepoch() - 120 WHERE id = ?`, [
      otherId,
    ]);
    await useProvider();
    const { runTakehomeUntilSettled, listDrainableTakehomeJobs } = await import(
      "@/lib/tts/process-job"
    );
    process.env.TTS_MAX_TICKS_PER_WAVE = "1";
    try {
      const first = await runTakehomeUntilSettled(JOB_ID, 60_000);
      expect(first.status).toBe("yielded");
      expect((await jobRow(otherId))?.status).toBe("waiting");
      expect((await listDrainableTakehomeJobs())[0]).toBe(otherId);

      delete process.env.TTS_MAX_TICKS_PER_WAVE;
      const claimed = await runTakehomeUntilSettled(otherId, 60_000);
      expect(claimed.status).toBe("ready");
      expect((await jobRow(otherId))?.status).toBe("ready");
    } finally {
      delete process.env.TTS_MAX_TICKS_PER_WAVE;
    }
  });

  it("yields to a waiting book whose extract failed so the claim fails it", async () => {
    await seedTakehomeJob(longBook());
    const failedUpload = "44444444-4444-4444-8444-444444444444";
    const failedPath = `pdfs/${failedUpload}/content.txt`;
    await execute(
      `INSERT INTO uploads (id, user_id, storage_path, file_name, format, status, error_message)
       VALUES (?, ?, ?, 'bad.txt', 'txt', 'failed', ?)`,
      [failedUpload, USER_A, failedPath, "This file took too long to read. Try again."]
    );
    const otherId = "dddddddd-0000-4000-8000-000000000096";
    await seedJob({
      id: otherId,
      userId: USER_A,
      pdfStoragePath: failedPath,
      status: "waiting",
    });
    await execute(`UPDATE jobs SET updated_at = unixepoch() - 120 WHERE id = ?`, [
      otherId,
    ]);
    await useProvider();
    const {
      runTakehomeUntilSettled,
      listDrainableTakehomeJobs,
      processTakehomeTick,
    } = await import("@/lib/tts/process-job");
    process.env.TTS_MAX_TICKS_PER_WAVE = "1";
    try {
      const first = await runTakehomeUntilSettled(JOB_ID, 60_000);
      expect(first.status).toBe("yielded");
      expect((await listDrainableTakehomeJobs())[0]).toBe(otherId);
      await processTakehomeTick(otherId);
      const row = await jobRow(otherId);
      expect(row?.status).toBe("failed");
      expect(row?.error_message).toBe(
        "This file took too long to read. Try again."
      );
      expect(row?.processing_lease_token).toBeNull();
    } finally {
      delete process.env.TTS_MAX_TICKS_PER_WAVE;
    }
  });
});

describe("ready before the full file is joined", () => {
  it("marks the book ready while concat is still running", async () => {
    await seedTakehomeJob("The harbor was quiet after the rain. ".repeat(12));
    await useProvider(async () => ({ audio: fakeMp3(), contentType: "audio/mpeg" }));
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let statusAtConcat: string | null = null;
    let pathAtConcat: string | null = null;
    const publication: { row?: Awaited<ReturnType<typeof jobRow>> } = {};
    const concat = await import("@/lib/tts/concat-audio");
    const concatSpy = vi
      .spyOn(concat, "materializeFullAudiobook")
      .mockImplementation(async (jobId, _segments, _total, opts) => {
        const row = await jobRow(JOB_ID);
        statusAtConcat = String(row?.status ?? "");
        pathAtConcat = row?.audio_storage_path ?? null;
        await gate;
        const path = `audiobooks/${jobId}/full.mp3`;
        await opts?.onDryUploaded?.(path);
        publication.row = await jobRow(JOB_ID);
        return path;
      });
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const tick = processTakehomeTick(JOB_ID, { deadlineMs: Date.now() + 60_000 });
    for (let i = 0; i < 400 && statusAtConcat == null; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    expect(statusAtConcat).toBe("ready");
    expect(pathAtConcat).toBeFalsy();
    const mid = await jobRow(JOB_ID);
    expect(mid?.status).toBe("ready");
    expect(mid?.audio_storage_path).toBeFalsy();
    expect(mid?.processing_lease_token).toBeTruthy();
    release();
    const result = await tick;
    expect(mid?.download_ready_at).toBeNull();
    expect(result.done).toBe(true);
    const done = await jobRow(JOB_ID);
    expect(done?.status).toBe("ready");
    expect(done?.audio_storage_path).toBe(`audiobooks/${JOB_ID}/full.mp3`);
    expect(publication.row?.audio_storage_path).toBe(done?.audio_storage_path);
    expect(publication.row?.download_ready_at).toEqual(expect.any(Number));
    expect(done?.download_ready_at).toBe(publication.row?.download_ready_at);
    expect(done?.processing_lease_token).toBeNull();
    concatSpy.mockRestore();
  });
});

describe("clone wait does not take the per-user slot", () => {
  it("claims a Drew book while the same user's clone book is waiting on a GPU call", async () => {
    process.env.TAKEHOME_MAX_INFLIGHT_PER_USER = "1";
    const clonePdf = await seedUpload({
      id: "11111111-1111-4111-8111-111111111111",
      userId: USER_A,
      text: "Clone.",
    });
    const drewPdf = await seedUpload({
      id: "22222222-2222-4222-8222-222222222222",
      userId: USER_A,
      text: "Drew.",
    });
    await seedJob({
      id: "clone-wait",
      userId: USER_A,
      pdfStoragePath: clonePdf,
      catalogVoiceId: "drew",
    });
    await seedJob({
      id: "drew-book",
      userId: USER_A,
      pdfStoragePath: drewPdf,
      catalogVoiceId: "drew",
    });
    const soon = Math.floor(Date.now() / 1000) + 600;
    await execute(
      `UPDATE jobs SET status = 'processing', provider_pin = 'omnivoice',
         processing_lease_token = 'lease-clone', lease_expires_at = ?,
         clone_wait_started_at = unixepoch() - 120
       WHERE id = ?`,
      [soon, "clone-wait"]
    );
    const { claimTakehomeLease, classifyTakehomeClaimMiss } = await import(
      "@/lib/tts/process-job"
    );
    const token = await claimTakehomeLease("drew-book");
    expect(token).toBeTruthy();
    await execute(
      `UPDATE jobs SET status = 'queued', processing_lease_token = NULL,
         lease_expires_at = NULL WHERE id = ?`,
      ["drew-book"]
    );
    const otherClonePdf = await seedUpload({
      id: "33333333-3333-4333-8333-333333333333",
      userId: USER_A,
      text: "Another clone.",
    });
    await seedJob({
      id: "clone-two",
      userId: USER_A,
      pdfStoragePath: otherClonePdf,
      catalogVoiceId: "drew",
    });
    await execute(
      `UPDATE jobs SET provider_pin = 'omnivoice' WHERE id = ?`,
      ["clone-two"]
    );
    expect(await claimTakehomeLease("clone-two")).toBeNull();
    expect(await classifyTakehomeClaimMiss("clone-two")).toBe("capped");
    await execute(
      `UPDATE jobs SET clone_wait_started_at = NULL WHERE id = ?`,
      ["clone-wait"]
    );
    await execute(
      `UPDATE jobs SET status = 'queued', processing_lease_token = NULL,
         lease_expires_at = NULL WHERE id = ?`,
      ["drew-book"]
    );
    expect(await claimTakehomeLease("drew-book")).toBeNull();
    expect(await classifyTakehomeClaimMiss("drew-book")).toBe("capped");
  });
});
