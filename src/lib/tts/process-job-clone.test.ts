/**
 * Worker behaviour for the self-hosted clone path.
 *
 * The book is asynchronous, so "the GPU pool has nothing warm" must not become
 * "different narrator from section 7". These tests drive the real tick against
 * the in-memory database and a faked *HTTP* endpoint, so the lane dispatch,
 * the readiness probe and the defer policy all run for real.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  UPLOAD_ID_A,
  SIGNED_IN_A,
  buildRequest,
  createFakeProvider,
  fakeMp3,
  jobRow,
  resetDatabase,
  routeParams,
  seedJob,
  seedUpload,
} from "@/test/harness";
import { PATCH } from "@/app/api/jobs/[id]/route";
import { execute } from "@/lib/turso";
import { CLONE_ENGINE_FAILED } from "@/lib/ux-copy";
import * as omniPrewarm from "@/lib/tts/omnivoice-prewarm";
import * as omniQa from "@/lib/tts/omnivoice-qa";
import * as sectionCache from "@/lib/tts/section-cache";
import * as sectionPublish from "@/lib/cpu/section-publish";
import {
  createOmniVoiceAdaptiveBatchState,
  omnivoiceBufferedAheadSec,
  processTakehomeTick,
  seedOmniVoiceAdaptiveBatchState,
} from "@/lib/tts/process-job";
import type { JobSegment } from "@/lib/tts/types";
import * as omniSilence from "@/lib/tts/omnivoice-silence";
import { uploadFile as uploadTestFile } from "@/lib/storage";
import { cpuTaskId, enqueueCpuTask, getCpuTask } from "@/lib/cpu/tasks";
import { buildAndPersistFrozenScript, loadFrozenScript } from "@/lib/tts/frozen-script";
import {
  OMNIVOICE_BATCH_DEFAULT,
  OMNIVOICE_OPENING_SECTION_CHARS,
  OMNIVOICE_SECOND_SECTION_CHARS,
  adaptiveOmniVoiceBatchRows,
} from "@/lib/tts/providers/omnivoice-config";

const JOB_ID = "dddddddd-0000-4000-8000-000000000001";
const CLONE_ID = "clone:96a74157-aaaa-4bbb-8ccc-ddddeeeeffff";

async function seedCloneJob(text: string) {
  const pdfPath = await seedUpload({
    id: UPLOAD_ID_A,
    userId: SIGNED_IN_A,
    text,
  });
  await seedJob({
    id: JOB_ID,
    userId: SIGNED_IN_A,
    pdfStoragePath: pdfPath,
    catalogVoiceId: CLONE_ID,
    ttsProvider: "fish",
    providerVoiceId: "clone-ref",
    model: "s2.1-pro-base",
    ttsOptions: { model: "s2.1-pro-base", pauseStyle: "normal" },
  });
  await seedCloneVoice();
}

/**
 * The frozen script, once its deferred persist has landed.
 *
 * The first tick packs an opening prefix and persists `sections.json`
 * detached (`deferPersist` in `runClaimedTick`), so section 0 speech can
 * start before the whole-book pack and its two uploads finish. A tick that
 * then parks the book on a clone hold returns without awaiting that persist
 * (the "packs" case), and so does a tick that rendered the head sections and
 * then held on the next one (the "continuous prose" case). Either way the
 * persist keeps running in this process and lands shortly after the tick
 * returns; production is safe either way because the pack is deterministic
 * and the next claim reloads `sections.json` or rebuilds it. Poll for it
 * instead of reading a file the detached persist has not written yet — under
 * full-suite load the tick can return before the uploads land, which made
 * the prose test read `null` here while passing alone.
 */
async function loadFrozenScriptWhenPersisted() {
  let frozen = await loadFrozenScript(JOB_ID);
  for (let i = 0; i < 500 && !frozen; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    frozen = await loadFrozenScript(JOB_ID);
  }
  expect(frozen).not.toBeNull();
  return frozen!;
}

/** A stored clone row and its sample object. */
async function seedCloneVoice() {
  const { uploadFile } = await import("@/lib/storage");
  const samplePath = "clones/saved/sample.wav";
  await uploadFile(
    "clones/saved",
    "sample.wav",
    Buffer.concat([
      Buffer.from("RIFF"),
      Buffer.alloc(28),
      Buffer.from("WAVE"),
      Buffer.alloc(4096),
    ]),
    "audio/wav"
  ).catch(() => undefined);
  // A current v7 reference is already stored, as it is for a clone whose
  // reference was built at creation. These tests drive dispatch given a
  // prepared reference; the cut itself is covered in omnivoice-reference.test.ts.
  await uploadFile(
    "clones/saved",
    "omnivoice-ref-v7.mp3",
    Buffer.concat([Buffer.from("ID3"), Buffer.alloc(4096, 1)]),
    "audio/mpeg"
  ).catch(() => undefined);
  await execute(
    `INSERT OR REPLACE INTO cloned_voices
       (id, user_id, fish_voice_id, title, sample_storage_path, state,
        model, reference_transcript, omnivoice_ref_path, omnivoice_ref_transcript,
        omnivoice_pace, omnivoice_ref_sample_path, omnivoice_ref_source_transcript)
     VALUES (?, ?, ?, ?, ?, 'trained', 's2.1-pro-base', 'the sample words',
        'clones/saved/omnivoice-ref-v7.mp3', 'the sample words', 1, ?, 'the sample words')`,
    [CLONE_ID.slice("clone:".length), SIGNED_IN_A, "clone-ref", "Test Clone", samplePath, samplePath]
  );
}


beforeEach(async () => {
  vi.restoreAllMocks();
  omniPrewarm.resetOmniVoicePrewarmForTests();
  // The OmniVoice transcript QA queue is process-wide and detached: a
  // re-render it starts in one test posts on the next test's fetch. Let the
  // previous test's queue drain, then reset, so a run is not decided by
  // whatever the previous book left running.
  await omniQa.omnivoiceQaIdle();
  omniQa.resetOmniVoiceQaForTests();
  await resetDatabase();
  process.env.TTS_SECTIONS_PER_TICK = "2";
  delete process.env.TTS_TAKEHOME_FANOUT;
  delete process.env.CLONE_TTS_PROVIDER;
  delete process.env.OMNIVOICE_TTS_URL;
  delete process.env.OMNIVOICE_TOKEN;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  delete process.env.TTS_SECTION_CACHE;
});

async function fakeAdapter() {
  const providers = await import("@/lib/tts/providers");
  const fake = createFakeProvider();
  vi.spyOn(providers, "resolveStockAdapter").mockReturnValue(fake);
  return fake;
}

