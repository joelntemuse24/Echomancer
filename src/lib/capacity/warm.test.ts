import { afterEach, describe, expect, it, vi } from "vitest";
import { resetCpuWarmKeepalive } from "@/lib/capacity/cpu-warm-keepalive";
import { capacityWarmForVoiceSelect, prepareNewAudiobook } from "@/lib/capacity/client";
import { writeStockVoicePick } from "@/lib/stock-voice-pick";
import { execute, queryOne } from "@/lib/turso";
import { resetDatabase } from "@/test/harness";
import {
  claimWarmPool,
  KOKORO_WARM_HOLD_MS,
  poolsForWarm,
  postWarm,
  releaseWarmPool,
  warmHoldMs,
  warmSharedCapacity,
  warmTarget,
  warmCpuForBookJoin,
  WARM_HOLD_MS,
  KOKORO_WARM_CONTAINERS,
  kokoroWarmLimit,
} from "@/lib/capacity/warm";

const ENV_KEYS = [
  "MODAL_CPU_URL",
  "MODAL_CPU_TOKEN",
  "SOWELL_ENABLED",
  "SOWELL_URL",
  "SOWELL_TOKEN",
  "ARTHUR_ENABLED",
  "ARTHUR_URL",
  "ARTHUR_TOKEN",
  "DREW_ENABLED",
  "DREW_URL",
  "DREW_TOKEN",
  "WORKER_URL",
  "WORKER_SECRET",
  "WORKER",
  "OMNIVOICE_TTS_URL",
  "OMNIVOICE_TOKEN",
] as const;

