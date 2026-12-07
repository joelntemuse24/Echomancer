import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runCpuTask } from "@/lib/cpu/runner";
import { cpuTaskId, enqueueCpuTask } from "@/lib/cpu/tasks";
import { downloadFile, uploadFile } from "@/lib/storage";
import { GET as getJob } from "@/app/api/jobs/[id]/route";
import { GET as getAudio } from "@/app/api/storage/[[...path]]/route";
import { playbackForResume } from "@/lib/nav/cached-playback";
import { readHlsPlaylist } from "@/lib/player/live-playlist";
import { advanceAfterSection } from "@/lib/player/section-advance";
import { execute } from "@/lib/turso";
import { loadFrozenScript, persistFrozenScript } from "@/lib/tts/frozen-script";
import { narrationProgressPercent } from "@/lib/tts/narration-progress";
import * as omniSilence from "@/lib/tts/omnivoice-silence";
import { processTakehomeTick } from "@/lib/tts/process-job";
import { resolveStockAdapter } from "@/lib/tts/providers";
import { buildRequest, createFakeProvider, fakeMp3, jobRow, resetDatabase, routeParams, seedJob, seedUpload, UPLOAD_ID_A, USER_A } from "@/test/harness";

vi.mock("@/lib/cpu/runner", { spy: true });
vi.mock("@/lib/tts/providers", { spy: true });

const JOB_ID = "7c1bcf22-1883-40c3-b7e9-4699e256c431";
const bookDir = `audiobooks/${JOB_ID}`;
const firstPath = `${bookDir}/sections/0000.mp3`;
const secondPath = `${bookDir}/sections/0001.mp3`;
const sectionText = ["The opening sentence.", "The second passage.", "The last part."];

async function seedBook(segments: unknown) {
  const text = sectionText.join("\n\n");
  const pdfPath = await seedUpload({ id: UPLOAD_ID_A, userId: USER_A, text });
  await persistFrozenScript(JOB_ID, {
    speakable: text,
    sections: sectionText.map((section, index) => ({
      index,
      text: section,
      chapterIndex: 0,
      chapterTitle: null,
      charStart: text.indexOf(section),
      charEnd: text.indexOf(section) + section.length,
    })),
  });
  await seedJob({ id: JOB_ID, userId: USER_A, pdfStoragePath: pdfPath, totalSections: 3, segments });
}

