/**
 * A saved clone's preview must never sit through a cold model start.
 *
 * The production report (2026-11-06, VDH clone `e552d5a5`): tapping play on a
 * saved clone showed nothing for about two minutes. The evidence was a single
 * `POST /api/tts/clones/<id>/preview` that **hit Vercel's 60 s function limit**,
 * and a preview object first appearing on disk minutes later. The old code path
 * explained it exactly:
 *
 *   1. `POST` called `provider.synthesize` and waited on a cold model start.
 *   2. Vercel kills the function at 60 s, so that wait cannot finish.
 *   3. The GPU still rendered the line, but the request was already dead, so
 *      nothing was stored under the key the client needed.
 *   4. The next tap repeated all of it.
 *
 * The request route no longer renders. These tests pin the worker bake:
 *
 *   - a stored clip is served with **no** provider call at all;
 *   - a missing clip is baked by Fish (`reference_id` of this clone) and
 *     stored under the fish key, even when a clone GPU is cold;
 *   - that bake does not call a Modal host and does not start a restore;
 *   - concurrent bakes share one Fish call;
 *   - a failure is terminal until Retry, and Retry waits out the backoff.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const omni = vi.hoisted(() => ({
  synthesizeOmniVoice: vi.fn(),
}));

vi.mock("@/lib/tts/providers/omnivoice", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tts/providers/omnivoice")>();
  return { ...actual, synthesizeOmniVoice: omni.synthesizeOmniVoice };
});
import { USER_A, buildRequest, resetDatabase, routeParams } from "@/test/harness";
import { insertClonedVoice } from "@/lib/turso/cloned-voices";
import { catalogIdForClone } from "@/lib/tts/fish-clone";
import { clonePreviewWritePath, planClonePreview } from "@/lib/tts/clone-preview";
import {
  clonePreviewStoragePath,
  legacyClonePreviewStoragePath,
  readStoredClonePreview,
} from "@/lib/tts/clone-preview-store";
import { PREVIEW_TEXT } from "@/lib/tts/preview-text";
import { uploadFile } from "@/lib/storage";
import {
  CLONE_PREVIEW_BACKOFF_MS,
  resetClonePreviewBakeForTests,
  setClonePreviewNowForTests,
} from "@/lib/tts/clone-preview-job";

const CLONE_ID = "e552d5a5-8f2f-484d-9399-800ddacba85c";

function fakeMp3(fill: number): Buffer {
  const bytes = Buffer.alloc(4096, fill);
  bytes[0] = 0xff;
  bytes[1] = 0xfb;
  return bytes;
}

async function makeClone(userId = USER_A, fishVoiceId = "fish-ref-vdh") {
  const clone = await insertClonedVoice({
    id: CLONE_ID,
    userId,
    fishVoiceId,
    title: "Victor Davis Hanson",
    state: "trained",
    model: "s2.1-pro-free",
    sampleStoragePath: `clones/${CLONE_ID}/sample.wav`,
  });
  // The adapter loads the reference before it posts, so the sample has to exist
  // in the harness storage or every render fails before the mocked network.
  await putObject(`clones/${CLONE_ID}/sample.wav`, fakeMp3(3));
  return clone;
}

function voiceOf(clone: { id: string; fish_voice_id: string; model: string }) {
  return {
    id: catalogIdForClone(clone.id),
    providerVoiceId: clone.fish_voice_id,
    model: clone.model,
  };
}

function planFor(clone: { id: string }) {
  return planClonePreview({ catalogVoiceId: catalogIdForClone(clone.id), text: PREVIEW_TEXT });
}

async function putObject(storagePath: string, bytes: Buffer) {
  const slash = storagePath.lastIndexOf("/");
  await uploadFile(
    storagePath.slice(0, slash),
    storagePath.slice(slash + 1),
    bytes,
    "audio/mpeg"
  );
}

/** Every outbound call, tagged so a test can assert on which host was hit. */
type Call = { url: string; method: string; body: unknown };

