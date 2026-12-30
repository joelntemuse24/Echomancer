/**
 * The clone reference cut on the Modal CPU fleet gives the book the same
 * reference the worker cut itself, and a fleet that refuses the task still
 * leaves the book a reference. No Modal API: a local server stands in for the
 * CPU endpoint and runs the placed task in this process, as the container does.
 */

import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execute, query } from "@/lib/turso";
import { fileExists, uploadFile } from "@/lib/storage";
import { resetDatabase } from "@/test/harness";
import { executeReferenceTask } from "@/lib/cpu/reference-dispatch";
import { runCpuTask } from "@/lib/cpu/runner";
import { claimCpuTask, cpuTaskId, enqueueCpuTask, getCpuTask } from "@/lib/cpu/tasks";
import {
  ensureOmniVoiceReference,
  setOmniVoicePaceMeasurerForTests,
  setOmniVoiceWordTranscriberForTests,
} from "@/lib/tts/omnivoice-reference";
import type { TimedWord } from "@/lib/tts/omnivoice-align";

const VOICE = "fish-ref";

function toneWav(seconds: number, rate = 8000): Buffer {
  const count = Math.round(seconds * rate);
  const data = Buffer.alloc(count * 2);
  for (let i = 0; i < count; i++) {
    data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 220 * i) / rate) * 0.4 * 32767), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

/** Five-word sentences, 0.35 s a word, a 0.8 s pause after each. */
function sentences(count: number): TimedWord[] {
  const words: TimedWord[] = [];
  let at = 0.3;
  for (let s = 0; s < count; s++) {
    for (let i = 0; i < 5; i++) {
      words.push({ word: (i === 0 ? "S" : "s") + (s + 1) + "w" + (i + 1) + (i === 4 ? "." : ""), start: at, end: at + 0.35 });
      at += i === 4 ? 1.15 : 0.4;
    }
  }
  return words;
}

async function seed(id: string, audio: Buffer) {
  await uploadFile(`clones/${id}`, "sample.wav", audio, "audio/wav");
  await execute(
    `INSERT INTO cloned_voices
       (id, user_id, fish_voice_id, title, sample_storage_path, state, model, reference_transcript)
     VALUES (?, 'user_a', ?, 'Clone', ?, 'trained', 's2.1-pro-base', NULL)`,
    [id, VOICE, `clones/${id}/sample.wav`]
  );
}

/** Stands in for the CPU endpoint: 202, then run the task as the container would. */
function fakeFleet(
  status = 202,
  opts?: { run?: boolean; onRequest?: () => void }
): Promise<{ server: Server; url: string; posts: () => number }> {
  let posts = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk as Buffer));
    req.on("end", () => {
      posts += 1;
      opts?.onRequest?.();
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        taskId: string;
        ownerToken: string;
      };
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: status === 202 }));
      if (status === 202 && opts?.run !== false) {
        void runCpuTask(body.taskId, { adoptOwner: body.ownerToken });
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({ server, url: `http://127.0.0.1:${port}/`, posts: () => posts });
    });
  });
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

beforeEach(async () => {
  await resetDatabase();
  setOmniVoiceWordTranscriberForTests(async () => ({
    text: sentences(6).map((word) => word.word).join(" "),
    words: sentences(6),
  }));
  setOmniVoicePaceMeasurerForTests(async () => 0.9);
});

afterEach(() => {
  setOmniVoiceWordTranscriberForTests(null);
  setOmniVoicePaceMeasurerForTests(null);
  delete process.env.CPU_RUNNER;
  delete process.env.MODAL_CPU_URL;
  delete process.env.CPU_PLACEMENT_LEASE_S;
  delete process.env.CPU_FUNCTION_TIMEOUT_S;
  vi.restoreAllMocks();
});

