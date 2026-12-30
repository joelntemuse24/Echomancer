/**
 * Bench: tick start -> section 0 handed to the speech provider.
 *
 * Drives the real `processTakehomeTick` for an OmniVoice clone book and a
 * stock Kokoro (Drew) book against the in-memory database and temp storage
 * the unit tests use (`src/test/setup-env.ts`, `src/test/harness.ts`), with
 * only the provider HTTP endpoints faked. The fake provider records the
 * moment the first non-warm section-0 call arrives and then never answers,
 * so the number is the handoff itself, not a render. A 20 ms heartbeat
 * running through the tick measures the longest event-loop stall (largest
 * gap beyond the 20 ms cadence) up to that handoff.
 *
 * The frozen-script prep worker is warmed before the tick when the branch
 * has one, mirroring the take-home worker warming it at process start;
 * the warm time is reported separately (`warmPrepWorkerMs`, null where
 * the branch has no prep worker). Pass `--no-warm` to include the spawn
 * in the tick instead.
 *
 * Usage:
 *   npx tsx scripts/bench-opening-prep.ts <book.txt> [--provider=both|clone|kokoro]
 *       [--limit-chars=5000] [--no-warm]
 *   BENCH_TEXT=<book.txt> BENCH_PROVIDER=clone npx tsx scripts/bench-opening-prep.ts
 *
 * `--limit-chars=N` truncates the text to its first N characters (for
 * small-book baselines). On a branch without the prep worker (origin/main)
 * the same file runs unchanged, which is how before/after numbers are
 * taken: copy this script into a worktree of the older revision (with
 * node_modules available) and run it there.
 *
 * Each provider runs in its own child process so the hung provider call
 * cannot leak into the next measurement.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

type ProviderKind = "clone" | "kokoro";

const OMNIVOICE_URL =
  "https://bench--echomancer-omnivoice-synthesize-batch.modal.run";
const KOKORO_GPU_URL = "https://bench--echomancer-kokoro-gpu.modal.run";
const RESULT_PREFIX = "BENCH_RESULT ";

function parseArgs(argv: string[]) {
  let textPath: string | null = null;
  let providerArg: string | null = null;
  let limitChars: number | null = null;
  let noWarm = false;
  let child: ProviderKind | null = null;
  for (const arg of argv) {
    if (arg.startsWith("--provider=")) providerArg = arg.slice("--provider=".length);
    else if (arg.startsWith("--limit-chars="))
      limitChars = Number(arg.slice("--limit-chars=".length));
    else if (arg === "--no-warm") noWarm = true;
    else if (arg.startsWith("--child=")) {
      const value = arg.slice("--child=".length);
      child = value === "clone" || value === "kokoro" ? value : null;
    } else if (!arg.startsWith("--") && !textPath) textPath = arg;
  }
  return { textPath, providerArg, limitChars, noWarm, child };
}

function loadText(textPath: string | null, limitChars: number | null): string {
  const file = textPath || process.env.BENCH_TEXT || null;
  if (!file) {
    throw new Error(
      "usage: bench-opening-prep.ts <book.txt> [--provider=both|clone|kokoro] [--limit-chars=N] [--no-warm]\n" +
        "  or set BENCH_TEXT=<book.txt>"
    );
  }
  const raw = readFileSync(file, "utf8");
  const limit =
    limitChars ??
    (process.env.BENCH_LIMIT_CHARS ? Number(process.env.BENCH_LIMIT_CHARS) : null);
  return limit != null && Number.isFinite(limit) && limit > 0 && limit < raw.length
    ? raw.slice(0, limit)
    : raw;
}

async function runChild(provider: ProviderKind, text: string, noWarm: boolean) {
  // Test-harness environment first (in-memory Turso, temp storage, no live
  // provider or Modal credentials), exactly as vitest setup does.
  await import("@/test/setup-env");

  delete process.env.KOKORO_GPU_URL;
  delete process.env.KOKORO_GPU_TOKEN;
  delete process.env.KOKORO_LOCAL_OPENER_URL;
  delete process.env.KOKORO_LOCAL;
  delete process.env.DREW_ENABLED;
  delete process.env.DREW_URL;
  delete process.env.DREW_TOKEN;
  delete process.env.OMNIVOICE_TTS_URL;
  delete process.env.OMNIVOICE_TOKEN;
  process.env.TTS_SECTION_CACHE = "1";
  process.env.OMNIVOICE_SECTION_QA = "0";
  process.env.TTS_SECTION_QA_ENABLED = "0";
  if (provider === "clone") {
    process.env.OMNIVOICE_TTS_URL = OMNIVOICE_URL;
    process.env.OMNIVOICE_TOKEN = "bench-token";
  } else {
    process.env.KOKORO_GPU_URL = KOKORO_GPU_URL;
    process.env.KOKORO_GPU_TOKEN = "bench-token";
  }

  const harness = await import("@/test/harness");
  const { execute } = await import("@/lib/turso");
  const { processTakehomeTick } = await import("@/lib/tts/process-job");
  const frozen = (await import("@/lib/tts/frozen-script").catch(() => null)) as {
    warmFrozenPrepWorker?: () => Promise<void>;
  } | null;

  const jobId = randomUUID();
  const uploadId = randomUUID();
  await harness.resetDatabase();

  const CLONE_ID = "clone:96a74157-aaaa-4bbb-8ccc-ddddeeeeffff";
  if (provider === "clone") {
    const pdfPath = await harness.seedUpload({
      id: uploadId,
      userId: harness.SIGNED_IN_A,
      text,
    });
    await harness.seedJob({
      id: jobId,
      userId: harness.SIGNED_IN_A,
      pdfStoragePath: pdfPath,
      catalogVoiceId: CLONE_ID,
      ttsProvider: "fish",
      providerVoiceId: "clone-ref",
      model: "s2.1-pro-base",
      ttsOptions: { model: "s2.1-pro-base", pauseStyle: "normal" },
    });
    const { uploadFile } = await import("@/lib/storage");
    const samplePath = "clones/saved/sample.wav";
    await uploadFile(
      "clones/saved",
      "sample.wav",
      Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(28), Buffer.from("WAVE"), Buffer.alloc(4096)]),
      "audio/wav"
    ).catch(() => undefined);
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
      [CLONE_ID.slice("clone:".length), harness.SIGNED_IN_A, "clone-ref", "Bench Clone", samplePath, samplePath]
    );
  } else {
    const pdfPath = await harness.seedUpload({ id: uploadId, userId: harness.USER_A, text });
    await harness.seedJob({
      id: jobId,
      userId: harness.USER_A,
      pdfStoragePath: pdfPath,
      ttsProvider: "drew",
      catalogVoiceId: "drew",
      providerVoiceId: "drew",
      model: "kokoro/drew",
    });
  }

  let warmMs: number | null = null;
  if (!noWarm && typeof frozen?.warmFrozenPrepWorker === "function") {
    const warmStart = performance.now();
    await frozen.warmFrozenPrepWorker();
    warmMs = Math.round(performance.now() - warmStart);
  }

  let firstDispatchAt = -1;
  let providerCalls = 0;
  let warmCalls = 0;
  let resolveDispatch!: () => void;
  const dispatched = new Promise<void>((resolve) => {
    resolveDispatch = resolve;
  });
  let t0 = 0;
  globalThis.fetch = (async (url: unknown, init?: { body?: unknown }) => {
    providerCalls += 1;
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    } catch {
      body = {};
    }
    if (body.warm === true) {
      warmCalls += 1;
      return Response.json(
        provider === "clone" ? { ok: true } : { ok: true, state: "warm", device: "cuda" }
      );
    }
    if (firstDispatchAt < 0) {
      firstDispatchAt = performance.now() - t0;
      resolveDispatch();
    }
    // Never answer: the measurement is the handoff, and this process
    // exits as soon as the handoff is recorded.
    return new Promise<Response>(() => {});
  }) as typeof fetch;

  let lastBeat = performance.now();
  let maxStallMs = 0;
  let beats = 0;
  const stallEvents: Array<{ atMs: number; gapMs: number }> = [];
  const heartbeat = setInterval(() => {
    const now = performance.now();
    const excess = now - lastBeat - 20;
    maxStallMs = Math.max(maxStallMs, excess);
    if (excess > 50 && stallEvents.length < 20) {
      stallEvents.push({ atMs: Math.round(now - t0), gapMs: Math.round(excess) });
    }
    lastBeat = now;
    beats += 1;
  }, 20);

  t0 = performance.now();
  lastBeat = t0;
  const tick = processTakehomeTick(
    jobId,
    provider === "clone"
      ? { sectionsPerTick: 1 }
      : { deadlineMs: Date.now() + 60_000 }
  );
  void tick.catch(() => undefined);
  await dispatched;
  clearInterval(heartbeat);
  console.log(
    RESULT_PREFIX +
      JSON.stringify({
        provider,
        chars: text.length,
        tickStartToSection0Ms: Math.round(firstDispatchAt),
        maxLoopStallUntilSection0Ms: Math.round(maxStallMs),
        stallEventsOver50Ms: stallEvents,
        beatsUntilSection0: beats,
        warmPrepWorkerMs: warmMs,
        warmProviderCallsBeforeSection0: warmCalls,
        providerCallsBeforeSection0: providerCalls,
      })
  );
  process.exit(0);
}

function runParent() {
  const scriptPath = fileURLToPath(import.meta.url);
  const repoRoot = path.join(path.dirname(scriptPath), "..");
  const tsxBin = path.join(repoRoot, "node_modules", ".bin", "tsx");
  const executable = existsSync(tsxBin) ? tsxBin : "tsx";
  const { textPath, providerArg, limitChars, noWarm } = parseArgs(process.argv.slice(2));
  const providerEnv = providerArg || process.env.BENCH_PROVIDER || "both";
  const providers: ProviderKind[] =
    providerEnv === "clone"
      ? ["clone"]
      : providerEnv === "kokoro"
        ? ["kokoro"]
        : ["clone", "kokoro"];
  const forward: string[] = [];
  if (textPath) forward.push(textPath);
  if (limitChars != null) forward.push(`--limit-chars=${limitChars}`);
  if (noWarm) forward.push("--no-warm");

  let failed = false;
  for (const provider of providers) {
    const result = spawnSync(executable, [scriptPath, ...forward, `--child=${provider}`], {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...process.env },
      maxBuffer: 64 * 1024 * 1024,
    });
    const line = String(result.stdout ?? "")
      .split("\n")
      .find((entry) => entry.startsWith(RESULT_PREFIX));
    if (!line) {
      failed = true;
      console.error(`[bench] ${provider} produced no result (exit ${result.status})`);
      if (result.stderr) console.error(String(result.stderr).slice(-4000));
      if (result.stdout) console.error(String(result.stdout).slice(-4000));
      continue;
    }
    console.log(line.slice(RESULT_PREFIX.length));
  }
  if (failed) process.exit(1);
}

async function main() {
  const { child, textPath, limitChars, noWarm } = parseArgs(process.argv.slice(2));
  if (child) {
    const text = loadText(textPath, limitChars);
    await runChild(child, text, noWarm);
    return;
  }
  runParent();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack || err.message : err);
  process.exit(1);
});