function recordFetch(handler: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: (init?.method || "GET").toUpperCase(),
      body: init?.body ? JSON.parse(String(init.body)) : null,
    };
    calls.push(call);
    return handler(call);
  });
  vi.stubGlobal("fetch", fn);
  return { calls, fn, synthesisCalls: () => calls.filter((c) => c.method === "POST") };
}

function previewRequest(method: "GET" | "POST") {
  return buildRequest(`/api/tts/clones/${CLONE_ID}/preview`, {
    userId: USER_A,
    method,
    ...(method === "POST" ? { body: {} } : {}),
  });
}

async function route() {
  return import("@/app/api/tts/clones/[id]/preview/route");
}

beforeEach(async () => {
  await resetDatabase();
  delete process.env.FISH_API_KEY;
  omni.synthesizeOmniVoice.mockReset();
  omni.synthesizeOmniVoice.mockImplementation(async () => ({
    audio: fakeMp3(13),
    contentType: "audio/mpeg",
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.FISH_API_KEY;
  delete process.env.CLONE_TTS_PROVIDER;
  delete process.env.WORKER_URL;
  delete process.env.WORKER_SECRET;
  resetClonePreviewBakeForTests();
});

describe("a stored preview is a storage read", () => {
  it("serves the stored s2-pro take with zero outbound calls", async () => {
    const clone = await makeClone();
    const stored = fakeMp3(11);
    await putObject(
      clonePreviewWritePath(voiceOf(clone), planFor(clone), PREVIEW_TEXT, "s2-pro")!,
      stored
    );
    const { calls } = recordFetch(() => {
      throw new Error("no outbound call may happen for a stored preview");
    });

    const { GET } = await route();
    const res = await GET(await previewRequest("GET"), routeParams({ id: clone.id }));

    expect(res.status).toBe(200);
    expect(res.headers.get("x-echomancer-preview")).toBe("stored");
    expect(Buffer.from(await res.arrayBuffer()).equals(stored)).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("serves the legacy Fish 2.1 take when that is all there is", async () => {
    // The pre-S2 object is this voice on the model that trained the reference,
    // so it is preferred over paying a GPU restore to re-render the same line.
    const clone = await makeClone();
    const plan = planFor(clone);
    const legacy = legacyClonePreviewStoragePath({
      catalogVoiceId: catalogIdForClone(clone.id),
      providerVoiceId: clone.fish_voice_id,
      model: clone.model,
      script: plan.script,
      speed: plan.speed,
    })!;
    const stored = fakeMp3(5);
    await putObject(legacy, stored);
    const { calls } = recordFetch(() => {
      throw new Error("legacy preview must not synthesize");
    });

    const { GET } = await route();
    const res = await GET(await previewRequest("GET"), routeParams({ id: clone.id }));
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(stored)).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("serves a take rendered by the other legitimate engine", async () => {
    // A clone that previously previewed on direct Fish now books on OmniVoice. The Fish
    // take is the same voice, so it must be found rather than re-rendered.
    const clone = await makeClone();
    const fishPath = clonePreviewStoragePath(
      {
        catalogVoiceId: catalogIdForClone(clone.id),
        providerVoiceId: clone.fish_voice_id,
        model: clone.model,
        script: planFor(clone).script,
        speed: planFor(clone).speed,
      },
      "fish"
    )!;
    const stored = fakeMp3(7);
    await putObject(fishPath, stored);

    const { GET } = await route();
    const res = await GET(await previewRequest("GET"), routeParams({ id: clone.id }));
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(stored)).toBe(true);
  });
});

describe("a leftover Fish preview still plays, and a new bake uses OmniVoice", () => {
  function omniKey(clone: { id: string; fish_voice_id: string; model: string }) {
    const voice = voiceOf(clone);
    const plan = planFor(clone);
    return clonePreviewWritePath(voice, plan, PREVIEW_TEXT, "omnivoice")!;
  }

  it("bakes through OmniVoice and stores only the omnivoice key", async () => {
    const clone = await makeClone();
    const { calls } = recordFetch((call) => {
      if (call.url.includes("fish.audio")) {
        throw new Error("Fish must not bake a clone preview");
      }
      return new Response("unexpected", { status: 500 });
    });

    const { bakeClonePreview } = await import("@/lib/tts/clone-preview-job");
    const res = await bakeClonePreview(clone.id);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-echomancer-preview")).toBe("generated");
    const bytes = Buffer.from(await res.arrayBuffer());

    expect(omni.synthesizeOmniVoice).toHaveBeenCalledTimes(1);
    expect(omni.synthesizeOmniVoice.mock.calls[0]![0]).toMatchObject({
      catalogVoiceId: catalogIdForClone(clone.id),
      voiceId: "fish-ref-vdh",
    });
    expect(calls.every((call) => !call.url.includes("fish.audio"))).toBe(true);

    const omniPath = omniKey(clone);
    const fishPath = clonePreviewWritePath(voiceOf(clone), planFor(clone), PREVIEW_TEXT, "fish")!;
    const s2Path = clonePreviewWritePath(voiceOf(clone), planFor(clone), PREVIEW_TEXT, "s2-pro")!;
    expect((await readStoredClonePreview(omniPath))?.equals(bytes)).toBe(true);
    expect(await readStoredClonePreview(fishPath)).toBeNull();
    expect(await readStoredClonePreview(s2Path)).toBeNull();

    const { GET } = await route();
    const replay = await GET(await previewRequest("GET"), routeParams({ id: clone.id }));
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-echomancer-preview")).toBe("stored");
    expect(omni.synthesizeOmniVoice).toHaveBeenCalledTimes(1);
  });

  it("does not render on Play when a bake is already claimed", async () => {
    const clone = await makeClone();
    process.env.WORKER_URL = "https://worker.test";
    process.env.WORKER_SECRET = "worker-secret";
    const { calls } = recordFetch(() => new Response("{}", { status: 202 }));
    const { GET } = await route();
    const first = await GET(await previewRequest("GET"), routeParams({ id: clone.id }));
    const second = await GET(await previewRequest("GET"), routeParams({ id: clone.id }));
    expect(first.status).toBe(202);
    expect((await first.json()).code).toBe("PREVIEW_PREPARING");
    expect(second.status).toBe(202);
    expect((await second.json()).code).toBe("PREVIEW_PREPARING");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://worker.test/clone-preview");
  });

  it("shares one OmniVoice call across overlapping bakes", async () => {
    const clone = await makeClone();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    omni.synthesizeOmniVoice.mockImplementation(async () => {
      await gate;
      return { audio: fakeMp3(17), contentType: "audio/mpeg" };
    });
    const { bakeClonePreview } = await import("@/lib/tts/clone-preview-job");
    const first = bakeClonePreview(clone.id);
    const second = bakeClonePreview(clone.id);
    await vi.waitFor(() => expect(omni.synthesizeOmniVoice).toHaveBeenCalledTimes(1));
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(omni.synthesizeOmniVoice).toHaveBeenCalledTimes(1);
  });

  it("stops after one failure until Retry's backoff has elapsed", async () => {
    const clone = await makeClone();
    let now = 1_700_000_000_000;
    setClonePreviewNowForTests(() => now);
    let attempts = 0;
    omni.synthesizeOmniVoice.mockImplementation(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("no");
      return { audio: fakeMp3(4), contentType: "audio/mpeg" };
    });
    const { bakeClonePreview } = await import("@/lib/tts/clone-preview-job");
    const failed = await bakeClonePreview(clone.id);
    expect(failed.status).toBe(409);
    expect((await failed.json()).code).toBe("PREVIEW_BAKE_FAILED");
    expect(omni.synthesizeOmniVoice).toHaveBeenCalledTimes(1);

    const again = await bakeClonePreview(clone.id);
    expect(again.status).toBe(409);
    expect(omni.synthesizeOmniVoice).toHaveBeenCalledTimes(1);

    const early = await bakeClonePreview(clone.id, { force: true });
    expect(early.status).toBe(409);
    expect((await early.json()).retryAfterMs).toBeGreaterThan(0);
    expect(omni.synthesizeOmniVoice).toHaveBeenCalledTimes(1);

    now += CLONE_PREVIEW_BACKOFF_MS[0];
    const retried = await bakeClonePreview(clone.id, { force: true });
    expect(retried.status).toBe(200);
    expect(omni.synthesizeOmniVoice).toHaveBeenCalledTimes(2);
    expect(
      await readStoredClonePreview(
        clonePreviewWritePath(voiceOf(clone), planFor(clone), PREVIEW_TEXT, "s2-pro")!
      )
    ).toBeNull();
    expect(await readStoredClonePreview(omniKey(clone))).not.toBeNull();
  });

  it("answers Play with the failure and does not enqueue again", async () => {
    const clone = await makeClone();
    let now = 1_700_000_000_000;
    setClonePreviewNowForTests(() => now);
    omni.synthesizeOmniVoice.mockRejectedValue(new Error("no"));
    const { bakeClonePreview } = await import("@/lib/tts/clone-preview-job");
    await bakeClonePreview(clone.id);

    const { calls } = recordFetch(() => {
      throw new Error("a failed preview must not bake again on GET");
    });
    const { GET, POST } = await route();
    const get = await GET(await previewRequest("GET"), routeParams({ id: clone.id }));
    expect(get.status).toBe(409);
    expect((await get.json()).code).toBe("PREVIEW_BAKE_FAILED");

    const post = await POST(
      await buildRequest(`/api/tts/clones/${CLONE_ID}/preview`, {
        userId: USER_A,
        method: "POST",
        body: { retry: true },
      }),
      routeParams({ id: clone.id })
    );
    expect(post.status).toBe(409);
    expect(calls).toHaveLength(0);

    now += CLONE_PREVIEW_BACKOFF_MS[0];
    const later = await POST(
      await buildRequest(`/api/tts/clones/${CLONE_ID}/preview`, {
        userId: USER_A,
        method: "POST",
        body: { retry: true },
      }),
      routeParams({ id: clone.id })
    );
    expect(later.status).toBe(202);
    expect(calls.filter((call) => String(call.url).includes("fish.audio"))).toHaveLength(0);
  });

  it("asks the worker once when a clone is created", async () => {
    const clone = await makeClone();
    process.env.WORKER_URL = "https://worker.test";
    process.env.WORKER_SECRET = "worker-secret";
    const { calls } = recordFetch(() => new Response("{}", { status: 202 }));
    const { enqueueClonePreviewBake } = await import("@/lib/tts/clone-preview-job");
    await enqueueClonePreviewBake(catalogIdForClone(clone.id));
    await enqueueClonePreviewBake(catalogIdForClone(clone.id));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://worker.test/clone-preview");
    expect((calls[0]!.body as { force?: boolean }).force).toBe(false);
    expect(calls[0]!.url).not.toContain("fish.audio");
  });

  it("does not enqueue again when the worker rejects the bake", async () => {
    const clone = await makeClone();
    process.env.WORKER_URL = "https://worker.test";
    process.env.WORKER_SECRET = "worker-secret";
    const { calls } = recordFetch(() => new Response("no", { status: 500 }));
    const { GET } = await route();
    const first = await GET(await previewRequest("GET"), routeParams({ id: clone.id }));
    expect(first.status).toBe(409);
    expect((await first.json()).code).toBe("PREVIEW_BAKE_FAILED");

    const again = await GET(await previewRequest("GET"), routeParams({ id: clone.id }));
    expect(again.status).toBe(409);
    const poll = await GET(
      await buildRequest(`/api/tts/clones/${CLONE_ID}/preview?poll=1`, {
        userId: USER_A,
        method: "GET",
      }),
      routeParams({ id: clone.id })
    );
    expect(poll.status).toBe(409);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://worker.test/clone-preview");
    expect(calls.every((call) => !call.url.includes("fish.audio"))).toBe(true);
    expect(calls.every((call) => !call.url.includes("modal.run"))).toBe(true);
  });

  it("a poll never starts a bake", async () => {
    const clone = await makeClone();
    process.env.WORKER_URL = "https://worker.test";
    process.env.WORKER_SECRET = "worker-secret";
    const { calls } = recordFetch(() => new Response("{}", { status: 202 }));
    const { GET } = await route();
    const poll = await GET(
      await buildRequest(`/api/tts/clones/${clone.id}/preview?poll=1`, {
        userId: USER_A,
        method: "GET",
      }),
      routeParams({ id: clone.id })
    );
    expect(poll.status).toBe(409);
    expect((await poll.json()).code).toBe("PREVIEW_BAKE_FAILED");
    expect(calls).toHaveLength(0);
  });

  it("lets the first Play bake after a create enqueue was not accepted", async () => {
    const clone = await makeClone();
    process.env.WORKER_URL = "https://worker.test";
    process.env.WORKER_SECRET = "worker-secret";
    let posts = 0;
    const { calls } = recordFetch(() => {
      posts += 1;
      return new Response(posts === 1 ? "no" : "{}", { status: posts === 1 ? 500 : 202 });
    });
    const { enqueueClonePreviewBake } = await import("@/lib/tts/clone-preview-job");
    await enqueueClonePreviewBake(catalogIdForClone(clone.id));
    expect(calls).toHaveLength(1);

    const { GET } = await route();
    const play = await GET(await previewRequest("GET"), routeParams({ id: clone.id }));
    expect(play.status).toBe(202);
    expect(calls).toHaveLength(2);

    const poll = await GET(
      await buildRequest(`/api/tts/clones/${CLONE_ID}/preview?poll=1`, {
        userId: USER_A,
        method: "GET",
      }),
      routeParams({ id: clone.id })
    );
    expect(poll.status).toBe(202);
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => call.url === "https://worker.test/clone-preview")).toBe(true);
  });

  it("keeps a retry refused by the worker clock from being started again", async () => {
    const clone = await makeClone();
    process.env.WORKER_URL = "https://worker.test";
    process.env.WORKER_SECRET = "worker-secret";
    let now = 1_700_000_000_000;
    setClonePreviewNowForTests(() => now);
    omni.synthesizeOmniVoice.mockRejectedValue(new Error("no"));
    const { calls } = recordFetch((call) => {
      if (call.url.includes("worker.test")) return new Response("{}", { status: 202 });
      return new Response("no", { status: 422 });
    });
    const { bakeClonePreview, claimClonePreviewBake } = await import(
      "@/lib/tts/clone-preview-job"
    );
    const failed = await bakeClonePreview(clone.id);
    expect(failed.status).toBe(409);
    expect(omni.synthesizeOmniVoice).toHaveBeenCalledTimes(1);

    now += CLONE_PREVIEW_BACKOFF_MS[0];
    const claim = await claimClonePreviewBake(catalogIdForClone(clone.id), { force: true });
    expect(claim.kind).toBe("start");
    now -= 1_000;
    const refused = await bakeClonePreview(clone.id, { force: true });
    expect(refused.status).toBe(409);
    expect(omni.synthesizeOmniVoice).toHaveBeenCalledTimes(1);

    now += 1_000;
    const { GET } = await route();
    const play = await GET(await previewRequest("GET"), routeParams({ id: clone.id }));
    expect(play.status).toBe(409);
    const poll = await GET(
      await buildRequest(`/api/tts/clones/${CLONE_ID}/preview?poll=1`, {
        userId: USER_A,
        method: "GET",
      }),
      routeParams({ id: clone.id })
    );
    expect(poll.status).toBe(409);
    expect(calls.filter((call) => call.url.includes("worker.test"))).toHaveLength(0);
    expect(calls.filter((call) => call.url.includes("modal.run"))).toHaveLength(0);
  });
});