describe("clone provider pinning", () => {
  it("pins a new book to direct Fish when OmniVoice is not configured", async () => {
    await seedCloneJob("A sentence. ".repeat(300));
    await fakeAdapter();

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });

    const row = await jobRow(JOB_ID);
    // Never Drama 3: that engine does not speak the clone.
    expect(row?.provider_pin).toBe("fish");
  });

  it("does not overwrite a pin that is already on the row", async () => {
    await seedCloneJob("A sentence. ".repeat(40));
    await execute(`UPDATE jobs SET provider_pin = 'fish' WHERE id = ?`, [JOB_ID]);
    await fakeAdapter();

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });

    // A book stored as `fish` keeps its engine: changing it would change the
    // narrator mid-book, which is exactly what the pin exists to prevent.
    expect((await jobRow(JOB_ID))?.provider_pin).toBe("fish");
  });

  it("passes the pin and disables per-call fallback for a pinned book", async () => {
    await seedCloneJob("A sentence. ".repeat(40));
    await execute(`UPDATE jobs SET provider_pin = 'fish' WHERE id = ?`, [JOB_ID]);
    const fake = await fakeAdapter();

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });

    expect(fake.calls.length).toBeGreaterThan(0);
    expect(fake.calls[0]!.cloneProviderPin).toBe("fish");
    expect(fake.calls[0]!.allowFallback).toBe(false);
    expect(fake.calls[0]!.jobId).toBe(JOB_ID);
  });

  it("re-pins a legacy drama3 row to a real engine", async () => {
    await seedCloneJob("A sentence. ".repeat(40));
    await execute(`UPDATE jobs SET provider_pin = 'drama3' WHERE id = ?`, [JOB_ID]);
    const fake = await fakeAdapter();

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });

    // Drama 3 is no longer called. The row is rewritten to direct Fish, which
    // is the account that trained this clone, so it is still the same voice.
    expect((await jobRow(JOB_ID))?.provider_pin).toBe("fish");
    expect(fake.calls.every((call) => call.cloneProviderPin !== "drama3")).toBe(true);
  });

  it("retries an OmniVoice 5xx, then fails when Fish is not configured", async () => {
    process.env.OMNIVOICE_TTS_URL =
      "https://acme--echomancer-omnivoice-synthesize-batch.modal.run";
    process.env.OMNIVOICE_TOKEN = "omni-token";
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      const href = String(url);
      if (href.includes("omnivoice")) {
        return new Response(JSON.stringify({ error: "boom" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`unexpected ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    await seedCloneJob("A sentence. ".repeat(40));
    await fakeAdapter();

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const first = await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });

    expect(first.deferred).toBe(true);
    const held = await jobRow(JOB_ID);
    expect(held?.provider_pin).toBe("omnivoice");
    expect(String(held?.warning ?? "")).not.toContain("OmniVoice did not finish");
    expect(fetchMock.mock.calls.some((call) => String(call[0]).includes("ready"))).toBe(false);

    await execute(
      `UPDATE jobs SET clone_wait_started_at = unixepoch() - 120,
         sched_not_before = unixepoch() - 1
       WHERE id = ?`,
      [JOB_ID]
    );
    const second = await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });
    expect(second.done).toBe(true);
    const moved = await jobRow(JOB_ID);
    expect(moved?.status).toBe("failed");
    expect(moved?.provider_pin).toBe("omnivoice");
    expect(moved?.error_message).toBe(CLONE_ENGINE_FAILED);
    expect(fetchMock.mock.calls.some((call) => String(call[0]).includes("ready"))).toBe(false);
  });

  it("fails an OmniVoice book after the retry even when Fish is configured", async () => {
    process.env.FISH_API_KEY = "test-fish";
    process.env.OMNIVOICE_TTS_URL =
      "https://acme--echomancer-omnivoice-synthesize-batch.modal.run";
    process.env.OMNIVOICE_TOKEN = "omni-token";
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      const href = String(url);
      if (href.includes("omnivoice")) {
        return new Response(JSON.stringify({ error: "boom" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`unexpected ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    await seedCloneJob("A sentence. ".repeat(40));
    await fakeAdapter();
    await execute(
      `UPDATE jobs SET provider_pin = 'omnivoice',
         clone_wait_started_at = unixepoch() - 120
       WHERE id = ?`,
      [JOB_ID]
    );

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });

    const row = await jobRow(JOB_ID);
    expect(row?.status).toBe("failed");
    expect(row?.provider_pin).toBe("omnivoice");
    expect(row?.error_message).toBe(CLONE_ENGINE_FAILED);
    expect(warn.mock.calls.map((call) => call.join(" ")).join("\n")).toMatch(
      /stopping the book/
    );
    expect(fetchMock.mock.calls.some((call) => String(call[0]).includes("ready"))).toBe(false);
    delete process.env.FISH_API_KEY;
  });

  it("synthesizes a legacy Fish-id clone on OmniVoice with no FISH_API_KEY", async () => {
    delete process.env.FISH_API_KEY;
    process.env.OMNIVOICE_TTS_URL =
      "https://acme--echomancer-omnivoice-synthesize-batch.modal.run";
    process.env.OMNIVOICE_TOKEN = "omni-token";
    vi.stubEnv("TTS_SECTION_CACHE", "1");
    vi.stubEnv("OMNIVOICE_SECTION_QA", "0");
    await seedCloneJob("A sentence. ".repeat(40));
    await fakeAdapter();
    const audio = fakeMp3(2048, 13);
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      const href = String(url);
      if (href.includes("fish.audio")) {
        throw new Error("Fish must not speak this clone");
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        items?: Array<{ key: string }>;
      };
      return Response.json({
        items: (body.items ?? []).map(({ key }) => ({
          key,
          audio_b64: audio.toString("base64"),
          duration_s: 4,
          duration_ms: 4000,
          pauses_capped: true,
          premastered: true,
        })),
        pauses_capped: true,
        premastered: true,
        edge_trim: "edge55",
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });

    const row = await jobRow(JOB_ID);
    expect(row?.provider_pin).toBe("omnivoice");
    expect(fetchMock.mock.calls.some((call) => String(call[0]).includes("omnivoice"))).toBe(
      true
    );
    expect(fetchMock.mock.calls.some((call) => String(call[0]).includes("fish.audio"))).toBe(
      false
    );
  });

  it("posts a cold OmniVoice render directly and keeps the pin on timeout", async () => {
    process.env.OMNIVOICE_TTS_URL =
      "https://acme--echomancer-omnivoice-synthesize-batch.modal.run";
    process.env.OMNIVOICE_TOKEN = "omni-token";
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      const href = String(url);
      if (href.includes("omnivoice")) {
        const err = new Error("The operation was aborted due to timeout");
        err.name = "TimeoutError";
        throw err;
      }
      throw new Error(`unexpected ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    await seedCloneJob("A sentence. ".repeat(40));
    await fakeAdapter();

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const result = await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });

    expect(result.deferred).toBe(true);
    const row = await jobRow(JOB_ID);
    expect(row?.provider_pin).toBe("omnivoice");
    expect(String(row?.warning ?? "")).not.toContain("OmniVoice");
    expect(row?.status).toBe("queued");
    expect(row?.processing_lease_token).toBeNull();
    expect(Number(row?.sched_not_before ?? 0)).toBeGreaterThan(Math.floor(Date.now() / 1000));
    // No browser prewarm is active. Prep starts one warm (the prep hold),
    // and the cold render is the only render POST after it.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const bodies = fetchMock.mock.calls.map((call) =>
      JSON.parse(String((call[1] as RequestInit | undefined)?.body))
    );
    expect(bodies.filter((body) => body.warm === true)).toEqual([{ warm: true }]);
    const renderBody = bodies.find((body) => Array.isArray(body.items));
    expect(renderBody).toMatchObject({
      items: [expect.objectContaining({ key: "0", text: expect.any(String) })],
      reference_audio_base64: expect.any(String),
    });
    expect(renderBody?.warm).toBeUndefined();
  });

  it.each([false, true])("packs the OmniVoice opening (existing outline: %s)", async (existing) => {
    vi.stubEnv("OMNIVOICE_TTS_URL", "https://acme--echomancer-omnivoice-synthesize-batch.modal.run");
    vi.stubEnv("OMNIVOICE_TOKEN", "omni-token");
    vi.stubEnv("OMNIVOICE_SECTION_CHARS", "2500");
    const opening = [
      "The old road curved around the foot of the hill.",
      "A narrow creek ran beside it, clear enough to show the stones beneath the current.",
      "Mara stopped at the bridge and listened to the water as it passed through the reeds.",
      "There was no wind, and the smoke from the houses rose straight into the morning sky.",
      "She had taken this path many times before, but that day the village felt unusually quiet.",
    ].join(" ");
    const continuation = [
      "At the far end of the bridge she noticed a man setting out baskets for the market, one at a time, in a neat row along the wall.",
      "He lifted a hand as she drew near and asked whether she had seen the boats come in that morning.",
      "She shook her head and pointed toward the harbor, where the first light was beginning to touch the rooftops.",
    ].join(" ");
    const text = [opening, ...Array<string>(30).fill(continuation)].join("\n\n");
    await seedCloneJob(text);
    const legacy = existing ? await buildAndPersistFrozenScript(JOB_ID, {
      rawText: text,
      maxChars: 2500,
      hardMaxChars: 2500,
      firstSectionMaxChars: 1500,
    }) : null;

    const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(
      new DOMException("The operation timed out", "TimeoutError")
    );
    vi.stubGlobal("fetch", fetchMock);
    await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });

    const frozen = await loadFrozenScriptWhenPersisted();
    const first = frozen.sections[0]!.text;
    if (legacy) {
      expect(first.length).toBeGreaterThan(1000);
      expect(frozen.sections).toEqual(legacy.sections);
    } else {
      // Section 0 closes on its first sentence, so the opening is its own
      // short passage. Section 1 stays inside that playback window; later
      // sections keep the steady target.
      expect(first).toMatch(/\.$/);
      expect(first.split(/\s+/).length).toBeLessThan(80);
      expect(frozen.sections[1]!.text.length).toBeLessThanOrEqual(
        OMNIVOICE_SECOND_SECTION_CHARS
      );
      expect(frozen.sections[1]!.text.length).toBeGreaterThan(
        OMNIVOICE_OPENING_SECTION_CHARS
      );
      expect(frozen.sections[2]!.text.length).toBeGreaterThan(
        OMNIVOICE_SECOND_SECTION_CHARS
      );
      expect(frozen.sections.every(({ text }) => text.length <= 2500)).toBe(true);
    }
    const joined = frozen.sections.map(({ text }) => text).join(" ");
    expect(joined.replace(/\s+/g, " ")).toBe(text.replace(/\s+/g, " "));
    const renderBodies = fetchMock.mock.calls
      .map((call) => JSON.parse(String(call[1]?.body as BodyInit)))
      .filter((body) => Array.isArray(body.items));
    expect(renderBodies).toHaveLength(1);
    expect(renderBodies[0].items).toMatchObject([{ key: "0", text: first }]);
  });

  it("sends continuous prose and real paragraph breaks to OmniVoice", async () => {
    vi.stubEnv("OMNIVOICE_TTS_URL", "https://acme--echomancer-omnivoice-synthesize-batch.modal.run");
    vi.stubEnv("OMNIVOICE_TOKEN", "omni-token");
    vi.stubEnv("OMNIVOICE_SECTION_CHARS", "2500");
    const sentence = "Mara stopped at the bridge and listened to the water below.";
    const prose = Array<string>(22).fill(sentence).join(" ");
    const paragraph = "Across the harbor, the town was waking.";
    await seedCloneJob(`${prose}\n\n${paragraph}`);
    const audio = fakeMp3(2048, 13);
    vi.spyOn(omniSilence, "capOmniVoicePauses").mockResolvedValue({ audio, durationSec: 4 });
    vi.stubEnv("TTS_SECTION_CACHE", "1");
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.items[0]?.key === "1") throw new DOMException("The operation timed out", "TimeoutError");
      return Response.json({ items: [{ key: "0", audio_b64: audio.toString("base64"), duration_s: 4 }] });
    });
    vi.stubGlobal("fetch", fetchMock);

    await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });

    const renderBodies = fetchMock.mock.calls
      .map((call) => JSON.parse(String((call[1] as RequestInit | undefined)?.body)))
      .filter((body) => Array.isArray(body.items));
    const first = renderBodies[0].items[0];
    const next = renderBodies[1].items[0];
    // The opening is a short *passage*, not a one-line title: it closes on a
    // sentence boundary at the opening target, so it is real listening time
    // while the rest of the book renders.
    expect(first.text).toMatch(/[.?!]$/);
    expect(first.text.length).toBeGreaterThan(80);
    expect(first.text.length).toBeLessThanOrEqual(OMNIVOICE_OPENING_SECTION_CHARS);
    expect(OMNIVOICE_OPENING_SECTION_CHARS).toBe(300);
    expect(next.text.length).toBeLessThanOrEqual(OMNIVOICE_SECOND_SECTION_CHARS);
    // Every word of the book is still spoken exactly once, in order.
    // Section 1 timed out, so the tick held the book and returned before
    // its deferred frozen-script persist landed; wait for that persist.
    const frozen = await loadFrozenScriptWhenPersisted();
    expect(frozen.sections.map(({ text }) => text).join(" ").replace(/\s+/g, " ")).toBe(
      `${prose} ${paragraph}`.replace(/\s+/g, " ")
    );
  });

  it("renders section 1 alone when section 0 is already stored", async () => {
    process.env.OMNIVOICE_TTS_URL =
      "https://acme--echomancer-omnivoice-synthesize-batch.modal.run";
    process.env.OMNIVOICE_TOKEN = "omni-token";
    vi.stubEnv("OMNIVOICE_SECTION_CHARS", "800");
    vi.stubEnv("TTS_SECTION_CACHE", "1");
    vi.stubEnv("OMNIVOICE_BATCH_SIZE", "6");
    vi.stubEnv("OMNIVOICE_SECTION_QA", "0");
    // Unique paragraphs: identical texts share a cache key, so a repeated
    // paragraph would come back as a cache hit instead of a dispatch.
    const paragraph = (day: number) =>
      Array<string>(9)
        .fill(
          `Mara stopped at the bridge on day ${day} and listened to the water as it passed through the reeds.`
        )
        .join(" ");
    const text = Array.from({ length: 10 }, (_, day) => paragraph(day + 1)).join("\n\n");
    await seedCloneJob(text);
    // Section 0 is already stored, so this tick's pending list starts at
    // 1. Its first OmniVoice dispatch is still the section the listener
    // is waiting on.
    const outline = await buildAndPersistFrozenScript(JOB_ID, {
      rawText: text,
      maxChars: 800,
      hardMaxChars: 800,
      firstSectionMaxChars: 800,
    });
    expect(outline.sections.length).toBeGreaterThan(3);
    await execute(
      `UPDATE jobs SET total_sections = ?, segments_json = ?,
         next_section_index = 1, first_section_at = unixepoch()
       WHERE id = ?`,
      [
        outline.sections.length,
        JSON.stringify([
          {
            index: 0,
            path: `audiobooks/${JOB_ID}/sections/0000.mp3`,
            status: "ready",
            contentType: "audio/mpeg",
            durationSeconds: 7.8,
          },
        ]),
        JOB_ID,
      ]
    );
    const audio = fakeMp3(2048, 13);
    vi.spyOn(omniSilence, "capOmniVoicePauses").mockImplementation(async (buf) => ({ audio: buf, durationSec: null }));
    // Publish each take as ready with a realistic duration, as the batched
    // call test below does. The stored 7.8 s opening earns no guaranteed
    // buffer on this resumed tick, so without fresh ready sections the
    // adaptive width correctly stays at one row and this test would
    // measure a fixture artifact instead of the dispatch rule.
    vi.spyOn(sectionPublish, "commitSectionAudio").mockImplementation(
      async ({ jobId, index, audio: take, contentType }) => {
        const filename = `${String(index).padStart(4, "0")}.mp3`;
        const uploaded = await uploadTestFile(
          `audiobooks/${jobId}`,
          `sections/${filename}`,
          take,
          contentType
        );
        return {
          ready: true,
          path: uploaded.path,
          contentType,
          durationSeconds: 48,
          mastered: true,
        };
      }
    );
    const renderedKeys: string[] = [];
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (!Array.isArray(body.items)) {
        return Response.json({ ok: true, warm: true });
      }
      // Let the previous renders publish before answering, mirroring a
      // real render taking seconds while the last take lands beside it.
      for (let attempt = 0; renderedKeys.length > 0 && attempt < 500; attempt += 1) {
        const row = await jobRow(JOB_ID);
        const segments = JSON.parse(String(row?.segments_json ?? "[]")) as Array<{
          index: number;
          status: string;
        }>;
        const ready = new Set(
          segments.filter((segment) => segment.status === "ready").map((s) => s.index)
        );
        if (renderedKeys.every((key) => ready.has(Number(key)))) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      renderedKeys.push(...body.items.map(({ key }: { key: string }) => key));
      return Response.json({
        // A duration proportional to the text, like a real take. A constant
        // 4 s clip would trip the duration-drift retake on every long
        // section and add a render that is not a dispatch.
        items: body.items.map(({ key, text }: { key: string; text: string }) => ({
          key,
          audio_b64: audio.toString("base64"),
          duration_s: Math.max(1, text.length / 15),
        })),
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await processTakehomeTick(JOB_ID);

    const renders = fetchMock.mock.calls
      .map((call) => JSON.parse(String((call[1] as RequestInit | undefined)?.body)))
      .filter((body) => Array.isArray(body.items));
    // Playback resumes right after the ~7.8 s opening, so section 1 must
    // land on its own. Batching it with 2-6 would stall the listener until
    // every row in that page finished.
    expect(renders[0]!.items).toHaveLength(1);
    expect(renders[0]!.items[0].key).toBe("1");
    // Only after it has rendered do the remaining sections batch.
    const later = renders.slice(1).flatMap((body) =>
      body.items.map((item: { key: string }) => item.key)
    );
    expect(later.length).toBeGreaterThan(1);
    expect(renders.slice(1).some((body) => body.items.length > 1)).toBe(true);
    expect(later).not.toContain("1");
  });

  it("renders later OmniVoice sections in one batched call instead of one POST each", async () => {
    process.env.OMNIVOICE_TTS_URL =
      "https://acme--echomancer-omnivoice-synthesize-batch.modal.run";
    process.env.OMNIVOICE_TOKEN = "omni-token";
    vi.stubEnv("OMNIVOICE_SECTION_CHARS", "800");
    vi.stubEnv("TTS_SECTION_CACHE", "1");
    // The page default, so a host override cannot shrink this to 1.
    vi.stubEnv("OMNIVOICE_BATCH_SIZE", "6");
    // This test is about dispatch width. The fixture answers every row with
    // the same 4 s clip, so the detached transcript QA would re-render a
    // long section and add a POST that is not a dispatch.
    vi.stubEnv("OMNIVOICE_SECTION_QA", "0");
    // Five steady sections behind the short opening. One POST per section
    // is what made job 252d55ad spend 85 s across five sections.
    const paragraph = Array<string>(9).fill(
      "Mara stopped at the bridge and listened to the water as it passed through the reeds."
    ).join(" ");
    await seedCloneJob(Array<string>(10).fill(paragraph).join("\n\n"));
    const audio = fakeMp3(2048, 13);
    vi.spyOn(omniSilence, "capOmniVoicePauses").mockImplementation(async (buf) => ({ audio: buf, durationSec: null }));
    // Publish each take as ready with a realistic duration. Without this
    // the fake clip masters through CPU tasks and stays `mastering`, so no
    // audio is buffered ahead of the playhead and the adaptive width
    // correctly stays at one row — the opposite of what this test measures.
    vi.spyOn(sectionPublish, "commitSectionAudio").mockImplementation(
      async ({ jobId, index, audio: take, contentType }) => {
        const filename = `${String(index).padStart(4, "0")}.mp3`;
        const uploaded = await uploadTestFile(
          `audiobooks/${jobId}`,
          `sections/${filename}`,
          take,
          contentType
        );
        return {
          ready: true,
          path: uploaded.path,
          contentType,
          durationSeconds: 48,
          mastered: true,
        };
      }
    );
    const renderedKeys: string[] = [];
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      // A warm POST ({ warm: true }) has no items to render.
      if (!Array.isArray(body.items)) {
        return Response.json({ ok: true, warm: true });
      }
      // A real render takes seconds while the previous call publishes
      // beside it, so the buffered audio the adaptive width reads has
      // landed by the next decision. An instant mock would outrun every
      // publish and pin the width at one row. Wait for the previous
      // renders to be published before answering this one.
      for (let attempt = 0; renderedKeys.length > 0 && attempt < 500; attempt += 1) {
        const row = await jobRow(JOB_ID);
        const segments = JSON.parse(String(row?.segments_json ?? "[]")) as Array<{
          index: number;
          status: string;
        }>;
        const ready = new Set(
          segments.filter((segment) => segment.status === "ready").map((s) => s.index)
        );
        if (renderedKeys.every((key) => ready.has(Number(key)))) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      renderedKeys.push(...body.items.map(({ key }: { key: string }) => key));
      return Response.json({
        // A duration proportional to the text, like a real take. A constant
        // 4 s clip would trip the duration-drift retake on every long
        // section and add a render that is not a dispatch.
        items: body.items.map(({ key, text }: { key: string; text: string }) => ({
          key,
          audio_b64: audio.toString("base64"),
          duration_s: Math.max(1, text.length / 15),
        })),
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await processTakehomeTick(JOB_ID);

    const renders = fetchMock.mock.calls
      .map((call) => JSON.parse(String((call[1] as RequestInit | undefined)?.body)))
      .filter((body) => Array.isArray(body.items));
    // The opening is its own call so first audio is not held for a page.
    expect(renders[0]!.items).toHaveLength(1);
    expect(renders[0]!.items[0].key).toBe("0");
    // Everything after it is batched, so the book is not a serial POST loop.
    const batched = renders.slice(1).flatMap((body) => body.items.map((item: { key: string }) => item.key));
    expect(batched.length).toBeGreaterThan(1);
    expect(renders.slice(1).some((body) => body.items.length > 1)).toBe(true);
    // No call is wider than the contract page the app is allowed to send.
    expect(Math.max(...renders.map((body) => body.items.length))).toBe(OMNIVOICE_BATCH_DEFAULT);
    // Every section is dispatched exactly once by the chain. A repeat of an
    // index is the one duration-drift retake `settleTakeWithoutTranscript`
    // is allowed to make, so count dispatches, not POSTs: a retake is a
    // single row and never widens a page.
    const retakes = batched.length - new Set(batched).size;
    expect(retakes).toBeLessThanOrEqual(1);
    if (retakes === 1) {
      const repeated = batched.find((key, at) => batched.indexOf(key) !== at)!;
      const retakeCalls = renders.filter(
        (body) => body.items.length === 1 && body.items[0].key === repeated
      );
      expect(retakeCalls.length).toBeGreaterThan(1);
    }
  }, 30_000);

  it("widens OmniVoice batches from buffered audio: 40s ahead at 10s a section sends two rows, then six", async () => {
    process.env.OMNIVOICE_TTS_URL =
      "https://acme--echomancer-omnivoice-synthesize-batch.modal.run";
    process.env.OMNIVOICE_TOKEN = "omni-token";
    vi.stubEnv("OMNIVOICE_SECTION_CHARS", "800");
    vi.stubEnv("TTS_SECTION_CACHE", "1");
    vi.stubEnv("OMNIVOICE_BATCH_SIZE", "6");
    vi.stubEnv("OMNIVOICE_SECTION_QA", "0");
    // The Moby-Dick shape (`job 252d55ad`): a short stored opening, then a
    // long book behind it. The opening here is section 0 at 7.8 s, already
    // stored, so this tick's solos are sections 1 and 2.
    // Each paragraph is unique: identical section texts share one cache
    // key, so a repeated paragraph would be a cache hit after its first
    // render instead of a dispatch whose width this test measures.
    const paragraph = (day: number) =>
      Array<string>(9)
        .fill(
          `Mara stopped at the bridge on day ${day} and listened to the water as it passed through the reeds.`
        )
        .join(" ");
    const text = Array.from({ length: 24 }, (_, day) => paragraph(day + 1)).join("\n\n");
    await seedCloneJob(text);
    const outline = await buildAndPersistFrozenScript(JOB_ID, {
      rawText: text,
      maxChars: 800,
      hardMaxChars: 800,
      firstSectionMaxChars: 800,
    });
    expect(outline.sections.length).toBeGreaterThanOrEqual(16);
    await execute(
      `UPDATE jobs SET total_sections = ?, segments_json = ?,
         next_section_index = 1, first_section_at = unixepoch()
       WHERE id = ?`,
      [
        outline.sections.length,
        JSON.stringify([
          {
            index: 0,
            path: `audiobooks/${JOB_ID}/sections/0000.mp3`,
            status: "ready",
            contentType: "audio/mpeg",
            durationSeconds: 7.8,
          },
        ]),
        JOB_ID,
      ]
    );
    await fakeAdapter();
    const audio = fakeMp3(2048, 13);
    vi.spyOn(omniSilence, "capOmniVoicePauses").mockImplementation(async (buf) => ({
      audio: buf,
      durationSec: null,
    }));
    // Every rendered section publishes as a 60 s take, so the buffered
    // audio ahead of the playhead is known exactly at each decision.
    vi.spyOn(sectionPublish, "commitSectionAudio").mockImplementation(
      async ({ jobId, index, audio: take, contentType }) => {
        const filename = `${String(index).padStart(4, "0")}.mp3`;
        const uploaded = await uploadTestFile(
          `audiobooks/${jobId}`,
          `sections/${filename}`,
          take,
          contentType
        );
        return {
          ready: true,
          path: uploaded.path,
          contentType,
          durationSeconds: 60,
          mastered: true,
        };
      }
    );

    // A fake wall clock that only moves inside the fetch mock, by exactly
    // 10 s per rendered row. Measured speed is therefore 10 s/section and
    // elapsed-since-first-ready is exact, while real async publish work
    // still overlaps the next render as it does against the GPU.
    let fakeNow = Date.now();
    const readyInDb = async () => {
      const row = await jobRow(JOB_ID);
      const segments = JSON.parse(String(row?.segments_json ?? "[]")) as Array<{
        index: number;
        status: string;
      }>;
      return new Set(
        segments.filter((segment) => segment.status === "ready").map((s) => s.index)
      );
    };
    const waitForReady = async (indexes: number[]) => {
      for (let i = 0; i < 500; i += 1) {
        const ready = await readyInDb();
        if (indexes.every((index) => ready.has(index))) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`timed out waiting for published sections ${indexes.join(",")}`);
    };
    let renderCalls = 0;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        warm?: boolean;
        items?: Array<{ key: string; text: string }>;
      };
      if (!Array.isArray(body.items)) {
        return Response.json({ ok: true, warm: true });
      }
      renderCalls += 1;
      // The previous call's publish overlaps this render. Wait for it in
      // real time, then charge this render its 10 s per row.
      if (renderCalls === 2) await waitForReady([1]);
      else if (renderCalls === 3) await waitForReady([2]);
      else if (renderCalls === 4) await waitForReady([3, 4]);
      else if (renderCalls === 5) await waitForReady([5, 6, 7, 8]);
      fakeNow += body.items.length * 10_000;
      return Response.json({
        items: body.items.map(({ key, text }) => ({
          key,
          audio_b64: audio.toString("base64"),
          duration_s: Math.max(1, text.length / 15),
        })),
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const logs: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      await processTakehomeTick(JOB_ID);
    } finally {
      nowSpy.mockRestore();
      logSpy.mockRestore();
    }

    const renders = fetchMock.mock.calls
      .map((call) => JSON.parse(String((call[1] as RequestInit | undefined)?.body)))
      .filter((body) => Array.isArray(body.items));
    const widths = renders.map((body) => body.items.length);
    // Solos first, then the adaptive widths: at the third call the buffer
    // is the 60 s this tick has published (section 1) minus 20 elapsed =
    // 40 s ahead, and Math.floor(40 * 0.5 / 10) is two rows. The stored
    // 7.8 s opening earns nothing (see the log assertion below). By the
    // fifth call the published sections have grown the buffer past
    // 120 s, so the width reaches the configured six-row page.
    expect(widths.slice(0, 5)).toEqual([1, 1, 2, 4, 6]);
    const dispatched = renders
      .slice(0, 5)
      .flatMap((body) => body.items.map((item: { key: string }) => item.key));
    expect(dispatched).toEqual(
      Array.from({ length: 14 }, (_, index) => String(index + 1))
    );
    const dispatchLogs = logs.filter((line) => line.includes("omnivoice dispatch"));
    expect(dispatchLogs[2]).toContain("batch=2");
    // The stored 7.8 s opening was ready before this tick, so it earns no
    // guaranteed buffer: the listener may already have played it. Only
    // section 1, rendered by this tick, counts — 60 s published minus
    // the 20 s elapsed since the tick started.
    expect(dispatchLogs[2]).toContain("buffered_ahead_sec=40.0");
    expect(dispatchLogs[2]).toContain("measured_sec_per_section=10.000");
    expect(dispatchLogs[4]).toContain("batch=6");
    expect(Math.max(...widths)).toBe(OMNIVOICE_BATCH_DEFAULT);
  }, 30_000);

  it("does not widen on an unsafe batch when a resumed tick inherits hours of ready audio", async () => {
    process.env.OMNIVOICE_TTS_URL =
      "https://acme--echomancer-omnivoice-synthesize-batch.modal.run";
    process.env.OMNIVOICE_TOKEN = "omni-token";
    vi.stubEnv("OMNIVOICE_SECTION_CHARS", "800");
    vi.stubEnv("TTS_SECTION_CACHE", "1");
    vi.stubEnv("OMNIVOICE_BATCH_SIZE", "6");
    vi.stubEnv("OMNIVOICE_SECTION_QA", "0");
    // A resumed book: sections 0-5 (600 s each) were already ready before
    // this tick began, so 3,600 s of audio sits in segments_json. None of
    // it is guaranteed buffer ahead of the playhead — the listener may be
    // at the very end of section 5, which would leave nothing to play
    // while a wide batch renders. Only sections this tick renders may
    // widen the page.
    const paragraph = (day: number) =>
      Array<string>(9)
        .fill(
          `Mara stopped at the bridge on day ${day} and listened to the water as it passed through the reeds.`
        )
        .join(" ");
    const text = Array.from({ length: 30 }, (_, day) => paragraph(day + 1)).join("\n\n");
    await seedCloneJob(text);
    const outline = await buildAndPersistFrozenScript(JOB_ID, {
      rawText: text,
      maxChars: 800,
      hardMaxChars: 800,
      firstSectionMaxChars: 800,
    });
    expect(outline.sections.length).toBeGreaterThanOrEqual(26);
    await execute(
      `UPDATE jobs SET total_sections = ?, segments_json = ?,
         next_section_index = 6, first_section_at = unixepoch()
       WHERE id = ?`,
      [
        outline.sections.length,
        JSON.stringify(
          Array.from({ length: 6 }, (_, index) => ({
            index,
            path: `audiobooks/${JOB_ID}/sections/000${index}.mp3`,
            status: "ready",
            contentType: "audio/mpeg",
            durationSeconds: 600,
          }))
        ),
        JOB_ID,
      ]
    );
    await fakeAdapter();
    const audio = fakeMp3(2048, 13);
    vi.spyOn(omniSilence, "capOmniVoicePauses").mockImplementation(async (buf) => ({
      audio: buf,
      durationSec: null,
    }));
    // Every section this tick renders publishes as a 60 s take.
    vi.spyOn(sectionPublish, "commitSectionAudio").mockImplementation(
      async ({ jobId, index, audio: take, contentType }) => {
        const filename = `${String(index).padStart(4, "0")}.mp3`;
        const uploaded = await uploadTestFile(
          `audiobooks/${jobId}`,
          `sections/${filename}`,
          take,
          contentType
        );
        return {
          ready: true,
          path: uploaded.path,
          contentType,
          durationSeconds: 60,
          mastered: true,
        };
      }
    );

    // The same fake wall clock as the widens test: exactly 10 s charged
    // per rendered row, so measured speed is 10 s/section.
    let fakeNow = Date.now();
    const readyInDb = async () => {
      const row = await jobRow(JOB_ID);
      const segments = JSON.parse(String(row?.segments_json ?? "[]")) as Array<{
        index: number;
        status: string;
      }>;
      return new Set(
        segments.filter((segment) => segment.status === "ready").map((s) => s.index)
      );
    };
    const waitForReady = async (indexes: number[]) => {
      for (let i = 0; i < 500; i += 1) {
        const ready = await readyInDb();
        if (indexes.every((index) => ready.has(index))) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`timed out waiting for published sections ${indexes.join(",")}`);
    };
    let renderCalls = 0;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        warm?: boolean;
        items?: Array<{ key: string; text: string }>;
      };
      if (!Array.isArray(body.items)) {
        return Response.json({ ok: true, warm: true });
      }
      renderCalls += 1;
      if (renderCalls === 2) await waitForReady([6]);
      else if (renderCalls === 3) await waitForReady([7]);
      else if (renderCalls === 4) await waitForReady([8, 9]);
      else if (renderCalls === 5) await waitForReady([10, 11, 12, 13]);
      fakeNow += body.items.length * 10_000;
      return Response.json({
        items: body.items.map(({ key, text }) => ({
          key,
          audio_b64: audio.toString("base64"),
          duration_s: Math.max(1, text.length / 15),
        })),
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const logs: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      await processTakehomeTick(JOB_ID);
    } finally {
      nowSpy.mockRestore();
      logSpy.mockRestore();
    }

    const renders = fetchMock.mock.calls
      .map((call) => JSON.parse(String((call[1] as RequestInit | undefined)?.body)))
      .filter((body) => Array.isArray(body.items));
    const widths = renders.map((body) => body.items.length);
    // Counting the inherited 3,600 s would send six rows at the third
    // call. Counting only fresh audio sends solos, then two rows
    // (60 s published by this tick minus 20 s elapsed = 40 s ahead at
    // 10 s/section), then four, and only reaches the six-row page once
    // this tick's own buffer is deep enough.
    expect(widths.slice(0, 5)).toEqual([1, 1, 2, 4, 6]);
    const dispatched = renders
      .slice(0, 5)
      .flatMap((body) => body.items.map((item: { key: string }) => item.key));
    expect(dispatched).toEqual(
      Array.from({ length: 14 }, (_, index) => String(index + 6))
    );
    const dispatchLogs = logs.filter((line) => line.includes("omnivoice dispatch"));
    expect(dispatchLogs[0]).toContain("batch=1");
    expect(dispatchLogs[0]).toContain("buffered_ahead_sec=0.0");
    expect(dispatchLogs[2]).toContain("batch=2");
    expect(dispatchLogs[2]).toContain("buffered_ahead_sec=40.0");
    expect(dispatchLogs[2]).toContain("measured_sec_per_section=10.000");
    expect(dispatchLogs[4]).toContain("batch=6");
    expect(Math.max(...widths)).toBe(OMNIVOICE_BATCH_DEFAULT);
  }, 30_000);

  it("publishes the next OmniVoice section while the opening cache upload is blocked", async () => {
    process.env.TTS_SECTION_CACHE = "1";
    process.env.OMNIVOICE_TTS_URL =
      "https://acme--echomancer-omnivoice-synthesize-batch.modal.run";
    process.env.OMNIVOICE_TOKEN = "omni-token";
    vi.stubEnv("OMNIVOICE_SECTION_CHARS", "2500");
    const text = Array<string>(22).fill(
      "Mara stopped at the bridge and listened to the water as it passed through the reeds."
    ).join(" ");
    await seedCloneJob(text);
    const adapter = await fakeAdapter();
    const audio = fakeMp3(2048, 13);
    vi.spyOn(omniSilence, "capOmniVoicePauses").mockResolvedValue({ audio, durationSec: 4 });
    const originalWrite = sectionCache.rewriteSectionCacheTake;
    const uploadStarted = Promise.withResolvers<void>();
    const read = vi.spyOn(sectionCache, "readSectionCache");
    const finishUpload = Promise.withResolvers<void>();
    const openingStored = Promise.withResolvers<void>();
    const write = vi.spyOn(sectionCache, "rewriteSectionCacheTake").mockImplementation(async (opts) => {
      if (write.mock.calls.length === 1) {
        uploadStarted.resolve();
        await finishUpload.promise;
        try {
          return await originalWrite(opts);
        } finally {
          openingStored.resolve();
        }
      }
      return originalWrite(opts);
    });
    const enterMaster = vi.spyOn(sectionPublish, "commitSectionAudio").mockImplementation(
      async ({ jobId, index, audio, contentType }) => {
        const filename = `${String(index).padStart(4, "0")}.mp3`;
        const uploaded = await uploadTestFile(`audiobooks/${jobId}`, `sections/${filename}`, audio, contentType);
        return {
          ready: true,
          path: uploaded.path,
          contentType,
          durationSeconds: 4,
          mastered: true,
        };
      });
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      if (String(url) !== process.env.OMNIVOICE_TTS_URL) throw new Error(`unexpected ${String(url)}`);
      const body = JSON.parse(String(init?.body ?? "{}"));
      return Response.json({
        items: body.items.map(({ key }: { key: string }) => ({ key, audio_b64: audio.toString("base64"), duration_s: 4 })),
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const tick = processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });
    try {
      await Promise.race([
        uploadStarted.promise,
        tick.then(() => { throw new Error("Tick finished before staging the opening take"); }),
      ]);
      await vi.waitFor(async () => {
        const row = await jobRow(JOB_ID);
        expect(JSON.parse(String(row?.segments_json))).toEqual(expect.arrayContaining([
          expect.objectContaining({ index: 0, status: "ready" }),
          expect.objectContaining({ index: 1, status: "ready" }),
        ]));
        expect(row?.processing_lease_token).toBeNull();
      });
      expect(enterMaster.mock.calls.map(([section]) => section.index)).toEqual(
        expect.arrayContaining([0, 1])
      );
      // Opening sections render alone. No job-start warm when none is active.
      const renders = fetchMock.mock.calls
        .map((call) => JSON.parse(String((call[1] as RequestInit | undefined)?.body)))
        .filter((body) => Array.isArray(body.items));
      expect(renders.length).toBeGreaterThanOrEqual(2);
      expect(renders[0]!.items).toHaveLength(1);
      expect(renders[0]!.items[0].key).toBe("0");
      expect(renders[1]!.items).toHaveLength(1);
      expect(renders[1]!.items[0].key).toBe("1");
      expect(adapter.calls).toHaveLength(0);
    } finally {
      finishUpload.resolve();
      await tick;
      if (write.mock.calls.length > 0) await openingStored.promise;
    }
    expect(write.mock.calls.length).toBeGreaterThanOrEqual(2);
    const openingCacheKey = write.mock.calls[0]![0].key;
    expect(read.mock.calls.filter(([key]) => key === openingCacheKey)).toHaveLength(1);
  });

  it("joins a user's in-flight OmniVoice warm before rendering", async () => {
    process.env.OMNIVOICE_TTS_URL =
      "https://acme--echomancer-omnivoice-synthesize-batch.modal.run";
    process.env.OMNIVOICE_TOKEN = "omni-token";
    const warmResponse = Promise.withResolvers<Response>();
    const requests: string[] = [];
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      if (String(url) !== process.env.OMNIVOICE_TTS_URL) {
        throw new Error(`unexpected ${String(url)}`);
      }
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.warm === true) {
        requests.push("warm");
        return warmResponse.promise;
      }
      requests.push("render");
      return new Response(JSON.stringify({ error: "boom" }), { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);
    await seedCloneJob("A sentence. ".repeat(40));
    await fakeAdapter();

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const warm = omniPrewarm.beginOmniVoicePrewarm(SIGNED_IN_A);
    const tick = processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });
    try {
      // The tick waits on the in-flight warm instead of posting a render.
      await vi.waitFor(() => expect(requests).toEqual(["warm"]), { timeout: 4_000 });
      expect(requests).not.toContain("render");
    } finally {
      warmResponse.resolve(new Response(JSON.stringify({ ok: true, warm: true })));
      await Promise.all([warm, tick]);
    }
    expect(requests).toEqual(["warm", "render"]);
    expect((await tick).deferred).toBe(true);
  });

  it("aborts an in-flight OmniVoice call when the book is cancelled", async () => {
    process.env.OMNIVOICE_TTS_URL =
      "https://acme--echomancer-omnivoice-synthesize-batch.modal.run";
    process.env.OMNIVOICE_TOKEN = "omni-token";
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      const href = String(url);
      if (!href.includes("omnivoice")) throw new Error(`unexpected ${href}`);
      const body = JSON.parse(String(init?.body ?? "{}")) as { warm?: boolean; items?: unknown };
      if (body.warm === true) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      const signal = init?.signal;
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          return;
        }
        signal?.addEventListener(
          "abort",
          () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          { once: true }
        );
      });
      throw new Error("fetch continued after abort");
    });
    vi.stubGlobal("fetch", fetchMock);
    await seedCloneJob(`${"A sentence. ".repeat(200)}\n\n${"Another sentence. ".repeat(200)}`);
    await fakeAdapter();

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const { drainBookCalls } = await import("@/lib/remote/drain-book");
    const { releaseJobFlights } = await import("@/lib/remote/layer");
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const tick = processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });
      await vi.waitUntil(() =>
        fetchMock.mock.calls.some((call) => {
          const body = JSON.parse(String((call[1] as RequestInit | undefined)?.body ?? "{}")) as {
            items?: unknown;
          };
          return Array.isArray(body.items);
        }),
        { timeout: 10_000 }
      );
      await execute(
        `UPDATE jobs SET status = 'cancelled', error_message = 'Cancelled by user',
           processing_lease_token = NULL, lease_expires_at = NULL
         WHERE id = ?`,
        [JOB_ID]
      );
      await drainBookCalls(JOB_ID, "cancelled");
      const result = await tick;
      expect(result.claimMiss).toBe("held");
      const itemCalls = fetchMock.mock.calls.filter((call) => {
        const body = JSON.parse(String((call[1] as RequestInit | undefined)?.body ?? "{}")) as {
          items?: unknown;
        };
        return Array.isArray(body.items);
      });
      expect(itemCalls).toHaveLength(1);
      expect((itemCalls[0]?.[1] as RequestInit).signal?.aborted).toBe(true);
      const row = await jobRow(JOB_ID);
      expect(row?.status).toBe("cancelled");
      expect(row?.provider_pin).toBe("omnivoice");
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      releaseJobFlights(JOB_ID, { resume: true });
    }
  });

  it("assembles a removed-engine book whose sections are already stored", async () => {
    process.env.OMNIVOICE_TTS_URL =
      "https://acme--echomancer-omnivoice-synthesize-batch.modal.run";
    process.env.OMNIVOICE_TOKEN = "omni-token";
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      throw new Error(`unexpected ${String(url)}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const text = "A sentence. ".repeat(40);
    await seedCloneJob(text);
    await fakeAdapter();
    const pdfPath = String((await jobRow(JOB_ID))?.pdf_storage_path ?? "");
    const frozen = await buildAndPersistFrozenScript(JOB_ID, {
      pdfStoragePath: pdfPath,
      rawText: text,
      maxChars: 4000,
    });
    const segments = [];
    for (let index = 0; index < frozen.sections.length; index += 1) {
      const name = `${String(index).padStart(4, "0")}.mp3`;
      await uploadTestFile(
        `audiobooks/${JOB_ID}/sections`,
        name,
        fakeMp3(4096, index + 1),
        "audio/mpeg"
      );
      segments.push({
        index,
        path: `audiobooks/${JOB_ID}/sections/${name}`,
        status: "ready",
        durationSeconds: 1,
      });
    }
    await execute(
      `UPDATE jobs SET provider_pin = 'modal', segments_json = ?, total_sections = ?,
         next_section_index = ? WHERE id = ?`,
      [JSON.stringify(segments), frozen.sections.length, frozen.sections.length, JOB_ID]
    );

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const result = await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });

    expect(result.done).toBe(true);
    const row = await jobRow(JOB_ID);
    expect(row?.status).toBe("ready");
    expect(row?.provider_pin).toBe("modal");
    expect(row?.error_message ?? null).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("finishes mastering for a removed-engine book whose takes are already on disk", async () => {
    process.env.OMNIVOICE_TTS_URL =
      "https://acme--echomancer-omnivoice-synthesize-batch.modal.run";
    process.env.OMNIVOICE_TOKEN = "omni-token";
    process.env.TTS_SECTION_MASTER = "1";
    process.env.TTS_SECTION_QA_ENABLED = "0";
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      throw new Error(`unexpected ${String(url)}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const text = "A sentence. ".repeat(40);
    await seedCloneJob(text);
    await fakeAdapter();
    const pdfPath = String((await jobRow(JOB_ID))?.pdf_storage_path ?? "");
    const frozen = await buildAndPersistFrozenScript(JOB_ID, {
      pdfStoragePath: pdfPath,
      rawText: text,
      maxChars: 4000,
    });
    const segments = [];
    for (let index = 0; index < frozen.sections.length; index += 1) {
      const name = `${String(index).padStart(4, "0")}.mp3`;
      const path = `audiobooks/${JOB_ID}/sections/${name}`;
      await uploadTestFile(
        `audiobooks/${JOB_ID}/sections`,
        name,
        fakeMp3(4096, index + 1),
        "audio/mpeg"
      );
      const id = cpuTaskId("master", JOB_ID, index);
      await enqueueCpuTask({
        id,
        kind: "master",
        jobId: JOB_ID,
        sectionIndex: index,
        outputPath: path,
      });
      await execute(`UPDATE cpu_tasks SET status = 'done' WHERE id = ?`, [id]);
      segments.push({
        index,
        path: "",
        status: "mastering",
        rawPath: `audiobooks/${JOB_ID}/raw/${name}`,
      });
    }
    await execute(
      `UPDATE jobs SET provider_pin = 'modal', segments_json = ?, total_sections = ?,
         next_section_index = ? WHERE id = ?`,
      [JSON.stringify(segments), frozen.sections.length, 0, JOB_ID]
    );

    const result = await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });

    expect(result.done).toBe(true);
    const row = await jobRow(JOB_ID);
    expect(row?.status).toBe("ready");
    expect(row?.provider_pin).toBe("modal");
    expect(row?.error_message ?? null).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  async function storeModalTakes(
    status: "failed" | "retry",
    masterStatus: "done" | "failed" = "done"
  ) {
    process.env.OMNIVOICE_TTS_URL =
      "https://acme--echomancer-omnivoice-synthesize-batch.modal.run";
    process.env.OMNIVOICE_TOKEN = "omni-token";
    process.env.TTS_SECTION_MASTER = "1";
    process.env.TTS_SECTION_QA_ENABLED = "0";
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      throw new Error(`unexpected ${String(url)}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const text = "A sentence. ".repeat(40);
    await seedCloneJob(text);
    await fakeAdapter();
    const pdfPath = String((await jobRow(JOB_ID))?.pdf_storage_path ?? "");
    const frozen = await buildAndPersistFrozenScript(JOB_ID, {
      pdfStoragePath: pdfPath,
      rawText: text,
      maxChars: 4000,
    });
    const segments = [];
    for (let index = 0; index < frozen.sections.length; index += 1) {
      const name = `${String(index).padStart(4, "0")}.mp3`;
      const path = `audiobooks/${JOB_ID}/sections/${name}`;
      const rawPath = `audiobooks/${JOB_ID}/raw/${name}`;
      await uploadTestFile(
        `audiobooks/${JOB_ID}/raw`,
        name,
        fakeMp3(4096, index + 1),
        "audio/mpeg"
      );
      await uploadTestFile(
        `audiobooks/${JOB_ID}/sections`,
        name,
        fakeMp3(4096, index + 1),
        "audio/mpeg"
      );
      const id = cpuTaskId("master", JOB_ID, index);
      await enqueueCpuTask({
        id,
        kind: "master",
        jobId: JOB_ID,
        sectionIndex: index,
        inputPath: rawPath,
        outputPath: path,
      });
      await execute(
        `UPDATE cpu_tasks SET status = ?, error_message = ? WHERE id = ?`,
        [
          masterStatus,
          masterStatus === "failed" ? "mastering did not finish" : null,
          id,
        ]
      );
      segments.push({
        index,
        path: "",
        status,
        rawPath,
        attempts: 1,
        error: "mastering did not finish",
      });
    }
    await execute(
      `UPDATE jobs SET provider_pin = 'modal', status = ?, segments_json = ?,
         total_sections = ?, next_section_index = 0, error_message = ? WHERE id = ?`,
      [
        status === "failed" ? "failed" : "queued",
        JSON.stringify(segments),
        frozen.sections.length,
        status === "failed" ? "mastering did not finish" : null,
        JOB_ID,
      ]
    );
    return fetchMock;
  }

  it("retries a removed-engine book whose failed section still has its raw take", async () => {
    const fetchMock = await storeModalTakes("failed");
    const response = await PATCH(
      await buildRequest(`/api/jobs/${JOB_ID}`, {
        userId: SIGNED_IN_A,
        method: "PATCH",
        body: { action: "retry" },
      }),
      routeParams({ id: JOB_ID })
    );
    expect(response.status).toBe(200);
    const reopened = JSON.parse(
      String((await jobRow(JOB_ID))?.segments_json)
    ) as Array<{ status: string; rawPath?: string }>;
    expect(reopened.every((segment) => segment.status === "retry")).toBe(true);
    expect(reopened.every((segment) => Boolean(segment.rawPath))).toBe(true);

    const result = await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });

    expect(result.done).toBe(true);
    const row = await jobRow(JOB_ID);
    expect(row?.status).toBe("ready");
    expect(row?.provider_pin).toBe("modal");
    expect(row?.error_message ?? null).toBeNull();
    const finished = JSON.parse(String(row?.segments_json)) as Array<{
      status: string;
      rawPath?: string;
    }>;
    expect(finished.every((segment) => segment.status === "ready")).toBe(true);
    expect(finished.every((segment) => Boolean(segment.rawPath))).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("remasters a removed-engine retry that still has its raw take", async () => {
    const fetchMock = await storeModalTakes("retry");

    const result = await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });

    expect(result.done).toBe(true);
    const row = await jobRow(JOB_ID);
    expect(row?.status).toBe("ready");
    expect(row?.provider_pin).toBe("modal");
    expect(row?.error_message ?? null).toBeNull();
    const finished = JSON.parse(String(row?.segments_json)) as Array<{
      status: string;
      rawPath?: string;
    }>;
    expect(finished.every((segment) => segment.status === "ready")).toBe(true);
    expect(finished.every((segment) => Boolean(segment.rawPath))).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reopens a failed master when retrying a removed-engine section that still has its raw take", async () => {
    const fetchMock = await storeModalTakes("failed", "failed");
    const response = await PATCH(
      await buildRequest(`/api/jobs/${JOB_ID}`, {
        userId: SIGNED_IN_A,
        method: "PATCH",
        body: { action: "retry" },
      }),
      routeParams({ id: JOB_ID })
    );
    expect(response.status).toBe(200);

    const runner = await import("@/lib/cpu/runner");
    const runCpuTask = runner.runCpuTask.bind(runner);
    vi.spyOn(runner, "runCpuTask").mockImplementation(async (id, opts) => {
      if (!id.startsWith("master:")) return runCpuTask(id, opts);
      const task = await getCpuTask(id);
      expect(task?.status).not.toBe("failed");
      const index = Number(id.slice(id.lastIndexOf(":") + 1));
      const name = `${String(index).padStart(4, "0")}.mp3`;
      await uploadTestFile(
        `audiobooks/${JOB_ID}/sections`,
        name,
        fakeMp3(4096, index + 1),
        "audio/mpeg"
      );
      await execute(
        `UPDATE cpu_tasks SET status = 'done', error_message = NULL WHERE id = ?`,
        [id]
      );
      return "done";
    });

    const result = await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });

    expect(result.done).toBe(true);
    const row = await jobRow(JOB_ID);
    expect(row?.status).toBe("ready");
    expect(row?.provider_pin).toBe("modal");
    expect(row?.error_message ?? null).toBeNull();
    const finished = JSON.parse(String(row?.segments_json)) as Array<{
      status: string;
      rawPath?: string;
      error?: string;
    }>;
    expect(finished.every((segment) => segment.status === "ready")).toBe(true);
    expect(finished.every((segment) => Boolean(segment.rawPath))).toBe(true);
    expect(
      finished.every((segment) => segment.error !== "mastering did not finish")
    ).toBe(true);
    const masters = await Promise.all(
      finished.map((_, index) => getCpuTask(cpuTaskId("master", JOB_ID, index)))
    );
    expect(masters.every((task) => task?.status === "done")).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails an unfinished book pinned to the removed engine", async () => {
    process.env.OMNIVOICE_TTS_URL =
      "https://acme--echomancer-omnivoice-synthesize-batch.modal.run";
    process.env.OMNIVOICE_TOKEN = "omni-token";
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      throw new Error(`unexpected ${String(url)}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    await seedCloneJob("A sentence. ".repeat(40));
    await execute(`UPDATE jobs SET provider_pin = 'modal' WHERE id = ?`, [JOB_ID]);
    await fakeAdapter();

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const { RETIRED_CLONE_ENGINE_MESSAGE } = await import("@/lib/tts/clone-provider-pin");
    const result = await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });

    expect(result.done).toBe(true);
    const row = await jobRow(JOB_ID);
    expect(row?.status).toBe("failed");
    expect(row?.provider_pin).toBe("modal");
    expect(row?.error_message).toBe(RETIRED_CLONE_ENGINE_MESSAGE);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("a master that lands during the OmniVoice page", () => {
  it("persists that section with the lease write's own arguments and lists it before the book is finished", async () => {
    process.env.OMNIVOICE_TTS_URL =
      "https://acme--echomancer-omnivoice-synthesize-batch.modal.run";
    process.env.OMNIVOICE_TOKEN = "omni-token";
    process.env.TTS_SECTION_MASTER = "1";
    process.env.TTS_LIVE_JOIN = "1";
    process.env.TTS_SECTION_QA_ENABLED = "0";
    process.env.OMNIVOICE_SECTION_QA = "0";
    const audio = fakeMp3(4096, 3);
    vi.spyOn(omniSilence, "capOmniVoicePauses").mockResolvedValue({
      audio,
      durationSec: 4,
    });
    const omniRef = await import("@/lib/tts/omnivoice-reference");
    vi.spyOn(omniRef, "ensureOmniVoiceReference").mockResolvedValue({
      audio,
      transcript: "the sample words",
      userId: SIGNED_IN_A,
      catalogVoiceId: CLONE_ID,
      pace: 1,
      speed: 1,
    });
    const runner = await import("@/lib/cpu/runner");
    vi.spyOn(runner, "runCpuTask").mockImplementation(async (id) => {
      // Section 2 is past the solo opening, so its master still lands
      // through the CPU task. The opening sections do not wait on this.
      if (id.endsWith(":2")) {
        await uploadTestFile(
          `audiobooks/${JOB_ID}/sections`,
          "0002.mp3",
          fakeMp3(4096, 4),
          "audio/mpeg"
        );
        await execute(
          "UPDATE cpu_tasks SET status = 'done', started_at = ? WHERE id = ?",
          [Math.floor(Date.now() / 1000), id]
        );
      }
      return "accepted";
    });
    const { getTursoClient } = await import("@/lib/turso");
    const client = getTursoClient();
    const writes: { sql: string; args: unknown[] }[] = [];
    const original = client.execute.bind(client);
    vi.spyOn(client, "execute").mockImplementation(async (statement) => {
      const sql = typeof statement === "string" ? statement : statement.sql;
      const raw = typeof statement === "string" ? [] : (statement.args ?? []);
      writes.push({ sql, args: Array.isArray(raw) ? [...raw] : Object.values(raw) });
      return original(statement);
    });
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          warm?: boolean;
          items?: { key: string }[];
        };
        if (body.warm === true) return Response.json({ ok: true, warm: true });
        return Response.json({
          items: (body.items ?? []).map(({ key }) => ({
            key,
            audio_b64: audio.toString("base64"),
            duration_s: 4,
          })),
        });
      })
    );
    // Three sections: the two solo openings, then one that still masters.
    await seedCloneJob("The sentence is long enough to pack. ".repeat(90));
    await fakeAdapter();

    const result = await processTakehomeTick(JOB_ID, { sectionsPerTick: 4 });
    expect(result.done).not.toBe(true);
    const row = await jobRow(JOB_ID);
    expect(row?.status).not.toBe("ready");
    const segments = JSON.parse(String(row?.segments_json)) as Array<{
      index: number;
      status: string;
      path?: string;
      mastered?: boolean;
    }>;
    // The solo opening sections are playable before the CPU master.
    expect(segments.find((segment) => segment.index === 0)).toMatchObject({
      status: "ready",
      mastered: false,
    });
    expect(segments.find((segment) => segment.index === 1)).toMatchObject({
      status: "ready",
      path: `audiobooks/${JOB_ID}/sections/0001.mp3`,
      mastered: false,
    });
    const landed = writes.filter(({ sql, args }) => {
      const body = args.find(
        (value): value is string =>
          typeof value === "string" && value.includes('"index":2')
      );
      return (
        sql.includes("segments_json = ?") &&
        sql.includes("current_section = ?") &&
        body?.includes('"status":"ready"') === true
      );
    });
    expect(landed.length).toBeGreaterThan(0);
    // The landed master is one row of the coalesced snapshot, so the write
    // also carries next_section_index. A short side UPDATE was the race.
    const { downloadFile } = await import("@/lib/storage");
    const { readHlsPlaylist } = await import("@/lib/player/live-playlist");
    const playlist = readHlsPlaylist(
      (await downloadFile(`audiobooks/${JOB_ID}/live.m3u8`)).toString("utf8")
    );
    expect(playlist.complete).toBe(false);
    expect(playlist.segments.map((segment) => segment.uri)).toContain("live/0001.mp3");
    // The player hears the section stored for playback, not a later master.
    const played = await downloadFile(`audiobooks/${JOB_ID}/live/0001.mp3`);
    const stored = await downloadFile(`audiobooks/${JOB_ID}/sections/0001.mp3`);
    expect(played.equals(stored)).toBe(true);
    expect(played.equals(fakeMp3(4096, 4))).toBe(false);
  });

  it("publishes a premastered OmniVoice take without Contabo mastering", async () => {
    process.env.OMNIVOICE_TTS_URL =
      "https://acme--echomancer-omnivoice-synthesize-batch.modal.run";
    process.env.OMNIVOICE_TOKEN = "omni-token";
    vi.stubEnv("TTS_SECTION_CACHE", "1");
    vi.stubEnv("OMNIVOICE_SECTION_QA", "0");
    await seedCloneJob("A sentence. ".repeat(40));
    await fakeAdapter();
    const audio = fakeMp3(2048, 13);
    const cap = vi.spyOn(omniSilence, "capOmniVoicePauses");
    const enterMaster = vi.spyOn(sectionPublish, "commitSectionAudio");
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        return Response.json({
          items: (body.items ?? []).map(({ key }: { key: string }) => ({
            key,
            audio_b64: audio.toString("base64"),
            duration_s: 4,
            duration_ms: 4000,
            pauses_capped: true,
            premastered: true,
          })),
          pauses_capped: true,
          premastered: true,
          edge_trim: "edge55",
        });
      })
    );

    await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });

    expect(cap).not.toHaveBeenCalled();
    expect(enterMaster).toHaveBeenCalled();
    expect(enterMaster.mock.calls[0]?.[0]).toMatchObject({
      index: 0,
      premastered: audio,
    });
    const row = await jobRow(JOB_ID);
    const segments = JSON.parse(String(row?.segments_json)) as Array<{
      index: number;
      status: string;
      mastered?: boolean;
    }>;
    expect(segments.find((segment) => segment.index === 0)).toMatchObject({
      status: "ready",
      mastered: true,
    });
  });

  it("refuses a pause-capped take whose recipe does not name the edge trim", async () => {
    process.env.OMNIVOICE_TTS_URL =
      "https://acme--echomancer-omnivoice-synthesize-batch.modal.run";
    process.env.OMNIVOICE_TOKEN = "omni-token";
    vi.stubEnv("TTS_SECTION_CACHE", "1");
    vi.stubEnv("OMNIVOICE_SECTION_QA", "0");
    await seedCloneJob("A sentence. ".repeat(40));
    await fakeAdapter();
    const audio = fakeMp3(2048, 13);
    const write = vi.spyOn(sectionCache, "rewriteSectionCacheTake");
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        return Response.json({
          recipe: "omnivoice-fp16-step16-trim-p15-25j0.1-t",
          items: (body.items ?? []).map(({ key }: { key: string }) => ({
            key,
            audio_b64: audio.toString("base64"),
            duration_s: 4,
            duration_ms: 4000,
            pauses_capped: true,
            premastered: true,
          })),
          pauses_capped: true,
          premastered: true,
        });
      })
    );

    await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 });

    const row = await jobRow(JOB_ID);
    const segments = JSON.parse(String(row?.segments_json ?? "[]")) as Array<{
      index: number;
      status: string;
    }>;
    expect(segments.find((segment) => segment.index === 0)?.status).not.toBe("ready");
    expect(write).not.toHaveBeenCalled();
  });

  it("writes a batched OmniVoice page into the section cache in parallel", { timeout: 20_000 }, async () => {
    process.env.OMNIVOICE_TTS_URL =
      "https://acme--echomancer-omnivoice-synthesize-batch.modal.run";
    process.env.OMNIVOICE_TOKEN = "omni-token";
    vi.stubEnv("OMNIVOICE_SECTION_CHARS", "800");
    vi.stubEnv("TTS_SECTION_CACHE", "1");
    vi.stubEnv("OMNIVOICE_BATCH_SIZE", "6");
    vi.stubEnv("OMNIVOICE_SECTION_QA", "0");
    const paragraph = Array<string>(9).fill(
      "Mara stopped at the bridge and listened to the water as it passed through the reeds."
    ).join(" ");
    await seedCloneJob(Array<string>(10).fill(paragraph).join("\n\n"));
    await fakeAdapter();
    const audio = fakeMp3(2048, 13);
    vi.spyOn(omniSilence, "capOmniVoicePauses").mockImplementation(async (buf) => ({
      audio: buf,
      durationSec: null,
    }));
    const originalWrite = sectionCache.rewriteSectionCacheTake;
    let inflight = 0;
    let peak = 0;
    vi.spyOn(sectionCache, "rewriteSectionCacheTake").mockImplementation(async (opts) => {
      inflight += 1;
      peak = Math.max(peak, inflight);
      await new Promise((resolve) => setTimeout(resolve, 25));
      try {
        return await originalWrite(opts);
      } finally {
        inflight -= 1;
      }
    });
    vi.spyOn(sectionPublish, "commitSectionAudio").mockImplementation(
      async ({ jobId, index, audio, contentType }) => {
        const filename = `${String(index).padStart(4, "0")}.mp3`;
        const uploaded = await uploadTestFile(
          `audiobooks/${jobId}`,
          `sections/${filename}`,
          audio,
          contentType
        );
        return {
          ready: true,
          path: uploaded.path,
          contentType,
          durationSeconds: 4,
          mastered: true,
        };
      }
    );
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        return Response.json({
          items: (body.items ?? []).map(({ key, text }: { key: string; text: string }) => ({
            key,
            audio_b64: audio.toString("base64"),
            duration_s: Math.max(1, text.length / 15),
          })),
        });
      })
    );

    await processTakehomeTick(JOB_ID);

    expect(peak).toBeGreaterThan(1);
  });
});

describe("OmniVoice buffered-ahead on a resumed tick", () => {
  const ready = (index: number, durationSeconds: number): JobSegment => ({
    index,
    path: `audiobooks/${JOB_ID}/sections/${String(index).padStart(4, "0")}.mp3`,
    status: "ready",
    contentType: "audio/mpeg",
    durationSeconds,
  });

  it("credits no buffer for sections that were ready before the tick began", () => {
    const inherited = Array.from({ length: 6 }, (_, index) => ready(index, 600));
    const state = createOmniVoiceAdaptiveBatchState(inherited, 0);

    // 3,600 s already ready, but the playhead may be at the end of
    // section 5: guaranteed buffer ahead is zero, not 3,600 s.
    expect(omnivoiceBufferedAheadSec(inherited, state, 0)).toBe(0);
    expect(omnivoiceBufferedAheadSec(inherited, state, 20_000)).toBe(0);

    // One fresh 60 s section lands ahead of the initial frontier:
    // 60 published minus 20 elapsed since the tick started.
    const withFresh = [...inherited, ready(6, 60)];
    const buffered = omnivoiceBufferedAheadSec(withFresh, state, 20_000);
    expect(buffered).toBe(40);
    // At 10 s measured per section that is two rows, never the six-row
    // page the inherited audio would have bought.
    expect(
      adaptiveOmniVoiceBatchRows({
        opening: false,
        bufferedAheadSec: buffered,
        measuredSecPerSection: 10,
      })
    ).toBe(2);
  });

  it("counts every ready section on a fresh tick with nothing inherited", () => {
    const state = createOmniVoiceAdaptiveBatchState([], 0);
    expect(omnivoiceBufferedAheadSec([ready(0, 60)], state, 20_000)).toBe(40);
    // Elapsed time eats the buffer and clamps at zero.
    expect(omnivoiceBufferedAheadSec([ready(0, 60)], state, 90_000)).toBe(0);
  });

  it("seeds lazily once and never folds this tick's renders into the initial set", () => {
    const inherited = [ready(0, 600)];
    const state = createOmniVoiceAdaptiveBatchState();
    expect(omnivoiceBufferedAheadSec(inherited, state, 0)).toBe(0);

    seedOmniVoiceAdaptiveBatchState(state, inherited, 0);
    const withFresh = [...inherited, ready(1, 60)];
    // A later stage re-seeds with the fresh section present: no-op.
    seedOmniVoiceAdaptiveBatchState(state, withFresh, 10_000);
    expect(omnivoiceBufferedAheadSec(withFresh, state, 20_000)).toBe(40);
  });

  it("ignores non-ready sections and unusable durations", () => {
    const state = createOmniVoiceAdaptiveBatchState([], 0);
    const segments: JobSegment[] = [
      ready(0, 60),
      { ...ready(1, 60), status: "mastering" },
      { ...ready(2, 60), durationSeconds: Number.NaN },
      { ...ready(3, 60), durationSeconds: -5 },
    ];
    expect(omnivoiceBufferedAheadSec(segments, state, 0)).toBe(60);
  });
});
