import { afterEach, describe, expect, it, vi } from "vitest";
import { routeTakehomeWorkerRequest } from "@/worker/takehome-http";
import { TakehomeWorkerLoop } from "@/worker/takehome-loop";

const SECRET_KEYS = [
  "WORKER_SECRET",
  "TAKEHOME_WORKER_SECRET",
  "INTERNAL_JOB_SECRET",
] as const;

describe("takehome worker HTTP routes", () => {
  const snapshot = new Map<string, string | undefined>();

  afterEach(() => {
    for (const key of SECRET_KEYS) {
      if (!snapshot.has(key)) continue;
      const value = snapshot.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
      snapshot.delete(key);
    }
  });

  function setSecret(value: string) {
    for (const key of SECRET_KEYS) {
      if (!snapshot.has(key)) snapshot.set(key, process.env[key]);
    }
    process.env.WORKER_SECRET = value;
    delete process.env.TAKEHOME_WORKER_SECRET;
    delete process.env.INTERNAL_JOB_SECRET;
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }

  function loop(runUntilSettled?: () => Promise<{ status: string }>) {
    return new TakehomeWorkerLoop({
      concurrency: 1,
      budgetMs: 1000,
      runner: {
        runUntilSettled:
          runUntilSettled ?? vi.fn(async () => ({ status: "queued" })),
        listDrainable: vi.fn(async () => []),
        releaseExpired: vi.fn(async () => 0),
      },
      log: { info: () => {}, error: () => {} },
    });
  }

  it("GET /health is public", async () => {
    setSecret("s3cret");
    const worker = loop();
    const result = await routeTakehomeWorkerRequest({
      method: "GET",
      url: "/health",
      loop: worker,
      startedAt: Date.now(),
    });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      ok: true,
      service: "echomancer-takehome",
      inflight: 0,
      concurrency: 1,
    });
    expect(result.body).toMatchObject({ clipProvider: null });
  });

  it("authorizes transcript timing and returns pending or cached section-local cues", async () => {
    setSecret("s3cret");
    const timing = { durationSeconds: 2, cues: [{ start: 0, seconds: 0.2 }] };
    const transcriptTiming = vi.fn()
      .mockResolvedValueOnce({ status: "pending" })
      .mockResolvedValueOnce({ status: "ready", timing })
      .mockResolvedValueOnce({ status: "unavailable" });
    const input = {
      method: "POST", url: "/transcript-timing", loop: loop(), startedAt: Date.now(),
      bodyText: JSON.stringify({ jobId: "book-1", index: 0 }), transcriptTiming,
    };
    expect((await routeTakehomeWorkerRequest(input)).status).toBe(401);
    const authorized = { ...input, authorization: "Bearer s3cret" };
    expect((await routeTakehomeWorkerRequest({ ...authorized, bodyText: '{"jobId":"book-1","index":-1}' })).status).toBe(400);
    expect(transcriptTiming).not.toHaveBeenCalled();
    expect(await routeTakehomeWorkerRequest(authorized)).toMatchObject({
      status: 202, headers: { "retry-after": "2" }, body: { status: "pending" },
    });
    expect(await routeTakehomeWorkerRequest(authorized)).toMatchObject({ status: 200, body: timing });
    expect((await routeTakehomeWorkerRequest(authorized)).status).toBe(404);
    expect(transcriptTiming).toHaveBeenLastCalledWith("book-1", 0);
  });

  it("POST /clips/wake requires the worker secret", async () => {
    setSecret("s3cret");
    const denied = await routeTakehomeWorkerRequest({
      method: "POST",
      url: "/clips/wake",
      loop: loop(),
      startedAt: Date.now(),
    });
    expect(denied.status).toBe(401);
    let woke = 0;
    const ok = await routeTakehomeWorkerRequest({
      method: "POST",
      url: "/clips/wake",
      authorization: "Bearer s3cret",
      loop: loop(),
      startedAt: Date.now(),
      wakeClip: () => {
        woke += 1;
      },
    });
    expect(ok.status).toBe(202);
    expect(woke).toBe(1);
  });

  it("POST /extract requires the worker secret and does not use a TTS slot", async () => {
    setSecret("s3cret");
    const worker = loop();
    const denied = await routeTakehomeWorkerRequest({
      method: "POST",
      url: "/extract",
      bodyText: JSON.stringify({
        uploadId: "11111111-1111-4111-8111-111111111111",
      }),
      loop: worker,
      startedAt: Date.now(),
    });
    expect(denied.status).toBe(401);

    let started = 0;
    const unhealthy = await routeTakehomeWorkerRequest({
      method: "POST",
      url: "/extract",
      authorization: "Bearer s3cret",
      bodyText: JSON.stringify({
        uploadId: "11111111-1111-4111-8111-111111111111",
      }),
      loop: worker,
      startedAt: Date.now(),
      ready: async () => false,
      startExtract: () => {
        started += 1;
        return { started: true, queued: false };
      },
    });
    expect(unhealthy.status).toBe(503);
    expect(started).toBe(0);
    expect(worker.inflightCount).toBe(0);

    const ok = await routeTakehomeWorkerRequest({
      method: "POST",
      url: "/extract",
      authorization: "Bearer s3cret",
      bodyText: JSON.stringify({
        uploadId: "11111111-1111-4111-8111-111111111111",
      }),
      loop: worker,
      startedAt: Date.now(),
      ready: async () => true,
      startExtract: () => {
        started += 1;
        return { started: true, queued: false };
      },
    });
    expect(ok.status).toBe(202);
    expect(ok.body).toMatchObject({
      ok: true,
      accepted: true,
      started: true,
      uploadId: "11111111-1111-4111-8111-111111111111",
    });
    expect(started).toBe(1);
    expect(worker.inflightCount).toBe(0);
  });

  it("POST /jobs rejects a missing bearer", async () => {
    setSecret("s3cret");
    const result = await routeTakehomeWorkerRequest({
      method: "POST",
      url: "/jobs",
      bodyText: JSON.stringify({ jobId: "j1" }),
      loop: loop(),
      startedAt: Date.now(),
    });
    expect(result.status).toBe(401);
  });

  it("POST /jobs with resume drops the book's flights before the run", async () => {
    setSecret("s3cret");
    const resumed: string[] = [];
    const result = await routeTakehomeWorkerRequest({
      method: "POST",
      url: "/jobs",
      authorization: "Bearer s3cret",
      bodyText: JSON.stringify({ jobId: "j1", resume: true }),
      loop: loop(),
      startedAt: Date.now(),
      resumeJob: (jobId) => {
        resumed.push(jobId);
      },
    });
    expect(result.status).toBe(202);
    expect(resumed).toEqual(["j1"]);
  });

  it("POST /jobs accepts a job with the shared secret", async () => {
    setSecret("s3cret");
    const gate = deferred<{ status: string }>();
    const worker = loop(() => gate.promise);
    const result = await routeTakehomeWorkerRequest({
      method: "POST",
      url: "/jobs",
      authorization: "Bearer s3cret",
      bodyText: JSON.stringify({ jobId: "j1" }),
      loop: worker,
      startedAt: Date.now(),
    });
    expect(result.status).toBe(202);
    expect(result.body).toMatchObject({
      ok: true,
      accepted: true,
      jobId: "j1",
      started: true,
    });
    expect(worker.isInflight("j1")).toBe(true);
    worker.stop();
    gate.resolve({ status: "ready" });
    await worker.waitIdle(1_000);
  });

  it("POST /jobs drops the accept snapshot when enqueue refuses the book", async () => {
    setSecret("s3cret");
    const gate = deferred<{ status: string }>();
    const worker = loop(() => gate.promise);
    const commitAcceptedJob = vi.fn();
    const dropAcceptedJob = vi.fn();
    const first = await routeTakehomeWorkerRequest({
      method: "POST",
      url: "/jobs",
      authorization: "Bearer s3cret",
      bodyText: JSON.stringify({ jobId: "j1" }),
      loop: worker,
      startedAt: Date.now(),
      acceptJob: async () => "ok",
      commitAcceptedJob,
      dropAcceptedJob,
    });
    expect(first.body).toMatchObject({ started: true });
    expect(commitAcceptedJob).toHaveBeenCalledWith("j1");
    expect(dropAcceptedJob).not.toHaveBeenCalled();

    const second = await routeTakehomeWorkerRequest({
      method: "POST",
      url: "/jobs",
      authorization: "Bearer s3cret",
      bodyText: JSON.stringify({ jobId: "j1" }),
      loop: worker,
      startedAt: Date.now(),
      acceptJob: async () => "ok",
      commitAcceptedJob,
      dropAcceptedJob,
    });
    expect(second.status).toBe(202);
    expect(second.body).toMatchObject({ started: false });
    expect(dropAcceptedJob).toHaveBeenCalledWith("j1");
    worker.stop();
    gate.resolve({ status: "ready" });
    await worker.waitIdle(1_000);
  });

  it("POST /jobs is 404 when acceptJob rejects the id", async () => {
    setSecret("s3cret");
    const result = await routeTakehomeWorkerRequest({
      method: "POST",
      url: "/jobs",
      authorization: "Bearer s3cret",
      bodyText: JSON.stringify({ jobId: "stream-1" }),
      loop: loop(),
      startedAt: Date.now(),
      acceptJob: async () => "wrong-kind",
    });
    expect(result.status).toBe(404);
  });

  it("GET /ready is 503 when Turso is down", async () => {
    setSecret("s3cret");
    const result = await routeTakehomeWorkerRequest({
      method: "GET",
      url: "/ready",
      loop: loop(),
      startedAt: Date.now(),
      ready: async () => false,
    });
    expect(result.status).toBe(503);
    expect(result.body).toMatchObject({ ok: false });
  });

  it("POST /studio-remaster needs the worker secret", async () => {
    setSecret("s3cret");
    const remasterStudio = vi.fn(async () => 1);
    const result = await routeTakehomeWorkerRequest({
      method: "POST",
      url: "/studio-remaster",
      authorization: "Bearer wrong",
      bodyText: JSON.stringify({ jobId: "book-1", indexes: [0] }),
      loop: loop(),
      startedAt: Date.now(),
      remasterStudio,
    });
    expect(result.status).toBe(401);
    expect(remasterStudio).not.toHaveBeenCalled();
  });

  it("POST /studio-remaster runs the worker remaster", async () => {
    setSecret("s3cret");
    const remasterStudio = vi.fn(async () => 2);
    const result = await routeTakehomeWorkerRequest({
      method: "POST",
      url: "/studio-remaster",
      authorization: "Bearer s3cret",
      bodyText: JSON.stringify({ jobId: "book-1", indexes: [0, 1] }),
      loop: loop(),
      startedAt: Date.now(),
      remasterStudio,
    });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ ok: true, wrote: 2 });
    expect(remasterStudio).toHaveBeenCalledWith("book-1", [0, 1]);
  });

  it("POST /studio-export needs the worker secret", async () => {
    setSecret("s3cret");
    const exportStudio = vi.fn(async () => ({
      path: "audiobooks/book-1/studio-export/book.mp3",
      filename: "book.mp3",
      contentType: "audio/mpeg",
    }));
    const result = await routeTakehomeWorkerRequest({
      method: "POST",
      url: "/studio-export",
      authorization: "Bearer wrong",
      bodyText: JSON.stringify({ jobId: "book-1", format: "mp3", pack: "file", srt: false }),
      loop: loop(),
      startedAt: Date.now(),
      exportStudio,
    });
    expect(result.status).toBe(401);
    expect(exportStudio).not.toHaveBeenCalled();
  });

  it("POST /studio-export stores the worker export", async () => {
    setSecret("s3cret");
    const exportStudio = vi.fn(async () => ({
      path: "audiobooks/book-1/studio-export/book.wav",
      filename: "book.wav",
      contentType: "audio/wav",
    }));
    const result = await routeTakehomeWorkerRequest({
      method: "POST",
      url: "/studio-export",
      authorization: "Bearer s3cret",
      bodyText: JSON.stringify({
        jobId: "book-1",
        format: "wav",
        pack: "file",
        srt: false,
        chapters: null,
      }),
      loop: loop(),
      startedAt: Date.now(),
      exportStudio,
    });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      ok: true,
      path: "audiobooks/book-1/studio-export/book.wav",
      filename: "book.wav",
    });
    expect(exportStudio).toHaveBeenCalledWith({
      jobId: "book-1",
      format: "wav",
      pack: "file",
      srt: false,
      chapters: null,
    });
  });

  it("POST /reference-quality needs the worker secret", async () => {
    setSecret("s3cret");
    const checkReference = vi.fn(async () => ({ ok: 1 }));
    const result = await routeTakehomeWorkerRequest({
      method: "POST",
      url: "/reference-quality",
      authorization: "Bearer wrong",
      bodyText: JSON.stringify({ uploadId: "u1", samplePath: "clone-samples/u/a.wav" }),
      loop: loop(),
      startedAt: Date.now(),
      ready: async () => true,
      acceptJob: async () => "ok",
      checkReference,
    });
    expect(result.status).toBe(401);
    expect(checkReference).not.toHaveBeenCalled();
  });

  it("POST /reference-quality rejects a bad body", async () => {
    setSecret("s3cret");
    const checkReference = vi.fn(async () => null);
    for (const bodyText of ["", "{", JSON.stringify({ uploadId: "u1" }), JSON.stringify({ uploadId: "../x", samplePath: "a" })]) {
      const result = await routeTakehomeWorkerRequest({
        method: "POST",
        url: "/reference-quality",
        authorization: "Bearer s3cret",
        bodyText,
        loop: loop(),
        startedAt: Date.now(),
        ready: async () => true,
        acceptJob: async () => "ok",
        checkReference,
      });
      expect(result.status).toBe(400);
    }
    expect(checkReference).not.toHaveBeenCalled();
  });

  it("POST /reference-quality returns the check result", async () => {
    setSecret("s3cret");
    const checkReference = vi.fn(async () => ({ report: { verdict: "pass" }, remasteredPath: null, ms: 900 }));
    const result = await routeTakehomeWorkerRequest({
      method: "POST",
      url: "/reference-quality",
      authorization: "Bearer s3cret",
      bodyText: JSON.stringify({ uploadId: "u1", samplePath: "clone-samples/u/a.wav", remasterFailing: true }),
      loop: loop(),
      startedAt: Date.now(),
      ready: async () => true,
      acceptJob: async () => "ok",
      checkReference,
    });
    expect(result.status).toBe(200);
    expect(checkReference).toHaveBeenCalledWith({
      uploadId: "u1",
      samplePath: "clone-samples/u/a.wav",
      remasterFailing: true,
    });
    expect(result.body).toMatchObject({ ok: true, result: { report: { verdict: "pass" } } });
  });

  it("accepts reference prep only on the authenticated worker route", async () => {
    setSecret("reference-secret");
    const userId = `anon_${"a".repeat(32)}`;
    const catalogVoiceId = "clone:selected-voice";
    const prepareCloneReference = vi.fn();
    const input = {
      url: "/clone-reference-prep",
      method: "POST",
      loop: loop(),
      startedAt: Date.now(),
      bodyText: JSON.stringify({ userId, catalogVoiceId }),
      prepareCloneReference,
    };
    expect((await routeTakehomeWorkerRequest(input)).status).toBe(401);
    expect(prepareCloneReference).not.toHaveBeenCalled();
    expect((await routeTakehomeWorkerRequest({
      ...input,
      authorization: "Bearer reference-secret",
    })).status).toBe(202);
    expect(prepareCloneReference).toHaveBeenCalledExactlyOnceWith(userId, catalogVoiceId);
  });

  it("POST /clone-prewarm requires the secret and a durable user id", async () => {
    setSecret("s3cret");
    const userId = "user_" + "c".repeat(32);
    const denied = await routeTakehomeWorkerRequest({
      method: "POST",
      url: "/clone-prewarm",
      bodyText: JSON.stringify({ userId }),
      loop: loop(),
      startedAt: Date.now(),
    });
    expect(denied.status).toBe(401);

    const missing = await routeTakehomeWorkerRequest({
      method: "POST",
      url: "/clone-prewarm",
      authorization: "Bearer s3cret",
      bodyText: JSON.stringify({ userId: "anon_" + "a".repeat(32) }),
      loop: loop(),
      startedAt: Date.now(),
      prewarmClonePool: async () => true,
    });
    expect(missing.status).toBe(400);

    const prewarmClonePool = vi.fn(async () => true);
    const ok = await routeTakehomeWorkerRequest({
      method: "POST",
      url: "/clone-prewarm",
      authorization: "Bearer s3cret",
      bodyText: JSON.stringify({ userId }),
      loop: loop(),
      startedAt: Date.now(),
      prewarmClonePool,
    });
    expect(ok.status).toBe(202);
    expect(ok.body).toMatchObject({ ok: true, started: true });
    expect(prewarmClonePool).toHaveBeenCalledWith(userId);
  });

  it("POST /omnivoice-warm requires the secret and does not run without a user", async () => {
    setSecret("s3cret");
    const denied = await routeTakehomeWorkerRequest({
      method: "POST",
      url: "/omnivoice-warm",
      bodyText: JSON.stringify({ userId: "user_a" }),
      loop: loop(),
      startedAt: Date.now(),
    });
    expect(denied.status).toBe(401);
    const warmOmniVoice = vi.fn();
    const missing = await routeTakehomeWorkerRequest({
      method: "POST",
      url: "/omnivoice-warm",
      authorization: "Bearer s3cret",
      bodyText: "{}",
      loop: loop(),
      startedAt: Date.now(),
      warmOmniVoice,
    });
    expect(missing.status).toBe(400);
    expect(warmOmniVoice).not.toHaveBeenCalled();
    const ok = await routeTakehomeWorkerRequest({
      method: "POST",
      url: "/omnivoice-warm",
      authorization: "Bearer s3cret",
      bodyText: JSON.stringify({ userId: "user_a" }),
      loop: loop(),
      startedAt: Date.now(),
      warmOmniVoice,
    });
    expect(ok.status).toBe(202);
    expect(warmOmniVoice).toHaveBeenCalledWith("user_a", undefined, null);
    const tracked = vi.fn(() => false);
    const probe = await routeTakehomeWorkerRequest({
      method: "POST",
      url: "/omnivoice-warm-status",
      authorization: "Bearer s3cret",
      bodyText: JSON.stringify({ userId: "user_a" }),
      loop: loop(),
      startedAt: Date.now(),
      warmOmniVoice,
      omnivoicePrewarmTracked: tracked,
    });
    expect(probe.status).toBe(200);
    expect(probe.body).toMatchObject({ ok: true, live: false });
    expect(warmOmniVoice).toHaveBeenCalledTimes(1);
  });

  it("POST /kokoro-warm requires the secret and does not run without a user", async () => {
    setSecret("s3cret");
    const denied = await routeTakehomeWorkerRequest({
      method: "POST",
      url: "/kokoro-warm",
      bodyText: JSON.stringify({ userId: "user_a" }),
      loop: loop(),
      startedAt: Date.now(),
    });
    expect(denied.status).toBe(401);
    const warmKokoro = vi.fn();
    const missing = await routeTakehomeWorkerRequest({
      method: "POST",
      url: "/kokoro-warm",
      authorization: "Bearer s3cret",
      bodyText: "{}",
      loop: loop(),
      startedAt: Date.now(),
      warmKokoro,
    });
    expect(missing.status).toBe(400);
    expect(warmKokoro).not.toHaveBeenCalled();
    const ok = await routeTakehomeWorkerRequest({
      method: "POST",
      url: "/kokoro-warm",
      authorization: "Bearer s3cret",
      bodyText: JSON.stringify({ userId: "user_a" }),
      loop: loop(),
      startedAt: Date.now(),
      warmKokoro,
    });
    expect(ok.status).toBe(202);
    expect(warmKokoro).toHaveBeenCalledWith("user_a", undefined, null);
  });

  it("POST /kokoro-warm-stop drops only that tab", async () => {
    setSecret("s3cret");
    const stopKokoro = vi.fn();
    const stopped = await routeTakehomeWorkerRequest({
      method: "POST",
      url: "/kokoro-warm-stop",
      authorization: "Bearer s3cret",
      bodyText: JSON.stringify({ userId: "user_a", tabId: "tab-b" }),
      loop: loop(),
      startedAt: Date.now(),
      stopKokoro,
    });
    expect(stopped.status).toBe(202);
    expect(stopKokoro).toHaveBeenCalledWith("user_a", "tab-b");
  });

  it("POST /omnivoice-warm-stop logs the user and tab and drops only that tab", async () => {
    setSecret("s3cret");
    const stopOmniVoice = vi.fn();
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const stopped = await routeTakehomeWorkerRequest({
      method: "POST",
      url: "/omnivoice-warm-stop",
      authorization: "Bearer s3cret",
      bodyText: JSON.stringify({ userId: "user_a", tabId: "tab-b" }),
      loop: loop(),
      startedAt: Date.now(),
      stopOmniVoice,
    });
    expect(stopped.status).toBe(202);
    expect(stopOmniVoice).toHaveBeenCalledWith("user_a", "tab-b");
    expect(info).toHaveBeenCalledWith("[omnivoice-warm-stop] user=user_a tab=tab-b");
    info.mockRestore();
  });

  it("POST /capacity-warm is one no-task call and stays unauthorized without the secret", async () => {
    setSecret("s3cret");
    const denied = await routeTakehomeWorkerRequest({
      method: "POST",
      url: "/capacity-warm",
      bodyText: JSON.stringify({ pools: ["cpu"] }),
      loop: loop(),
      startedAt: Date.now(),
      warmCapacity: async () => ({ cpu: "ready" }),
    });
    expect(denied.status).toBe(401);

    const warmCapacity = vi.fn(async () => ({ cpu: "ready", kokoro: "ready" }));
    const ok = await routeTakehomeWorkerRequest({
      method: "POST",
      url: "/capacity-warm",
      authorization: "Bearer s3cret",
      bodyText: JSON.stringify({ pools: ["cpu", "kokoro", "gpu"] }),
      loop: loop(),
      startedAt: Date.now(),
      warmCapacity,
    });
    expect(ok.status).toBe(200);
    expect(warmCapacity).toHaveBeenCalledWith(["cpu", "kokoro"]);
    const withClone = await routeTakehomeWorkerRequest({
      method: "POST",
      url: "/capacity-warm",
      authorization: "Bearer s3cret",
      bodyText: JSON.stringify({ pools: ["cpu", "omnivoice", "gpu"] }),
      loop: loop(),
      startedAt: Date.now(),
      warmCapacity,
    });
    expect(withClone.status).toBe(200);
    expect(warmCapacity).toHaveBeenLastCalledWith(["cpu"]);
  });
});