describe("clone reference cut on the CPU fleet", () => {
  it("stores the same reference the worker cuts itself and leaves no scratch objects", async () => {
    const sample = toneWav(30);
    await seed("local-clone", sample);
    await seed("fleet-clone", sample);
    const local = await ensureOmniVoiceReference({ catalogVoiceId: "clone:local-clone", voiceId: VOICE });

    const fleet = await fakeFleet();
    process.env.CPU_RUNNER = "modal";
    process.env.MODAL_CPU_URL = fleet.url;
    try {
      const remote = await ensureOmniVoiceReference({ catalogVoiceId: "clone:fleet-clone", voiceId: VOICE });
      expect(fleet.posts()).toBe(1);
      expect(remote.audio.equals(local.audio)).toBe(true);
      expect(remote.transcript).toBe(local.transcript);
      expect(remote.pace).toBe(local.pace);
      expect(remote.speed).toBe(local.speed);
    } finally {
      await close(fleet.server);
    }

    const rows = await query<{ id: string; omnivoice_ref_path: string; omnivoice_ref_transcript: string; omnivoice_pace: number }>(
      `SELECT id, omnivoice_ref_path, omnivoice_ref_transcript, omnivoice_pace FROM cloned_voices ORDER BY id`
    );
    const [fleetRow, localRow] = rows;
    expect(fleetRow.omnivoice_ref_path).toBe("clones/fleet-clone/omnivoice-ref-v7.mp3");
    expect(fleetRow.omnivoice_ref_transcript).toBe(localRow.omnivoice_ref_transcript);
    expect(fleetRow.omnivoice_pace).toBe(localRow.omnivoice_pace);

    const tasks = await query<{ id: string; kind: string; status: string; output_path: string }>(
      `SELECT id, kind, status, output_path FROM cpu_tasks`
    );
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ kind: "reference", status: "done" });
    expect(await fileExists(tasks[0].output_path)).toBe(false);
    expect(await fileExists(tasks[0].output_path.replace(/\.json$/, ".mp3"))).toBe(false);
  });

  it("cuts on the worker when the fleet refuses the task", async () => {
    await seed("refused-clone", toneWav(30));
    const fleet = await fakeFleet(400);
    process.env.CPU_RUNNER = "modal";
    process.env.MODAL_CPU_URL = fleet.url;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const prepared = await ensureOmniVoiceReference({ catalogVoiceId: "clone:refused-clone", voiceId: VOICE });
      expect(fleet.posts()).toBe(1);
      expect(prepared.transcript).toContain("S1w1");
      const [task] = await query<{ status: string }>(`SELECT status FROM cpu_tasks`);
      expect(task.status).toBe("cancelled");
    } finally {
      await close(fleet.server);
    }
  });

  it("cancels a live reference claim when the fleet does not finish", async () => {
    await seed("stalled-clone", toneWav(30));
    const base = 1_700_000_000_000;
    let now = base;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const fleet = await fakeFleet(202, {
      run: false,
      onRequest: () => {
        now = base + 120_000;
      },
    });
    process.env.CPU_RUNNER = "modal";
    process.env.MODAL_CPU_URL = fleet.url;
    // Floor of both budgets. The request handler jumps the clock past their sum.
    process.env.CPU_PLACEMENT_LEASE_S = "30";
    process.env.CPU_FUNCTION_TIMEOUT_S = "30";
    vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const prepared = await ensureOmniVoiceReference({
        catalogVoiceId: "clone:stalled-clone",
        voiceId: VOICE,
      });
      expect(fleet.posts()).toBe(1);
      expect(prepared.transcript).toContain("S1w1");
      const [task] = await query<{ status: string; lease_expires_at: number | null }>(
        `SELECT status, lease_expires_at FROM cpu_tasks`
      );
      expect(task.status).toBe("cancelled");
      expect(task.lease_expires_at).toBeNull();
    } finally {
      await close(fleet.server);
    }
  });

  it("does not write scratch after the reference claim is gone", async () => {
    await seed("dropped-clone", toneWav(30));
    const id = cpuTaskId("reference", "dropped-clone:attempt");
    const outputPath = "clones/dropped-clone/reference-task-attempt.json";
    await enqueueCpuTask({
      id,
      kind: "reference",
      inputPath: "clones/dropped-clone/sample.wav",
      outputPath,
      payload: { storedTranscript: "", speculative: false, label: "clone:dropped-clone" },
    });
    const owner = "a".repeat(32);
    expect(await claimCpuTask(id, owner, 90, 900)).toBe(true);
    await execute(
      `UPDATE cpu_tasks SET status = 'cancelled', owner_token = NULL, lease_expires_at = NULL WHERE id = ?`,
      [id]
    );
    const row = await getCpuTask(id);
    expect(row).not.toBeNull();
    await expect(executeReferenceTask({ ...row!, owner_token: owner })).rejects.toThrow(/cancelled/);
    expect(await fileExists(outputPath)).toBe(false);
    expect(await fileExists(outputPath.replace(/\.json$/, ".mp3"))).toBe(false);
  });
});