describe("shared capacity warm", () => {  const prior = new Map<string, string | undefined>();

  afterEach(() => {
    resetCpuWarmKeepalive();
    vi.unstubAllGlobals();
    for (const key of ENV_KEYS) {
      const value = prior.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    prior.clear();
  });

  function setEnv(key: (typeof ENV_KEYS)[number], value: string | undefined) {
    if (!prior.has(key)) prior.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  it("warms general CPU for an Edge voice and adds Kokoro for Drew, Walter, or Arthur", () => {
    expect(poolsForWarm({ reason: "create", voiceId: "ava" })).toEqual(["cpu"]);
    expect(poolsForWarm({ reason: "create", voiceId: "libby" })).toEqual(["cpu"]);
    expect(poolsForWarm({ reason: "create", voiceId: "clone:abc" })).toEqual(["cpu"]);
    expect(poolsForWarm({ reason: "create", voiceId: null })).toEqual(["cpu"]);
    // A retired Edge id is not a Kokoro voice, whatever a new pick maps it to.
    expect(poolsForWarm({ reason: "create", voiceId: "standard" })).toEqual(["cpu"]);
    expect(poolsForWarm({ reason: "create", voiceId: "drew" })).toEqual([
      "cpu",
      "kokoro",
    ]);
    expect(poolsForWarm({ reason: "create", voiceId: "sowell" })).toEqual([
      "cpu",
      "kokoro",
    ]);
    expect(poolsForWarm({ reason: "create", voiceId: "arthur" })).toEqual([
      "cpu",
      "kokoro",
    ]);
    expect(poolsForWarm({ reason: "voice", voiceId: "drew" })).toEqual(["kokoro"]);
    expect(poolsForWarm({ reason: "voice", voiceId: "sowell" })).toEqual(["kokoro"]);
    expect(poolsForWarm({ reason: "voice", voiceId: "ava" })).toEqual([]);
    expect(poolsForWarm({ reason: "voice", voiceId: "clone:abc" })).toEqual([]);
  });

  it("does not post an S2 warm when a clone is only selected", async () => {
    const fetchImpl = vi.fn();
    const result = await warmSharedCapacity({
      reason: "voice",
      voiceId: "clone:abc",
      now: 1,
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(result).toEqual({ pools: [], posted: [] });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(capacityWarmForVoiceSelect("clone:abc")).toBeNull();
    expect(capacityWarmForVoiceSelect("ava")).toBeNull();
    expect(capacityWarmForVoiceSelect("drew")).toEqual({
      voiceId: "drew",
      reason: "voice",
    });
  });

  it("does not start a clone GPU when a new book remembers a clone", async () => {
    await resetDatabase();
    setEnv("WORKER_URL", undefined);
    setEnv("WORKER_SECRET", undefined);
    setEnv("MODAL_CPU_URL", "https://cpu.example.modal.run");
    setEnv("MODAL_CPU_TOKEN", "cpu-token");
    setEnv("OMNIVOICE_TTS_URL", "https://omnivoice.example.modal.run");
    setEnv("OMNIVOICE_TOKEN", "ov-token");
    expect(poolsForWarm({ reason: "create", voiceId: "clone:abc" })).toEqual(["cpu"]);
    expect(poolsForWarm({ reason: "voice", voiceId: "clone:abc" })).toEqual([]);
    const bodies: unknown[] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      bodies.push({ url, body: JSON.parse(String(init?.body)) });
      return new Response("{}", { status: 200 });
    });
    const result = await warmSharedCapacity({
      reason: "create",
      voiceId: "clone:abc",
      now: 20,
      env: process.env,
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(result.posted).toEqual(["cpu"]);
    expect(bodies).toEqual([
      { url: "https://cpu.example.modal.run", body: { warm: true } },
    ]);
    expect(JSON.stringify(bodies)).not.toContain("omnivoice");

    const browserFetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", browserFetch);
    const store = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value);
        },
        removeItem: (key: string) => {
          store.delete(key);
        },
      },
    });
    writeStockVoicePick({ catalogVoiceId: "clone:abc", delivery: "standard" });
    prepareNewAudiobook();
    expect(browserFetch).toHaveBeenCalledTimes(1);
    const cloneSent = JSON.parse(String(browserFetch.mock.calls[0]?.[1]?.body));
    expect(cloneSent).toEqual({ voiceId: "clone:abc", reason: "create" });
    expect(String(browserFetch.mock.calls[0]?.[0])).toBe("/api/capacity/warm");
    writeStockVoicePick({ catalogVoiceId: "drew", delivery: "standard" });
    prepareNewAudiobook();
    await Promise.resolve();
    await Promise.resolve();
    expect(browserFetch).toHaveBeenCalledTimes(3);
    const drewSent = JSON.parse(String(browserFetch.mock.calls[1]?.[1]?.body));
    expect(drewSent).toEqual({ voiceId: "drew", reason: "create" });
    expect(String(browserFetch.mock.calls[2]?.[0])).toBe("/api/capacity/kokoro-warm");
  });

  it("points the Kokoro pool at Drew's endpoint first, then Walter's", () => {
    setEnv("DREW_ENABLED", "1");
    setEnv("DREW_URL", "https://drew.example.modal.run");
    setEnv("DREW_TOKEN", "drew-token");
    setEnv("SOWELL_ENABLED", "1");
    setEnv("SOWELL_URL", "https://sowell.example.modal.run");
    setEnv("SOWELL_TOKEN", "sowell-token");
    setEnv("MODAL_CPU_URL", "https://cpu.example.modal.run");
    setEnv("MODAL_CPU_TOKEN", "cpu-token");
    expect(warmTarget("cpu")?.url).toBe("https://cpu.example.modal.run");
    // Drew is the default narrator, so an unconfigured create flow must wake
    // the app that speaks it.
    expect(warmTarget("kokoro")?.url).toBe("https://drew.example.modal.run");
    expect(warmTarget("kokoro")?.token).toBe("drew-token");
    expect(warmTarget("kokoro")?.url).not.toContain("s2");
    setEnv("DREW_ENABLED", undefined);
    setEnv("DREW_URL", undefined);
    expect(warmTarget("kokoro")?.url).toBe("https://sowell.example.modal.run");
  });

  it("does not point Kokoro at the GPU clone app", () => {
    setEnv("SOWELL_ENABLED", "1");
    setEnv("SOWELL_URL", "https://sowell.example.modal.run");
    setEnv("SOWELL_TOKEN", "sowell-token");
    setEnv("MODAL_CPU_URL", "https://cpu.example.modal.run");
    setEnv("MODAL_CPU_TOKEN", "cpu-token");
    expect(warmTarget("cpu")?.url).toBe("https://cpu.example.modal.run");
    expect(warmTarget("kokoro")?.url).toBe("https://sowell.example.modal.run");
    expect(warmTarget("kokoro")?.url).not.toContain("s2");
  });

  it("claims a pool once and does not slide the hold", async () => {
    await resetDatabase();
    const first = await claimWarmPool("cpu", 1_000);
    const second = await claimWarmPool("cpu", 1_000 + WARM_HOLD_MS - 1);
    expect(first.claimed).toBe(true);
    expect(second.claimed).toBe(false);
    const third = await claimWarmPool("cpu", 1_000 + WARM_HOLD_MS);
    expect(third.claimed).toBe(true);
    const row = await queryOne<{ started_at: number }>(
      `SELECT started_at FROM capacity_warms WHERE pool = 'cpu'`
    );
    expect(Number(row?.started_at)).toBe(1_000 + WARM_HOLD_MS);
  });

  it("holds a Kokoro warm for the app's 5s idle window plus the boot, not five minutes", async () => {
    await resetDatabase();
    // The echomancer-sowell app scales down after 5s, so a warmed container
    // lives about a 20s boot plus that idle. A five-minute hold would
    // suppress the next legitimate warm long after the container was gone.
    expect(warmHoldMs("kokoro")).toBe(KOKORO_WARM_HOLD_MS);
    expect(KOKORO_WARM_HOLD_MS).toBe(25_000);
    expect(warmHoldMs("cpu")).toBe(WARM_HOLD_MS);
    const first = await claimWarmPool("kokoro", 1_000);
    expect(first.claimed).toBe(true);
    expect((await claimWarmPool("kokoro", 1_000 + KOKORO_WARM_HOLD_MS - 1)).claimed).toBe(
      false
    );
    expect((await claimWarmPool("kokoro", 1_000 + KOKORO_WARM_HOLD_MS)).claimed).toBe(
      true
    );
    // The two pools keep separate rows, so a CPU hold is not a Kokoro hold.
    expect((await claimWarmPool("cpu", 1_000)).claimed).toBe(true);
  });

  it("lets one of two racing claims win", async () => {
    await resetDatabase();
    const [a, b] = await Promise.all([
      claimWarmPool("kokoro", 50),
      claimWarmPool("kokoro", 50),
    ]);
    expect([a.claimed, b.claimed].filter(Boolean)).toHaveLength(1);
  });

  it("posts {warm:true} once and treats 429 as enough", async () => {
    await resetDatabase();
    setEnv("WORKER_URL", undefined);
    setEnv("WORKER_SECRET", undefined);
    setEnv("MODAL_CPU_URL", "https://cpu.example.modal.run");
    setEnv("MODAL_CPU_TOKEN", "cpu-token");
    setEnv("SOWELL_ENABLED", undefined);
    const bodies: unknown[] = [];
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ ok: true, state: "busy" }), { status: 429 });
    });
    const first = await warmSharedCapacity({
      reason: "create",
      voiceId: "standard",
      now: 10,
      fetchImpl: fetchImpl as typeof fetch,
    });
    const second = await warmSharedCapacity({
      reason: "create",
      voiceId: "standard",
      now: 11,
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(first.posted).toEqual(["cpu"]);
    expect(second.posted).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(bodies).toEqual([{ warm: true }]);
    const tasks = await queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM cpu_tasks`);
    expect(Number(tasks?.n)).toBe(0);
  });

  it("releases the hold when the pool cannot be reached, then allows another warm", async () => {
    await resetDatabase();
    setEnv("WORKER_URL", undefined);
    setEnv("MODAL_CPU_URL", "https://cpu.example.modal.run");
    setEnv("MODAL_CPU_TOKEN", "cpu-token");
    const fetchImpl = vi.fn(async () => {
      throw Object.assign(new Error("down"), { cause: { code: "ECONNREFUSED" } });
    });
    const missed = await warmSharedCapacity({
      reason: "create",
      voiceId: "ava",
      now: 20,
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(missed.posted).toEqual([]);
    const again = await warmSharedCapacity({
      reason: "create",
      voiceId: "ava",
      now: 21,
      fetchImpl: (async () => new Response("{}", { status: 200 })) as typeof fetch,
    });
    expect(again.posted).toEqual(["cpu"]);
  });

  it("does not POST when the claim store throws", async () => {
    await resetDatabase();
    setEnv("MODAL_CPU_URL", "https://cpu.example.modal.run");
    setEnv("MODAL_CPU_TOKEN", "cpu-token");
    setEnv("WORKER_URL", undefined);
    await execute(`DROP TABLE capacity_warms`);
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
    const result = await warmSharedCapacity({
      reason: "create",
      voiceId: "libby",
      now: 30,
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(result.posted).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
    await execute(
      `CREATE TABLE capacity_warms (
        pool TEXT PRIMARY KEY,
        started_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )`
    );
    const later = await warmSharedCapacity({
      reason: "create",
      voiceId: "libby",
      now: 31,
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(later.posted).toEqual(["cpu"]);
  });

  it("sends Kokoro and CPU on one create, and only Kokoro for a voice tap", async () => {
    await resetDatabase();
    setEnv("WORKER_URL", undefined);
    setEnv("MODAL_CPU_URL", "https://cpu.example.modal.run");
    setEnv("MODAL_CPU_TOKEN", "cpu-token");
    setEnv("SOWELL_ENABLED", "1");
    setEnv("SOWELL_URL", "https://sowell.example.modal.run");
    setEnv("SOWELL_TOKEN", "sowell-token");
    setEnv("WORKER", undefined);
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      urls.push(url);
      return new Response("{}", { status: 200 });
    });
    await warmSharedCapacity({
      reason: "create",
      voiceId: "arthur",
      now: 40,
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(urls).toEqual([
      "https://cpu.example.modal.run",
      "https://sowell.example.modal.run",
    ]);
    urls.length = 0;
    await warmSharedCapacity({
      reason: "voice",
      voiceId: "sowell",
      now: 41,
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(urls).toEqual([]);
    await warmSharedCapacity({
      reason: "voice",
      voiceId: "sowell",
      now: 40 + WARM_HOLD_MS,
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(urls).toEqual(["https://sowell.example.modal.run"]);
  });

  it("asks the worker once instead of calling Modal from this process", async () => {
    await resetDatabase();
    setEnv("WORKER_URL", "https://worker.example");
    setEnv("WORKER_SECRET", "worker-secret");
    setEnv("MODAL_CPU_URL", "https://cpu.example.modal.run");
    setEnv("MODAL_CPU_TOKEN", "cpu-token");
    const calls: { url: string; auth: string; body: unknown }[] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({
        url,
        auth: String((init?.headers as Record<string, string>).authorization),
        body: JSON.parse(String(init?.body)),
      });
      return new Response(
        JSON.stringify({ ok: true, results: { cpu: "ready" } }),
        { status: 200 }
      );
    });
    const result = await warmSharedCapacity({
      reason: "create",
      voiceId: "standard",
      now: 70,
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(result.posted).toEqual(["cpu"]);
    expect(calls).toEqual([
      {
        url: "https://worker.example/capacity-warm",
        auth: "Bearer worker-secret",
        body: { pools: ["cpu"] },
      },
    ]);
    expect(calls[0]?.auth).not.toContain("cpu-token");
  });

  it("postWarm does not retry a 429", async () => {
    const fetchImpl = vi.fn(async () => new Response("busy", { status: 429 }));
    const result = await postWarm(
      "cpu",
      {
        MODAL_CPU_URL: "https://cpu.example.modal.run",
        MODAL_CPU_TOKEN: "cpu-token",
      } as NodeJS.ProcessEnv,
      fetchImpl as typeof fetch
    );
    expect(result).toBe("ready");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("warms one container, never the whole book's lane plan", () => {
    // A click warms the next section's container. min_containers stays 0, so
    // a page view cannot stand up a 16-container fleet.
    expect(KOKORO_WARM_CONTAINERS).toBe(1);
    // The per-book ceiling for a warm loop follows the same bounds as the
    // lane plan: fleet, `SOWELL_BOOK_LANES`, and the book's section count.
    expect(kokoroWarmLimit({ fleetContainers: 6, bookLanes: 6, sectionCount: 41 })).toBe(6);
    expect(kokoroWarmLimit({ fleetContainers: 16, bookLanes: 16, sectionCount: 41 })).toBe(16);
    expect(kokoroWarmLimit({ fleetContainers: 16, bookLanes: 6, sectionCount: 41 })).toBe(6);
    // A short book never warms more containers than it has sections.
    expect(kokoroWarmLimit({ fleetContainers: 16, bookLanes: 16, sectionCount: 2 })).toBe(2);
    // A book with no outline still warms one.
    expect(kokoroWarmLimit({ fleetContainers: 16, bookLanes: 16, sectionCount: 0 })).toBe(1);
  });

  it("warms the CPU join once and does not start a second keepalive", async () => {
    await resetDatabase();
    const env = {
      MODAL_CPU_URL: "https://cpu.example.modal.run",
      MODAL_CPU_TOKEN: "cpu-token",
      CPU_SCALEDOWN_SECONDS: "10",
    } as NodeJS.ProcessEnv;
    const fetchImpl = vi.fn(async () => new Response("ok", { status: 200 }));
    expect(await warmCpuForBookJoin(env, fetchImpl as typeof fetch, 1_000)).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(await warmCpuForBookJoin(env, fetchImpl as typeof fetch, 2_000)).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    resetCpuWarmKeepalive();
  });

  it("releases only the hold that failed", async () => {
    await resetDatabase();
    await claimWarmPool("cpu", 5);
    await releaseWarmPool("cpu", 4);
    const still = await queryOne<{ n: number }>(
      `SELECT COUNT(*) AS n FROM capacity_warms WHERE pool = 'cpu'`
    );
    expect(Number(still?.n)).toBe(1);
    await releaseWarmPool("cpu", 5);
    const gone = await queryOne<{ n: number }>(
      `SELECT COUNT(*) AS n FROM capacity_warms WHERE pool = 'cpu'`
    );
    expect(Number(gone?.n)).toBe(0);
  });
});
