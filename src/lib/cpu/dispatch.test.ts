/**
 * CPU dispatch is single-flight. The orchestrator does not wait out the
 * container, a timed-out caller does not start a second one, and a late
 * completion is kept. No paid provider and no Modal API.
 */

import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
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
import { fileExists, uploadFile } from "@/lib/storage";
import {
  cpuConcatBudgetSeconds,
  cpuDispatchAcceptMs,
  cpuDispatchWaitMs,
  cpuSectionBudgetSeconds,
} from "@/lib/cpu/deadlines";
import { commitSectionAudio, promoteFinishedSections } from "@/lib/cpu/section-publish";
import {
  claimCpuTask,
  completeCpuTask,
  CPU_TASK_MAX_ATTEMPTS,
  enqueueCpuTask,
  getCpuTask,
  requeueExpiredCpuTasks,
} from "@/lib/cpu/tasks";
import { redispatchQueuedCpuTasks, runCpuTask } from "@/lib/cpu/runner";
import * as concatAudio from "@/lib/tts/concat-audio";
import { resetModalWorkspaceDisabled } from "@/lib/modal/workspace-disabled";
import { haltBook, resetRemoteLayerForTests } from "@/lib/remote/layer";
import { readFileSync } from "node:fs";
import path from "node:path";
import { effectiveOrchestratorConcurrency } from "@/worker/concurrency";

const USER_C = "anon_" + "c".repeat(32);
const USER_D = "anon_" + "d".repeat(32);

function toneWav(): Buffer {
  const sampleRate = 16_000;
  const samples = Math.floor(sampleRate * 0.4);
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const value = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.2;
    data.writeInt16LE(Math.max(-32767, Math.min(32767, value * 32767)), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

function listen(
  handler: (body: { taskId?: string; ownerToken?: string }) => Promise<{
    status: number;
    json: unknown;
  }>
): Promise<{ server: Server; url: string; posts: () => number }> {
  let posts = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk as Buffer));
    req.on("end", () => {
      posts += 1;
      void (async () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const body = raw
          ? (JSON.parse(raw) as { taskId?: string; ownerToken?: string })
          : {};
        const result = await handler(body);
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(result.status, { "content-type": "application/json" });
        res.end(JSON.stringify(result.json));
      })();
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
  resetModalWorkspaceDisabled();
  await resetDatabase();
  delete process.env.CPU_RUNNER;
  delete process.env.MODAL_CPU_URL;
  delete process.env.CPU_DISPATCH_ACCEPT_MS;
  delete process.env.CPU_DISPATCH_BUSY_MS;
  delete process.env.CPU_PLACEMENT_LEASE_S;
  delete process.env.TAKEHOME_GLOBAL_ACTIVE;
  delete process.env.TAKEHOME_MAX_INFLIGHT_PER_USER;
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.CPU_RUNNER;
  delete process.env.MODAL_CPU_URL;
  delete process.env.CPU_DISPATCH_ACCEPT_MS;
  delete process.env.CPU_DISPATCH_BUSY_MS;
  delete process.env.CPU_PLACEMENT_LEASE_S;
  delete process.env.TTS_SECTION_MASTER;
  delete process.env.WORKER;
  delete process.env.TTS_SECTION_QA_ENABLED;
  delete process.env.TAKEHOME_GLOBAL_ACTIVE;
  delete process.env.TAKEHOME_MAX_INFLIGHT_PER_USER;
});