beforeEach(async () => {
  await resetDatabase();
  vi.stubEnv("TTS_SECTION_MASTER", "1");
  vi.stubEnv("TTS_SECTION_QA_ENABLED", "0");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(runCpuTask).mockReset();
  vi.mocked(resolveStockAdapter).mockReset();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("publishes the first completed master with timing before parking for remaining CPU work", async () => {
  await seedBook([0, 1, 2].map((index) => ({ index, path: "", status: "mastering" })));
  const id = cpuTaskId("master", JOB_ID, 0);
  await enqueueCpuTask({ id, kind: "master", jobId: JOB_ID, sectionIndex: 0, outputPath: firstPath });
  await uploadFile(`${bookDir}/sections`, "0000.mp3", fakeMp3(), "audio/mpeg");
  await execute("UPDATE cpu_tasks SET status = 'done' WHERE id = ?", [id]);

  expect(await processTakehomeTick(JOB_ID)).toMatchObject({ deferred: true });
  const row = await jobRow(JOB_ID);
  expect(JSON.parse(String(row?.segments_json))[0]).toMatchObject({ status: "ready", path: firstPath });
  expect(row).toMatchObject({
    current_section: 1,
    progress: narrationProgressPercent(1, 3),
    first_section_at: expect.any(Number),
    last_section_at: expect.any(Number),
  });
  expect(row?.last_section_at).toBe(row?.first_section_at);

  // Sentinels make a spurious timestamp bump observable even in the same second.
  await execute("UPDATE jobs SET sched_not_before = NULL, first_section_at = 100, last_section_at = 100 WHERE id = ?", [JOB_ID]);
  expect(await processTakehomeTick(JOB_ID)).toMatchObject({ deferred: true });
  expect(await jobRow(JOB_ID)).toMatchObject({ current_section: 1, first_section_at: 100, last_section_at: 100 });
});

it("leaves timing unset when a master fails beside previously ready audio", async () => {
  await seedBook([
    { index: 0, status: "ready", path: firstPath },
    { index: 1, status: "mastering", path: "" },
    { index: 2, status: "mastering", path: "" },
  ]);
  const id = cpuTaskId("master", JOB_ID, 1);
  await enqueueCpuTask({ id, kind: "master", jobId: JOB_ID, sectionIndex: 1, outputPath: secondPath });
  await execute("UPDATE cpu_tasks SET status = 'failed' WHERE id = ?", [id]);

  expect(await processTakehomeTick(JOB_ID)).toMatchObject({ deferred: true });
  const row = await jobRow(JOB_ID);
  expect(JSON.parse(String(row?.segments_json))[1]).toMatchObject({ status: "failed" });
  expect(row).toMatchObject({
    current_section: 1,
    first_section_at: null,
    last_section_at: null,
  });
});

it("counts a master that lands during the current tick and preserves earlier first audio", async () => {
  await seedBook([{ index: 0, status: "ready", path: firstPath }]);
  await execute("UPDATE jobs SET current_section = 1, first_section_at = 100, last_section_at = 100 WHERE id = ?", [JOB_ID]);
  const fake = createFakeProvider();
  vi.mocked(resolveStockAdapter).mockReturnValue(fake);
  vi.mocked(runCpuTask).mockImplementation(async (id) => {
    expect(id).toBe(cpuTaskId("master", JOB_ID, 1));
    await uploadFile(`${bookDir}/sections`, "0001.mp3", fakeMp3(), "audio/mpeg");
    await execute("UPDATE cpu_tasks SET status = 'done' WHERE id = ?", [id]);
    return "accepted";
  });

  expect(await processTakehomeTick(JOB_ID, { sectionsPerTick: 1 })).toMatchObject({ deferred: true });
  const row = await jobRow(JOB_ID);
  expect(JSON.parse(String(row?.segments_json))[1]).toMatchObject({ status: "ready", path: secondPath });
  expect(row).toMatchObject({ current_section: 2, progress: narrationProgressPercent(2, 3), first_section_at: 100 });
  expect(Number(row?.last_section_at)).toBeGreaterThan(100);
  expect(fake.calls).toHaveLength(1);
});

it.each(["drew", "edge", "omnivoice"] as const)("serves playable %s opening audio while later synthesis is in flight", async (voice) => {
  vi.stubEnv("CPU_LATE_OBJECT_MS", "5000");
  vi.stubEnv("TTS_SECTION_CACHE", "1");
  vi.stubEnv("TTS_LIVE_JOIN", "1");
  vi.stubEnv("OMNIVOICE_SECTION_QA", "0");
  vi.stubEnv("OMNIVOICE_FOLLOWUP_BATCH", "1");
  const text = Array.from({ length: 20 }, (_, index) => {
    const subject = ["Mara", "Lena", "Ari"][index % 3];
    return `${subject} stopped at the bridge and listened to the water below. The boats had just come back from the fishing grounds. A gull landed on the roof of the boathouse and cried out.`;
  }).join("\n\n");
  if (voice === "edge") {
    await seedBook(undefined);
  } else {
    const path = await seedUpload({ id: UPLOAD_ID_A, userId: USER_A, text });
    await seedJob({ id: JOB_ID, userId: USER_A, pdfStoragePath: path });
  }
  const audio = await readFile(new URL("../../../public/voice-previews/drew.mp3", import.meta.url));
  const laterStarted = Promise.withResolvers<void>();
  const finishLater = Promise.withResolvers<void>();
  const finishBuffer = Promise.withResolvers<void>();
  const masterAccepted = Promise.withResolvers<void>();
  const finishMaster = Promise.withResolvers<void>();
  const requests = new Map<number, string[]>();
  const blockLater = async (index: number, sent: string) => {
    requests.set(index, [...(requests.get(index) ?? []), sent]);
    if (index === 0) return;
    laterStarted.resolve();
    if (index === 1 && voice !== "edge") return finishBuffer.promise;
    await finishLater.promise;
  };
  const fake = createFakeProvider(async (input) => {
    await blockLater(input.sectionIndex ?? 0, input.text);
    return { audio, contentType: "audio/mpeg" };
  });
  vi.mocked(resolveStockAdapter).mockReturnValue(fake);
  if (voice !== "omnivoice") {
    fake.id = voice;
    await execute("UPDATE jobs SET tts_provider = ?, provider_voice_id = ? WHERE id = ?", [
      voice, voice === "edge" ? "en-US-AvaNeural" : "drew", JOB_ID,
    ]);
  } else {
    const clone = "96a74157-aaaa-4bbb-8ccc-ddddeeeeffff";
    const sample = await uploadFile("clones/saved", "sample.mp3", audio, "audio/mpeg");
    await execute(`INSERT INTO cloned_voices
      (id, user_id, fish_voice_id, title, sample_storage_path, state, model, reference_transcript,
       omnivoice_ref_path, omnivoice_ref_transcript, omnivoice_sample_wpm,
       omnivoice_ref_sample_path, omnivoice_ref_source_transcript)
      VALUES (?, ?, 'clone-ref', 'Test Clone', ?, 'trained', 's2.1-pro-base', 'the sample words',
              ?, 'the sample words', 160, ?, 'the sample words')`,
      [clone, USER_A, sample.path, sample.path, sample.path]);
    await execute(`UPDATE jobs SET tts_provider = 'fish', provider_voice_id = 'clone-ref', catalog_voice_id = ?, provider_pin = 'omnivoice' WHERE id = ?`, [`clone:${clone}`, JOB_ID]);
    const endpoint = "https://acme--echomancer-omnivoice-synthesize-batch.modal.run";
    vi.stubEnv("OMNIVOICE_TTS_URL", endpoint);
    vi.stubEnv("OMNIVOICE_TOKEN", "omni-token");
    vi.spyOn(omniSilence, "capOmniVoicePauses").mockResolvedValue({ audio, durationSec: 4 });
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      if (String(url) !== endpoint) throw new Error(`Unexpected request: ${String(url)}`);
      const { items } = JSON.parse(String(init?.body));
      await blockLater(Number(items[0].key), items[0].text);
      return Response.json({
        items: items.map(({ key }: { key: string }) => ({ key, audio_b64: audio.toString("base64"), duration_s: 4 })),
      });
    }));
  }
  const openingMaster = cpuTaskId("master", JOB_ID, 0);
  const cpuWrite = finishMaster.promise.then(async () => {
    await uploadFile(`${bookDir}/sections`, "0000.mp3", audio, "audio/mpeg");
    await execute("UPDATE cpu_tasks SET status = 'done' WHERE id = ?", [openingMaster]);
  });
  vi.mocked(runCpuTask).mockImplementation(async (id) => {
    if (voice !== "edge" && id === cpuTaskId("master", JOB_ID, 1)) {
      await uploadFile(`${bookDir}/sections`, "0001.mp3", audio, "audio/mpeg");
      await execute("UPDATE cpu_tasks SET status = 'done' WHERE id = ?", [id]);
      return "done";
    }
    if (id !== openingMaster) return "deferred";
    masterAccepted.resolve();
    return "accepted";
  });

  const tick = processTakehomeTick(JOB_ID, { sectionsPerTick: voice === "edge" ? 2 : 3 });
  const jobUrl = `/api/jobs/${JOB_ID}`;
  const getPlaybackJob = async () => {
    const response = await getJob(await buildRequest(jobUrl, { userId: USER_A }), routeParams({ id: JOB_ID }));
    expect(response.status).toBe(200);
    return (await response.json()).job;
  };
  try {
    await Promise.race([
      Promise.all([laterStarted.promise, masterAccepted.promise]),
      tick.then(() => { throw new Error("Tick finished without starting overlapping work"); }),
    ]);
    finishMaster.resolve();
    await cpuWrite;
    const frozen = (await loadFrozenScript(JOB_ID))!;
    if (voice !== "edge") {
      const { sections } = frozen;
      expect(sections[0]!.text.length).toBeLessThanOrEqual(180);
      expect(sections[0]!.text.endsWith(".")).toBe(true);
      expect(sections[1]!.text.length).toBeLessThan(550);
      expect(sections.map((section, index) =>
        `${index === 0 ? "" : section.joinKind === "mid-paragraph" ? " " : "\n\n"}${section.text}`
      ).join("")).toBe(text);
      expect(requests.get(0)).toEqual([sections[0]!.text]);
    }
    await vi.waitFor(async () => {
      const job = await getPlaybackJob();
      expect(job).toMatchObject({
        status: "processing", current_section: 1, total_sections: frozen.sections.length,
        first_section_at: expect.any(Number),
      });
      expect(advanceAfterSection({ ...job, from: 0 })).toEqual({ action: "wait" });
      const playback = playbackForResume(job, null, { forceStream: false, forceSegments: false });
      const url = `/api/storage/${firstPath}`;
      expect(playback?.url).toBe(url);
      const mp3 = await getAudio(
        await buildRequest(url, { userId: USER_A, headers: { Range: "bytes=0-" } }),
        { params: Promise.resolve({ path: firstPath.split("/") }) }
      );
      expect(mp3.status).toBe(206);
      expect(mp3.headers.get("content-type")).toBe("audio/mpeg");
      expect(Buffer.from(await mp3.arrayBuffer())).toEqual(audio);
    }, { timeout: 4000 });
    if (voice !== "edge") {
      const playlist = async () => readHlsPlaylist((await downloadFile(`${bookDir}/live.m3u8`)).toString());
      await vi.waitFor(async () => {
        expect((await playlist()).segments.map(({ uri }) => uri)).toEqual(["live/0000.mp3"]);
      });
      finishBuffer.resolve();
      await vi.waitFor(async () => {
        const job = await getPlaybackJob();
        expect(job.status).toBe("processing");
        expect(advanceAfterSection({ ...job, from: 0 })).toEqual({ action: "play", index: 1, path: secondPath });
        expect(advanceAfterSection({ ...job, from: 1 })).toEqual({ action: "wait" });
        expect(requests.get(1)).toEqual([frozen.sections[1]!.text]);
        expect(requests.get(2)).toEqual([frozen.sections[2]!.text]);
        expect((await playlist()).segments.map(({ uri }) => uri)).toEqual(["live/0000.mp3", "live/0001.mp3"]);
      }, { timeout: 4000 });
    }
  } finally {
    finishMaster.resolve();
    finishBuffer.resolve();
    finishLater.resolve();
    await Promise.all([cpuWrite, tick]);
  }
}, 15_000);