describe("a remote refusal is not an accepted placement", () => {
  afterEach(() => {
    resetRemoteLayerForTests();
    vi.unstubAllGlobals();
  });

  async function refusedTask(id: string, jobId: string) {
    process.env.CPU_RUNNER = "modal";
    process.env.MODAL_CPU_URL = "https://cpu.example";
    const logs: string[] = [];
    vi.spyOn(console, "info").mockImplementation((msg) => {
      logs.push(String(msg));
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await enqueueCpuTask({
      id,
      kind: "master",
      jobId,
      sectionIndex: 0,
    });
    const result = await runCpuTask(id);
    const row = await getCpuTask(id);
    return { result, row, logs, fetchMock };
  }

  it("releases the lease when the call is cancelled before it is sent", async () => {
    haltBook("job-refused", "cancelled");
    const { result, row, logs, fetchMock } = await refusedTask(
      "master:job-refused:0",
      "job-refused"
    );
    expect(result).toBe("deferred");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(row?.status).toBe("queued");
    expect(row?.owner_token).toBeNull();
    expect(row?.lease_expires_at).toBeNull();
    const line = logs.find((item) => item.includes("cpu_dispatch")) ?? "";
    expect(line).toContain('"error":"cancelled"');
    expect(line).toContain('"result":"deferred"');
    expect(line).not.toContain("network");
    expect(line).not.toContain('"result":"accepted"');
  });

  it("fish and kokoro callers do not record a refusal as an accepted network error", () => {
    for (const file of [
      "src/lib/tts/providers/fish.ts",
      "src/lib/tts/providers/arthur.ts",
      "src/lib/tts/providers/arthur.ts",
      "src/lib/tts/providers/drew.ts",
      "src/lib/tts/providers/sowell.ts",
    ]) {
      const source = readFileSync(path.join(process.cwd(), file), "utf8");
      expect(source).toContain("remoteFetch");
      expect(source).not.toContain('"network"');
      expect(source).not.toContain("result: \"accepted\"");
    }
  });
});

describe("cpu budgets", () => {
  it("keeps the accept wait far under the section budget, and concat longer than a section", () => {
    expect(cpuDispatchAcceptMs({})).toBe(20_000);
    // A master holds the HTTP call until ffmpeg exits. 15–20s of work
    // was aborting on the 20s accept timer. The longer wait is only the
    // default; an explicit accept still applies, and it stays under the
    // container budget.
    expect(cpuDispatchWaitMs("master", {})).toBe(45_000);
    expect(cpuDispatchWaitMs("master", { CPU_DISPATCH_ACCEPT_MS: "5000" })).toBe(5_000);
    expect(cpuDispatchWaitMs("whisper", {})).toBe(20_000);
    expect(cpuDispatchWaitMs("prep", {})).toBe(20_000);
    expect(cpuDispatchWaitMs("master", {})).toBeLessThan(cpuSectionBudgetSeconds({}) * 1000);
    expect(cpuSectionBudgetSeconds({})).toBe(900);
    expect(cpuConcatBudgetSeconds({})).toBe(3_600);
    expect(cpuDispatchAcceptMs({})).toBeLessThan(cpuSectionBudgetSeconds({}) * 1000);
    expect(cpuConcatBudgetSeconds({})).toBeGreaterThan(cpuSectionBudgetSeconds({}));
    const source = readFileSync(path.join(process.cwd(), "modal/cpu_worker.py"), "utf8");
    expect(source).toContain("CPU_CONCAT_TIMEOUT_S");
    expect(source).toContain("ownerToken");
    expect(source).toContain("FUNCTION_TIMEOUT_S");
    expect(source).toContain("min_containers=0");
    expect(source).not.toMatch(/\bgpu\s*=/);
    expect(effectiveOrchestratorConcurrency({ WORKER_CONCURRENCY: "6" })).toBe(1);
    expect(effectiveOrchestratorConcurrency({ CPU_RUNNER: "modal" })).toBeGreaterThan(1);
  });
});

describe("modal placement", () => {
  it("does not start a second container when the accept times out, and keeps the late success", async () => {
    process.env.CPU_RUNNER = "modal";
    process.env.CPU_DISPATCH_ACCEPT_MS = "400";
    process.env.CPU_PLACEMENT_LEASE_S = "60";
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const seen: string[] = [];
    const live = await listen(async (body) => {
      seen.push(body.ownerToken || "");
      await gate;
      if (body.taskId && body.ownerToken) {
        await completeCpuTask(body.taskId, body.ownerToken);
      }
      return { status: 200, json: { ok: true } };
    });
    process.env.MODAL_CPU_URL = live.url;
    try {
      await enqueueCpuTask({
        id: "master:job-timeout:0",
        kind: "master",
        jobId: "job-timeout",
        sectionIndex: 0,
        inputPath: "audiobooks/job-timeout/raw/0000.wav",
        outputPath: "audiobooks/job-timeout/sections/0000.mp3",
      });
      const first = await runCpuTask("master:job-timeout:0");
      expect(first).toBe("accepted");
      expect(live.posts()).toBe(1);
      const placed = await getCpuTask("master:job-timeout:0");
      expect(placed?.status).toBe("claimed");
      expect(placed?.owner_token).toBeTruthy();
      const second = await runCpuTask("master:job-timeout:0");
      expect(second).toBe("accepted");
      expect(live.posts()).toBe(1);
      release?.();
      await vi.waitFor(async () => {
        expect((await getCpuTask("master:job-timeout:0"))?.status).toBe("done");
      });
      const late = await runCpuTask("master:job-timeout:0");
      expect(late).toBe("done");
      expect(live.posts()).toBe(1);
      expect(await completeCpuTask("master:job-timeout:0", "someone-else")).toBe(false);
    } finally {
      release?.();
      await close(live.server);
    }
  });

  it("lets only one of two overlapping callers post", async () => {
    process.env.CPU_RUNNER = "modal";
    process.env.CPU_DISPATCH_ACCEPT_MS = "5000";
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const live = await listen(async () => {
      await gate;
      return { status: 202, json: { ok: true, accepted: true } };
    });
    process.env.MODAL_CPU_URL = live.url;
    try {
      await enqueueCpuTask({
        id: "master:job-race:0",
        kind: "master",
        jobId: "job-race",
        sectionIndex: 0,
      });
      const both = Promise.all([
        runCpuTask("master:job-race:0"),
        runCpuTask("master:job-race:0"),
      ]);
      await vi.waitFor(() => expect(live.posts()).toBe(1));
      release?.();
      const results = await both;
      expect(live.posts()).toBe(1);
      expect(results.every((result) => result === "accepted" || result === "deferred")).toBe(true);
      expect(results.filter((result) => result === "accepted").length).toBeGreaterThan(0);
      const row = await getCpuTask("master:job-race:0");
      expect(row?.status === "claimed" || row?.status === "queued").toBe(true);
    } finally {
      release?.();
      await close(live.server);
    }
  });

  it("holds a 202 for the work budget so the short placement lease cannot post again", async () => {
    process.env.CPU_RUNNER = "modal";
    process.env.CPU_PLACEMENT_LEASE_S = "30";
    process.env.CPU_CONCAT_TIMEOUT_S = "3600";
    process.env.CPU_DISPATCH_ACCEPT_MS = "2000";
    const live = await listen(async () => ({ status: 202, json: { ok: true, accepted: true } }));
    process.env.MODAL_CPU_URL = live.url;
    try {
      await enqueueCpuTask({
        id: "concat:job-hold",
        kind: "concat",
        jobId: "job-hold",
        outputPath: "audiobooks/job-hold/full.mp3",
      });
      expect(await runCpuTask("concat:job-hold")).toBe("accepted");
      expect(live.posts()).toBe(1);
      const row = await getCpuTask("concat:job-hold");
      const now = Math.floor(Date.now() / 1000);
      expect(Number(row?.lease_expires_at)).toBeGreaterThan(now + 1_800);
      expect(Number(row?.attempts)).toBe(1);
      expect(await runCpuTask("concat:job-hold")).toBe("accepted");
      expect(live.posts()).toBe(1);
    } finally {
      delete process.env.CPU_CONCAT_TIMEOUT_S;
      await close(live.server);
    }
  });

  it("requeues a completed HTTP 500 like a dropped connection so the drain posts it again", async () => {
    process.env.CPU_RUNNER = "modal";
    process.env.CPU_DISPATCH_ACCEPT_MS = "2000";
    const live = await listen(async () => ({ status: 500, json: { ok: false } }));
    process.env.MODAL_CPU_URL = live.url;
    try {
      await enqueueCpuTask({
        id: "concat:job-500",
        kind: "concat",
        jobId: "job-500",
        outputPath: "audiobooks/job-500/full.mp3",
      });
      const result = await runCpuTask("concat:job-500");
      expect(result).toBe("deferred");
      const row = await getCpuTask("concat:job-500");
      expect(row?.status).toBe("queued");
      expect(row?.owner_token).toBeNull();
      expect(row?.lease_expires_at).toBeNull();
      const again = await runCpuTask("concat:job-500");
      expect(again).toBe("deferred");
      expect(live.posts()).toBe(2);
    } finally {
      await close(live.server);
    }
  });

  it("does not accept a disabled-workspace 404 or spend an attempt", async () => {
    process.env.CPU_RUNNER = "modal";
    process.env.CPU_DISPATCH_ACCEPT_MS = "2000";
    const live = await listen(async () => ({
      status: 404,
      json: { error: "workspace ac-disabledtest is disabled." },
    }));
    process.env.MODAL_CPU_URL = live.url;
    try {
      await enqueueCpuTask({
        id: "master:job-disabled:113",
        kind: "master",
        jobId: "job-disabled",
        sectionIndex: 113,
        inputPath: "audiobooks/job-disabled/raw/0113.mp3",
        outputPath: "audiobooks/job-disabled/sections/0113.mp3",
      });
      await enqueueCpuTask({
        id: "master:job-disabled:120",
        kind: "master",
        jobId: "job-disabled",
        sectionIndex: 120,
        inputPath: "audiobooks/job-disabled/raw/0120.mp3",
        outputPath: "audiobooks/job-disabled/sections/0120.mp3",
      });
      expect(await runCpuTask("master:job-disabled:113")).toBe("unavailable");
      const row = await getCpuTask("master:job-disabled:113");
      expect(row?.status).toBe("queued");
      expect(Number(row?.attempts)).toBe(0);
      expect(row?.started_at ?? null).toBeNull();
      expect(String(row?.error_message)).toMatch(/workspace disabled/);
      expect(await runCpuTask("master:job-disabled:120")).toBe("unavailable");
      expect((await getCpuTask("master:job-disabled:120"))?.status).toBe("queued");
      expect(live.posts()).toBe(1);
    } finally {
      await close(live.server);
      resetModalWorkspaceDisabled();
    }
  });

  it("rejects a plain HTTP 404 and does not post it again", async () => {
    process.env.CPU_RUNNER = "modal";
    process.env.CPU_DISPATCH_ACCEPT_MS = "2000";
    const live = await listen(async () => ({ status: 404, json: { ok: false } }));
    process.env.MODAL_CPU_URL = live.url;
    try {
      await enqueueCpuTask({
        id: "master:job-404:0",
        kind: "master",
        jobId: "job-404",
        sectionIndex: 0,
      });
      expect(await runCpuTask("master:job-404:0")).toBe("failed");
      const row = await getCpuTask("master:job-404:0");
      expect(row?.status).toBe("failed");
      expect(Number(row?.attempts)).toBe(0);
      expect(await runCpuTask("master:job-404:0")).toBe("failed");
      expect(live.posts()).toBe(1);
    } finally {
      await close(live.server);
    }
  });

  it("does not resurrect an exhausted concat row into a runnable queue", async () => {
    const id = "concat:job-exhausted";
    await enqueueCpuTask({
      id,
      kind: "concat",
      jobId: "job-exhausted",
      inputPath: "audiobooks/job-exhausted",
      outputPath: "audiobooks/job-exhausted/full.mp3",
    });
    await execute(
      `UPDATE cpu_tasks SET status = 'queued', attempts = 3, finished_at = 1794116698,
         error_message = NULL, started_at = NULL WHERE id = ?`,
      [id]
    );
    await enqueueCpuTask({
      id,
      kind: "concat",
      jobId: "job-exhausted",
      inputPath: "audiobooks/job-exhausted",
      outputPath: "audiobooks/job-exhausted/full.mp3",
    });
    const row = await getCpuTask(id);
    expect(row?.status).toBe("failed");
    expect(Number(row?.attempts)).toBe(3);
    expect(Number(row?.finished_at)).toBe(1794116698);
    expect(row?.error_message).toBeTruthy();
  });

  it("releases a busy container so a later placement can post once", async () => {
    process.env.CPU_RUNNER = "modal";
    process.env.CPU_DISPATCH_BUSY_MS = "0";
    let busy = true;
    const live = await listen(async (body) => {
      if (busy) return { status: 429, json: { ok: false, deferred: true } };
      if (body.taskId && body.ownerToken) await completeCpuTask(body.taskId, body.ownerToken);
      return { status: 200, json: { ok: true } };
    });
    process.env.MODAL_CPU_URL = live.url;
    try {
      await enqueueCpuTask({
        id: "master:job-429:0",
        kind: "master",
        jobId: "job-429",
        sectionIndex: 0,
      });
      expect(await runCpuTask("master:job-429:0")).toBe("deferred");
      expect((await getCpuTask("master:job-429:0"))?.status).toBe("queued");
      busy = false;
      expect(await runCpuTask("master:job-429:0")).toBe("done");
      expect(live.posts()).toBe(2);
    } finally {
      await close(live.server);
    }
  });

  it("posts again while the first container is still busy", async () => {
    process.env.CPU_RUNNER = "modal";
    process.env.CPU_DISPATCH_BUSY_MS = "2000";
    let posts = 0;
    const live = await listen(async (body) => {
      posts += 1;
      if (posts === 1) return { status: 429, json: { ok: false, deferred: true } };
      if (body.taskId && body.ownerToken) await completeCpuTask(body.taskId, body.ownerToken);
      return { status: 200, json: { ok: true } };
    });
    process.env.MODAL_CPU_URL = live.url;
    try {
      await enqueueCpuTask({
        id: "master:job-overlap:1",
        kind: "master",
        jobId: "job-overlap",
        sectionIndex: 1,
      });
      expect(await runCpuTask("master:job-overlap:1")).toBe("done");
      expect(live.posts()).toBe(2);
      expect((await getCpuTask("master:job-overlap:1"))?.status).toBe("done");
    } finally {
      await close(live.server);
    }
  });

  it("reclaims an expired placement after the caller is gone and fences the old owner", async () => {
    process.env.CPU_RUNNER = "modal";
    process.env.CPU_DISPATCH_ACCEPT_MS = "300";
    const live = await listen(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      return { status: 200, json: { ok: true } };
    });
    process.env.MODAL_CPU_URL = live.url;
    try {
      await enqueueCpuTask({
        id: "master:job-dead:0",
        kind: "master",
        jobId: "job-dead",
        sectionIndex: 0,
      });
      expect(await runCpuTask("master:job-dead:0")).toBe("accepted");
      const owner = (await getCpuTask("master:job-dead:0"))?.owner_token || "";
      expect(owner).not.toBe("");
      await execute(
        `UPDATE cpu_tasks SET lease_expires_at = unixepoch() - 1 WHERE id = ?`,
        ["master:job-dead:0"]
      );
      expect(await requeueExpiredCpuTasks()).toBe(1);
      expect((await getCpuTask("master:job-dead:0"))?.status).toBe("queued");
      expect(await completeCpuTask("master:job-dead:0", owner)).toBe(false);
    } finally {
      await close(live.server);
    }
  });
});

describe("queued cpu tasks are redispatched", () => {
  it("retires opening Whisper tasks left by an older worker and dispatches index 2", async () => {
    process.env.CPU_RUNNER = "modal";
    const posted: string[] = [];
    const live = await listen(async ({ taskId }) => {
      posted.push(taskId!);
      return { status: 202, json: { ok: true } };
    });
    process.env.MODAL_CPU_URL = live.url;
    const ids = [0, 1, 2].map((index) => `whisper:job-old:${index}`);
    try {
      for (const [index, id] of ids.entries()) {
        await enqueueCpuTask({ id, kind: "whisper", jobId: "job-old", sectionIndex: index });
      }
      await redispatchQueuedCpuTasks();
      expect(posted).toEqual([ids[2]]);
      expect((await getCpuTask(ids[0]!))?.status).toBe("cancelled");
      expect((await getCpuTask(ids[1]!))?.status).toBe("cancelled");
      expect((await getCpuTask(ids[2]!))?.status).toBe("claimed");
    } finally {
      await close(live.server);
    }
  });

  it("posts a queued row once and does not post a live claim again", async () => {
    process.env.CPU_RUNNER = "modal";
    process.env.CPU_DISPATCH_ACCEPT_MS = "2000";
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const live = await listen(async () => {
      await held;
      return { status: 202, json: { ok: true, accepted: true } };
    });
    process.env.MODAL_CPU_URL = live.url;
    try {
      await enqueueCpuTask({
        id: "concat:job-again",
        kind: "concat",
        jobId: "job-again",
      });
      const first = redispatchQueuedCpuTasks();
      await vi.waitFor(() => expect(live.posts()).toBe(1));
      expect(await redispatchQueuedCpuTasks()).toBe(0);
      expect(live.posts()).toBe(1);
      expect((await getCpuTask("concat:job-again"))?.status).toBe("claimed");
      release();
      expect(await first).toBe(1);
      expect(await redispatchQueuedCpuTasks()).toBe(0);
      expect(live.posts()).toBe(1);
    } finally {
      release();
      await close(live.server);
    }
  });

  it("posts a queued row whose previous deadline has passed, and skips an exhausted attempt count", async () => {
    process.env.CPU_RUNNER = "modal";
    const live = await listen(async () => ({ status: 202, json: { ok: true } }));
    process.env.MODAL_CPU_URL = live.url;
    try {
      await enqueueCpuTask({ id: "concat:job-late", kind: "concat", jobId: "job-late" });
      await enqueueCpuTask({
        id: "concat:job-spent",
        kind: "concat",
        jobId: "job-spent",
      });
      await enqueueCpuTask({
        id: "concat:job-open",
        kind: "concat",
        jobId: "job-open",
      });
      await execute(`UPDATE cpu_tasks SET deadline_at = unixepoch() - 5 WHERE id = ?`, [
        "concat:job-late",
      ]);
      await execute(`UPDATE cpu_tasks SET attempts = ? WHERE id = ?`, [
        CPU_TASK_MAX_ATTEMPTS,
        "concat:job-spent",
      ]);
      await execute(`UPDATE cpu_tasks SET deadline_at = unixepoch() + 60 WHERE id = ?`, [
        "concat:job-open",
      ]);
      expect(await redispatchQueuedCpuTasks()).toBe(2);
      expect(live.posts()).toBe(2);
      expect((await getCpuTask("concat:job-late"))?.status).toBe("claimed");
      expect((await getCpuTask("concat:job-late"))?.attempts).toBe(1);
      expect((await getCpuTask("concat:job-spent"))?.status).toBe("queued");
      expect((await getCpuTask("concat:job-open"))?.status).toBe("claimed");
    } finally {
      await close(live.server);
    }
  });

  it("closes a concat whose output is already the book and still posts one whose file is missing", async () => {
    process.env.CPU_RUNNER = "modal";
    process.env.CPU_DISPATCH_ACCEPT_MS = "2000";
    const posted: string[] = [];
    const live = await listen(async (body) => {
      if (body.taskId) posted.push(body.taskId);
      return { status: 202, json: { ok: true, accepted: true } };
    });
    process.env.MODAL_CPU_URL = live.url;
    const kept = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const missing = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    try {
      const upload = await seedUpload({
        id: "33333333-3333-4333-8333-333333333333",
        userId: USER_A,
        text: "The harbor was quiet.",
      });
      const keptPath = `audiobooks/${kept}/full.mp3`;
      const missingPath = `audiobooks/${missing}/full.mp3`;
      await seedJob({
        id: kept,
        userId: USER_A,
        pdfStoragePath: upload,
        status: "ready",
        audioStoragePath: keptPath,
        totalSections: 1,
      });
      await seedJob({
        id: missing,
        userId: USER_A,
        pdfStoragePath: upload,
        status: "ready",
        audioStoragePath: missingPath,
        totalSections: 1,
      });
      await execute(`UPDATE jobs SET duration_seconds = ? WHERE id = ?`, [32892, kept]);
      await uploadFile(`audiobooks/${kept}`, "full.mp3", fakeMp3(), "audio/mpeg");
      await enqueueCpuTask({
        id: `concat:${kept}`,
        kind: "concat",
        jobId: kept,
        outputPath: keptPath,
      });
      await enqueueCpuTask({
        id: `concat:${missing}`,
        kind: "concat",
        jobId: missing,
        outputPath: missingPath,
      });
      expect(await redispatchQueuedCpuTasks()).toBe(2);
      expect(posted).toEqual([`concat:${missing}`]);
      expect((await getCpuTask(`concat:${kept}`))?.status).toBe("done");
      expect((await getCpuTask(`concat:${kept}`))?.attempts).toBe(1);
      expect((await getCpuTask(`concat:${missing}`))?.status).toBe("claimed");
      expect((await jobRow(kept))?.audio_storage_path).toBe(keptPath);
      expect((await jobRow(kept))?.duration_seconds).toBe(32892);
      expect(await fileExists(keptPath)).toBe(true);
    } finally {
      await close(live.server);
    }
  });

  it("still posts a concat when the stored object is not the ready book's path", async () => {
    process.env.CPU_RUNNER = "modal";
    process.env.CPU_DISPATCH_ACCEPT_MS = "2000";
    const posted: string[] = [];
    const live = await listen(async (body) => {
      if (body.taskId) posted.push(body.taskId);
      return { status: 202, json: { ok: true, accepted: true } };
    });
    process.env.MODAL_CPU_URL = live.url;
    const stale = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const rolling = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    try {
      const upload = await seedUpload({
        id: "44444444-4444-4444-8444-444444444444",
        userId: USER_A,
        text: "The harbor was quiet.",
      });
      const stalePath = `audiobooks/${stale}/full.mp3`;
      const rollingPath = `audiobooks/${rolling}/full.mp3`;
      await seedJob({
        id: stale,
        userId: USER_A,
        pdfStoragePath: upload,
        status: "ready",
        totalSections: 1,
      });
      await seedJob({
        id: rolling,
        userId: USER_A,
        pdfStoragePath: upload,
        status: "processing",
        audioStoragePath: rollingPath,
        totalSections: 2,
      });
      await uploadFile(`audiobooks/${stale}`, "full.mp3", fakeMp3(), "audio/mpeg");
      await uploadFile(`audiobooks/${rolling}`, "full.mp3", fakeMp3(), "audio/mpeg");
      await enqueueCpuTask({
        id: `concat:${stale}`,
        kind: "concat",
        jobId: stale,
        outputPath: stalePath,
      });
      await enqueueCpuTask({
        id: `concat:${rolling}`,
        kind: "concat",
        jobId: rolling,
        outputPath: rollingPath,
      });
      expect(await redispatchQueuedCpuTasks()).toBe(2);
      expect(posted.sort()).toEqual([`concat:${rolling}`, `concat:${stale}`].sort());
      expect((await getCpuTask(`concat:${stale}`))?.status).toBe("claimed");
      expect((await getCpuTask(`concat:${rolling}`))?.status).toBe("claimed");
      expect((await jobRow(stale))?.audio_storage_path ?? null).toBeNull();
    } finally {
      await close(live.server);
    }
  });

  it.each([null, "missing"])("publishes a full file when the ready book's path is %s", async (storedPath) => {
    const live = await import("@/lib/tts/live-join");
    const playlist = vi.spyOn(live, "syncLiveSectionPlaylist").mockResolvedValue(undefined);
    const upload = await seedUpload({
      id: "11111111-1111-4111-8111-111111111111",
      userId: USER_A,
      text: "The harbor was quiet.",
    });
    const jobId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    await seedJob({
      id: jobId,
      userId: USER_A,
      pdfStoragePath: upload,
      status: "ready",
      audioStoragePath: storedPath ? `audiobooks/${jobId}/missing/full.mp3` : null,
      totalSections: 1,
      segments: [
        {
          index: 0,
          status: "ready",
          path: `audiobooks/${jobId}/sections/0000.mp3`,
          durationSeconds: 4,
        },
      ],
    });
    await execute(
      `UPDATE jobs SET warning = ?, duration_seconds = NULL WHERE id = ?`,
      ["The full download is still being prepared.", jobId]
    );
    vi.spyOn(concatAudio, "materializeFullAudiobook").mockImplementation(
      async (_id, _segments, _total, opts) =>
        (await uploadFile(opts!.outputPrefix!, "full.mp3", fakeMp3(), "audio/mpeg")).path
    );
    const taskId = `concat:${jobId}`;
    const owner = "c".repeat(32);
    await enqueueCpuTask({ id: taskId, kind: "concat", jobId });
    expect(await claimCpuTask(taskId, owner)).toBe(true);
    expect(await runCpuTask(taskId, { adoptOwner: owner })).toBe("done");
    const row = await jobRow(jobId);
    expect(row?.audio_storage_path).toMatch(new RegExp(`^audiobooks/${jobId}/final/cpu-${owner}-[a-f0-9]{32}/full\\.mp3$`));
    expect((await getCpuTask(taskId))?.output_path).toBe(row?.audio_storage_path);
    expect(row?.duration_seconds).toBe(4);
    expect(row?.warning).toBeNull();
    expect(playlist).toHaveBeenCalledWith(
      jobId,
      expect.any(Array),
      { complete: true }
    );
  });
});

describe("a remote cpu wait does not block another book", () => {
  it("synthesizes a second book while the first container has not finished", async () => {
    process.env.TTS_SECTION_MASTER = "1";
    process.env.WORKER = "1";
    process.env.TTS_SECTION_QA_ENABLED = "0";
    process.env.CPU_RUNNER = "modal";
    process.env.CPU_DISPATCH_ACCEPT_MS = "400";
    process.env.CPU_YIELD_SEC = "30";
    const live = await listen(async (body) => {
      // Prep rows execute like a real container would; only the section
      // master stays wedged, which is what this test is about.
      if (body.taskId?.startsWith("prep:") && body.ownerToken) {
        void runCpuTask(body.taskId, { adoptOwner: body.ownerToken }).catch(() => undefined);
        return { status: 202, json: { ok: true, accepted: true } };
      }
      await new Promise((resolve) => setTimeout(resolve, 30_000));
      return { status: 202, json: { ok: true, accepted: true } };
    });
    process.env.MODAL_CPU_URL = live.url;
    const text = "The harbor was quiet after the rain.";
    const idA = "55555555-5555-4555-8555-555555555555";
    const idB = "66666666-6666-4666-8666-666666666666";
    const pathA = await seedUpload({ id: idA, userId: USER_A, text });
    const pathB = await seedUpload({ id: idB, userId: USER_B, text });
    await seedJob({
      id: "job-wait-cpu",
      userId: USER_A,
      pdfStoragePath: pathA,
      ttsProvider: "openrouter",
      providerVoiceId: "Achernar",
      catalogVoiceId: "standard",
    });
    await seedJob({
      id: "job-other",
      userId: USER_B,
      pdfStoragePath: pathB,
      ttsProvider: "openrouter",
      providerVoiceId: "Achernar",
      catalogVoiceId: "standard",
    });
    const providers = await import("@/lib/tts/providers");
    const fake = createFakeProvider(() => ({ audio: toneWav(), contentType: "audio/wav" }));
    vi.spyOn(providers, "resolveStockAdapter").mockReturnValue(fake);
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    try {
      const started = Date.now();
      const waiting = await processTakehomeTick("job-wait-cpu", {
        sectionsPerTick: 1,
        deadlineMs: Date.now() + 30_000,
      });
      expect(Date.now() - started).toBeLessThan(15_000);
      expect(waiting.done).toBe(false);
      expect(waiting.yieldSlot).toBe(true);
      const waitingRow = await jobRow("job-wait-cpu");
      expect(waitingRow?.status).toBe("queued");
      const segments = JSON.parse(String(waitingRow?.segments_json)) as Array<{
        status: string;
        rawPath?: string;
      }>;
      expect(segments[0]?.status).toBe("mastering");
      expect(segments[0]?.rawPath).toMatch(/\/raw\//);
      expect(await fileExists(String(segments[0]?.rawPath))).toBe(true);
      expect(await fileExists("audiobooks/job-wait-cpu/sections/0000.mp3")).toBe(false);
      const callsAfterWait = fake.calls.length;
      expect(callsAfterWait).toBeGreaterThan(0);
      delete process.env.CPU_RUNNER;
      delete process.env.TTS_SECTION_MASTER;
      const other = await processTakehomeTick("job-other", {
        sectionsPerTick: 1,
        deadlineMs: Date.now() + 60_000,
      });
      expect(other.done).toBe(true);
      expect((await jobRow("job-other"))?.status).toBe("ready");
      expect(fake.calls.length).toBe(callsAfterWait + 1);
      const still = JSON.parse(String((await jobRow("job-wait-cpu"))?.segments_json)) as Array<{
        status: string;
      }>;
      expect(still[0]?.status).toBe("mastering");
      // The opening is packed locally. The only Modal CPU post is the wedged master placement.
      expect(live.posts()).toBe(1);
    } finally {
      await close(live.server);
    }
  }, 90_000);
});

describe("raw audio is not spoken again", () => {
  it("masters an uploaded raw take when the segment row was never saved", async () => {
    process.env.TTS_SECTION_MASTER = "1";
    process.env.WORKER = "1";
    process.env.TTS_SECTION_QA_ENABLED = "0";
    const text = "The harbor was quiet after the rain.";
    const uploadId = "77777777-7777-4777-8777-777777777777";
    const pdfPath = await seedUpload({
      id: uploadId,
      userId: USER_A,
      text,
    });
    await seedJob({
      id: "job-orphan",
      userId: USER_A,
      pdfStoragePath: pdfPath,
      ttsProvider: "openrouter",
      providerVoiceId: "Achernar",
      catalogVoiceId: "standard",
      // Packing writes total_sections before any section is spoken. A crash
      // that left a raw take is a resume, so recovery still runs.
      totalSections: 1,
    });
    const { uploadFile } = await import("@/lib/storage");
    await uploadFile(
      "audiobooks/job-orphan/raw",
      "0000.wav",
      toneWav(),
      "audio/wav"
    );
    const providers = await import("@/lib/tts/providers");
    const fake = createFakeProvider(() => {
      throw new Error("raw take must not be synthesized again");
    });
    vi.spyOn(providers, "resolveStockAdapter").mockReturnValue(fake);
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    const result = await processTakehomeTick("job-orphan", {
      sectionsPerTick: 1,
      deadlineMs: Date.now() + 60_000,
    });
    expect(result.done).toBe(true);
    expect(fake.calls).toHaveLength(0);
    const row = await jobRow("job-orphan");
    expect(row?.status).toBe("ready");
    const segments = JSON.parse(String(row?.segments_json)) as Array<{
      status: string;
      mastered?: boolean;
      path: string;
      rawPath?: string;
    }>;
    expect(segments[0]?.status).toBe("ready");
    expect(segments[0]?.mastered).toBe(true);
    expect(segments[0]?.rawPath).toBe("audiobooks/job-orphan/raw/0000.wav");
    expect(await fileExists(String(segments[0]?.path))).toBe(true);
    expect(await fileExists(String(segments[0]?.rawPath))).toBe(true);
  }, 90_000);

  it("does not treat a brand-new book as an orphan recovery", async () => {
    process.env.TTS_SECTION_MASTER = "1";
    process.env.WORKER = "1";
    process.env.TTS_SECTION_QA_ENABLED = "0";
    const text = "The harbor was quiet after the rain.";
    const uploadId = "77777777-7777-4777-8777-777777777778";
    const pdfPath = await seedUpload({
      id: uploadId,
      userId: USER_A,
      text,
    });
    await seedJob({
      id: "job-fresh",
      userId: USER_A,
      pdfStoragePath: pdfPath,
      ttsProvider: "openrouter",
      providerVoiceId: "Achernar",
      catalogVoiceId: "standard",
    });
    const { uploadFile } = await import("@/lib/storage");
    await uploadFile(
      "audiobooks/job-fresh/raw",
      "0000.wav",
      toneWav(),
      "audio/wav"
    );
    const providers = await import("@/lib/tts/providers");
    const fake = createFakeProvider(() => ({
      audio: fakeMp3(2048, 3),
      contentType: "audio/mpeg",
    }));
    vi.spyOn(providers, "resolveStockAdapter").mockReturnValue(fake);
    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick("job-fresh", {
      sectionsPerTick: 1,
      deadlineMs: Date.now() + 60_000,
    });
    // Nothing had been packed yet, so the planted raw take is not adopted.
    // The section is spoken on this first tick.
    expect(fake.calls.length).toBeGreaterThan(0);
  }, 90_000);
});

describe("cluster admission", () => {
  it("stops a third book while two synthesis leases are live", async () => {
    process.env.TAKEHOME_GLOBAL_ACTIVE = "2";
    process.env.TAKEHOME_MAX_INFLIGHT_PER_USER = "2";
    const { claimTakehomeLease } = await import("@/lib/tts/process-job");
    for (const [id, user] of [
      ["cap-a", USER_A],
      ["cap-b", USER_B],
      ["cap-c", USER_C],
    ] as const) {
      const pdfPath = await seedUpload({
        id: `88888888-8888-4888-8888-88888888888${id === "cap-a" ? "1" : id === "cap-b" ? "2" : "3"}`,
        userId: user,
        text: "Short.",
      });
      await seedJob({
        id,
        userId: user,
        pdfStoragePath: pdfPath,
        ttsProvider: "openrouter",
        providerVoiceId: "Achernar",
        catalogVoiceId: "standard",
      });
    }
    expect(await claimTakehomeLease("cap-a")).toBeTruthy();
    expect(await claimTakehomeLease("cap-b")).toBeTruthy();
    expect(await claimTakehomeLease("cap-c")).toBeNull();
    const rows = await query<{ id: string; status: string }>(
      `SELECT id, status FROM jobs WHERE id LIKE 'cap-%' ORDER BY id`
    );
    expect(rows.filter((row) => row.status === "processing")).toHaveLength(2);
    expect(rows.find((row) => row.id === "cap-c")?.status).toBe("queued");
  });

  it("runs two worker loops across users without stacking local cpu slots", async () => {
    process.env.TTS_SECTION_QA_ENABLED = "0";
    process.env.TAKEHOME_MAX_INFLIGHT_PER_USER = "1";
    process.env.TAKEHOME_GLOBAL_ACTIVE = "2";
    delete process.env.CPU_RUNNER;
    expect(effectiveOrchestratorConcurrency(process.env)).toBe(1);
    const users = [USER_A, USER_B, USER_C, USER_D];
    const text = "The harbor was quiet after the rain.";
    const paths: string[] = [];
    for (let i = 0; i < users.length; i++) {
      const uploadId = `9999999${i}-9999-4999-8999-999999999999`;
      paths.push(await seedUpload({ id: uploadId, userId: users[i]!, text }));
    }
    const userById = new Map<string, string>();
    for (let i = 0; i < 8; i++) {
      const id = `fleet-${i}`;
      const userId = users[i % users.length]!;
      userById.set(id, userId);
      await seedJob({
        id,
        userId,
        pdfStoragePath: paths[i % users.length]!,
        ttsProvider: "openrouter",
        providerVoiceId: "Achernar",
        catalogVoiceId: "standard",
      });
    }
    const providers = await import("@/lib/tts/providers");
    let active = 0;
    let maxActive = 0;
    let releaseFleet: (() => void) | null = null;
    const fleetGate = new Promise<void>((resolve) => {
      releaseFleet = resolve;
    });
    let entered = 0;
    const fake = createFakeProvider(async () => {
      entered += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      if (entered >= 2) releaseFleet?.();
      await fleetGate;
      active -= 1;
      return { audio: fakeMp3(), contentType: "audio/mpeg" };
    });
    vi.spyOn(providers, "resolveStockAdapter").mockReturnValue(fake);
    const { TakehomeWorkerLoop } = await import("@/worker/takehome-loop");
    const {
      listDrainableTakehomeJobs,
      releaseExpiredTakehomeLeases,
      runTakehomeUntilSettled,
    } = await import("@/lib/tts/process-job");
    const runner = {
      runUntilSettled: runTakehomeUntilSettled,
      listDrainable: listDrainableTakehomeJobs,
      releaseExpired: releaseExpiredTakehomeLeases,
    };
    const loopA = new TakehomeWorkerLoop({
      concurrency: 1,
      budgetMs: 60_000,
      runner,
      log: { info: () => {}, error: () => {} },
    });
    const loopB = new TakehomeWorkerLoop({
      concurrency: 1,
      budgetMs: 60_000,
      runner,
      log: { info: () => {}, error: () => {} },
    });
    const started = Date.now();
    while (Date.now() - started < 90_000) {
      await Promise.all([loopA.drain(), loopB.drain()]);
      const rows = await query<{ status: string; n: number }>(
        `SELECT status, COUNT(*) AS n FROM jobs WHERE id LIKE 'fleet-%' GROUP BY status`
      );
      const ready = Number(rows.find((row) => row.status === "ready")?.n || 0);
      const failed = Number(rows.find((row) => row.status === "failed")?.n || 0);
      if (ready + failed === 8 && loopA.inflightCount === 0 && loopB.inflightCount === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    loopA.stop();
    loopB.stop();
    const rows = await query<{ id: string; status: string; user_id: string; audio_storage_path: string | null }>(
      `SELECT id, status, user_id, audio_storage_path FROM jobs WHERE id LIKE 'fleet-%'`
    );
    expect(rows.filter((row) => row.status === "failed")).toHaveLength(0);
    expect(rows.filter((row) => row.status === "ready")).toHaveLength(8);
    expect(new Set(rows.map((row) => row.audio_storage_path)).size).toBe(8);
    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(2);
    expect(new Set(rows.map((row) => row.user_id)).size).toBe(4);
  }, 120_000);
});

describe("section publish stays unpublished until the task is done", () => {
  it("leaves mastering set when the remote task has only been accepted", async () => {
    process.env.TTS_SECTION_MASTER = "1";
    process.env.WORKER = "1";
    process.env.CPU_RUNNER = "modal";
    process.env.CPU_DISPATCH_ACCEPT_MS = "300";
    const live = await listen(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      return { status: 500, json: { ok: false } };
    });
    process.env.MODAL_CPU_URL = live.url;
    try {
      const committed = await commitSectionAudio({
        jobId: "job-accept",
        index: 0,
        audio: toneWav(),
        extension: "wav",
        contentType: "audio/wav",
        chain: "podcast",
        qaDeferred: false,
      });
      expect(committed.ready).toBe(false);
      expect(committed.rawPath).toBe("audiobooks/job-accept/raw/0000.wav");
      expect(await fileExists("audiobooks/job-accept/sections/0000.mp3")).toBe(false);
      const promoted = await promoteFinishedSections("job-accept", [
        { index: 0, path: "", status: "mastering", rawPath: committed.rawPath },
      ]);
      expect(promoted.waiting).toBe(true);
      expect(promoted.segments[0]?.status).toBe("mastering");
      expect(live.posts()).toBe(1);
    } finally {
      await close(live.server);
    }
  });
});
