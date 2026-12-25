import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { downloadYoutubeSection } from "./clip-fetch";

const TOKEN = "secret-apify-token";
const VIDEO = "abcdefghijk";

afterEach(() => {
  vi.restoreAllMocks();
});

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

const LINK_RUNS = "/acts/utils~youtube-link/runs";
const SEGMENT_RUNS = "/acts/entertained_rattlesnake~youtube-audio-segment-downloader/runs";

describe("downloadYoutubeSection", () => {
  it("sends videos[], ignores the full-video duration, and probes the file", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "apify-clip-"));
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      expect(url).not.toContain(TOKEN);
      expect(init?.headers && JSON.stringify(init.headers)).toContain(TOKEN);
      if (url.includes(LINK_RUNS)) {
        expect(url).not.toContain("maxTotalChargeUsd");
        const body = JSON.parse(String(init?.body));
        expect(body).toEqual({
          videos: [
            {
              url: "https://www.youtube.com/watch?v=abcdefghijk",
              timeframe: "0:30-0:50",
              audioQuality: "best",
            },
          ],
        });
        return json({
          data: {
            id: "run-9",
            status: "SUCCEEDED",
            defaultDatasetId: "ds-1",
            usageTotalUsd: 0,
            chargedEventCounts: { AUDIO_DOWNLOADED: 1, AUDIO_LONG_EXTRA: 5 },
          },
        });
      }
      if (url.includes("/datasets/ds-1/items")) {
        return json([
          {
            downloadUrl: "https://api.apify.com/v2/key-value-stores/x/records/audio",
            filename: "talk.opus",
            duration: 213,
          },
        ]);
      }
      return new Response(Buffer.from("audio-bytes"), {
        status: 200,
        headers: { "content-length": "11" },
      });
    };
    const result = await downloadYoutubeSection({
      token: TOKEN,
      videoId: VIDEO,
      startSec: 30,
      endSec: 50,
      cwd: dir,
      fetchImpl: fetchImpl as typeof fetch,
      probeImpl: async () => 20.4,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.actor).toBe("link");
    expect(result.runId).toBe("run-9");
    expect(result.usd).toBeCloseTo(0.035);
    expect(result.bytes).toBe(11);
    expect(await readFile(result.file, "utf8")).toBe("audio-bytes");
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    await rm(dir, { recursive: true, force: true });
  });

  it.each([null, 8, 18.9, 21.1, 120])("rejects invalid requested duration %s after bounded actor fallback", async (duration) => {
    const dir = await mkdtemp(path.join(tmpdir(), "apify-duration-"));
    let starts = 0;
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/acts/")) {
        starts++;
        return json({ data: { id: `run-${starts}`, status: "SUCCEEDED", defaultDatasetId: "ds", defaultKeyValueStoreId: "kv", usageTotalUsd: 0.02 } });
      }
      if (url.includes("/actor-runs/")) return json({ data: { usageTotalUsd: 0.02 } });
      if (url.includes("/items")) return json([{ downloadUrl: "https://cdn.example/audio.wav", filename: "audio.wav" }]);
      if (url.includes("/keys")) return json({ data: { items: [{ key: "audio.wav" }] } });
      if (init?.method === "POST") return json({ data: {} });
      return new Response(Buffer.from("audio"));
    };
    try {
      const result = await downloadYoutubeSection({ token: TOKEN, videoId: VIDEO,
        startSec: 10, endSec: 30, cwd: dir, fetchImpl: fetchImpl as typeof fetch,
        probeImpl: async () => duration });
      expect(result).toMatchObject({ ok: false, code: "range_unsupported", actorsTried: 2 });
      expect(starts).toBe(2);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("records the link actor floor from the stored source length when the charge stays at zero", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "apify-floor-"));
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST") {
        return json({
          data: { id: "run-floor", status: "SUCCEEDED", defaultDatasetId: "ds-floor", usageTotalUsd: 0 },
        });
      }
      if (url.endsWith("/actor-runs/run-floor")) {
        return json({ data: { id: "run-floor", status: "SUCCEEDED", usageTotalUsd: 0 } });
      }
      if (url.includes("/items")) {
        return json([{ downloadUrl: "https://cdn.example/a.opus", filename: "a.opus", duration: 3000 }]);
      }
      return new Response(Buffer.from("ok"), { status: 200, headers: { "content-length": "2" } });
    };
    const result = await downloadYoutubeSection({
      token: TOKEN,
      videoId: "abcdefghijk",
      startSec: 0,
      endSec: 20,
      cwd: dir,
      videoSeconds: 1200,
      fetchImpl: fetchImpl as typeof fetch,
      probeImpl: async () => 20,
      sleep: async () => {},
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The dataset says 3000s, which is the whole video, not the source we stored.
    // 1200s is two 10-minute blocks: $0.015 + $0.008.
    expect(result.usd).toBeCloseTo(0.023);
    await rm(dir, { recursive: true, force: true });
  });

  it("re-reads the run when the charge is still zero", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "apify-bill-"));
    let billed = 0;
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST") {
        return json({
          data: { id: "run-b", status: "SUCCEEDED", defaultDatasetId: "ds-b", usageTotalUsd: 0 },
        });
      }
      if (url.endsWith("/actor-runs/run-b")) {
        billed += 1;
        return json({
          data: { id: "run-b", status: "SUCCEEDED", usageTotalUsd: 0.015 },
        });
      }
      if (url.includes("/items")) {
        return json([{ downloadUrl: "https://cdn.example/a.opus", filename: "a.opus", duration: 213 }]);
      }
      return new Response(Buffer.from("ok"), { status: 200, headers: { "content-length": "2" } });
    };
    const result = await downloadYoutubeSection({
      token: TOKEN,
      videoId: VIDEO,
      startSec: 0,
      endSec: 20,
      cwd: dir,
      fetchImpl: fetchImpl as typeof fetch,
      probeImpl: async () => 19,
    });
    expect(billed).toBe(1);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.usd).toBeCloseTo(0.015);
    await rm(dir, { recursive: true, force: true });
  }, 10_000);

  it("falls back to the segment actor when the link actor returns the whole video", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "apify-long-"));
    const actors: string[] = [];
    const fetchImpl = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes(LINK_RUNS)) {
        actors.push("link");
        return json({
          data: { id: "run-long", status: "SUCCEEDED", defaultDatasetId: "ds-long", usageTotalUsd: 0.015 },
        });
      }
      if (url.includes(SEGMENT_RUNS)) {
        actors.push("segment");
        return json({
          data: {
            id: "run-seg",
            status: "SUCCEEDED",
            defaultKeyValueStoreId: "kv-1",
            usageTotalUsd: 0.0901,
          },
        });
      }
      if (url.includes("/items")) {
        return json([{ downloadUrl: "https://cdn.example/full.m4a", filename: "full.m4a", duration: 20 }]);
      }
      if (url.includes("/key-value-stores/kv-1/keys")) {
        return json({ data: { items: [{ key: "youtube-audio_abcdefghijk.wav" }] } });
      }
      if (url.includes("/key-value-stores/kv-1/records/")) {
        return new Response(Buffer.from("wav-bytes"), { status: 200 });
      }
      return new Response(Buffer.from("full-video"), { status: 200, headers: { "content-length": "10" } });
    };
    const probes: Record<string, number> = { "audio.m4a": 213, "audio.wav": 20 };
    const result = await downloadYoutubeSection({
      token: TOKEN,
      videoId: VIDEO,
      startSec: 30,
      endSec: 50,
      cwd: dir,
      fetchImpl: fetchImpl as typeof fetch,
      probeImpl: async (file) => probes[path.basename(file)] ?? null,
    });
    expect(actors).toEqual(["link", "segment"]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.actor).toBe("segment");
    expect(result.runId).toBe("run-seg");
    expect(result.usd).toBeCloseTo(0.015 + 0.0901);
    await rm(dir, { recursive: true, force: true });
  });

  it("aborts a run that is still going when the wall clock hits", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "apify-wall-"));
    let clock = 1_000_000;
    const hits: string[] = [];
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      hits.push(`${init?.method || "GET"} ${url}`);
      if (init?.method === "POST" && url.includes("/runs")) {
        clock += 120_000;
        return json({ data: { id: `run-wall-${hits.length}`, status: "RUNNING", usageTotalUsd: 0 } });
      }
      if (url.includes("/abort")) {
        return new Response("{}", { status: 200 });
      }
      return json({ data: { id: "run-wall", status: "RUNNING" } });
    };
    const result = await downloadYoutubeSection({
      token: TOKEN,
      videoId: VIDEO,
      startSec: 0,
      endSec: 20,
      cwd: dir,
      fetchImpl: fetchImpl as typeof fetch,
      now: () => clock,
      sleep: async () => {},
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("timeout");
    expect(hits.some((line) => line.includes("waitForFinish="))).toBe(true);
    expect(hits.filter((line) => line.startsWith("POST ") && line.includes("/abort"))).toHaveLength(2);
    expect(hits.join("\n")).not.toContain(TOKEN);
    await rm(dir, { recursive: true, force: true });
  });

  it("long-polls the run and starts the file before the charge settles", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "apify-overlap-"));
    const order: string[] = [];
    let bills = 0;
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST" && url.includes("/runs")) {
        order.push("start");
        expect(url).toContain("waitForFinish=");
        expect(url).toContain("timeout=90");
        expect(url).not.toContain("maxTotalChargeUsd");
        return json({
          data: { id: "run-w", status: "RUNNING", defaultDatasetId: "ds-w", usageTotalUsd: 0 },
        });
      }
      if (url.includes("waitForFinish")) {
        order.push("poll");
        return json({
          data: { id: "run-w", status: "SUCCEEDED", defaultDatasetId: "ds-w", usageTotalUsd: 0 },
        });
      }
      if (url.includes("/items")) {
        order.push("items");
        return json([{ downloadUrl: "https://cdn.example/a.opus", filename: "a.opus" }]);
      }
      if (url.endsWith("/actor-runs/run-w")) {
        bills += 1;
        order.push("bill");
        return json({
          data: { id: "run-w", status: "SUCCEEDED", usageTotalUsd: bills >= 2 ? 0.015 : 0 },
        });
      }
      order.push("audio");
      return new Response(Buffer.from("abc"), { status: 200, headers: { "content-length": "3" } });
    };
    const result = await downloadYoutubeSection({
      token: TOKEN,
      videoId: VIDEO,
      startSec: 0,
      endSec: 20,
      cwd: dir,
      fetchImpl: fetchImpl as typeof fetch,
      probeImpl: async () => 20,
      sleep: async (ms) => {
        order.push(`sleep:${ms}`);
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.usd).toBeCloseTo(0.015);
    expect(order.indexOf("audio")).toBeGreaterThan(-1);
    expect(order.indexOf("audio")).toBeLessThan(order.indexOf("sleep:1000"));
    expect(order.filter((step) => step === "sleep:2000")).toEqual([]);
    await rm(dir, { recursive: true, force: true });
  });

  it("maps a blocked video to restricted and a missing one to unavailable", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "apify-block-"));
    const run = async (message: string) => {
      const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === "POST" && url.includes("/runs")) {
          return json({
            data: {
              id: "run-x",
              status: "FAILED",
              statusMessage: message,
              defaultDatasetId: "ds-x",
              defaultKeyValueStoreId: "kv-x",
              usageTotalUsd: 0,
            },
          });
        }
        if (url.includes("/key-value-stores/kv-x/keys")) {
          return json({ data: { items: [] } });
        }
        if (url.endsWith("/log")) return new Response("nothing useful", { status: 200 });
        return json([{ error: message, duration: 213 }]);
      };
      return downloadYoutubeSection({
        token: TOKEN,
        videoId: VIDEO,
        startSec: 0,
        endSec: 20,
        cwd: dir,
        fetchImpl: fetchImpl as typeof fetch,
      });
    };
    const blocked = await run("no usable connections");
    const missing = await run("Video not found");
    expect(blocked.ok).toBe(false);
    expect(missing.ok).toBe(false);
    if (blocked.ok || missing.ok) return;
    expect(blocked.code).toBe("restricted");
    expect(blocked.usd).toBe(0);
    expect(missing.code).toBe("unavailable");
    await rm(dir, { recursive: true, force: true });
  });

  it("reads the run log when the dataset is empty and the status message is missing", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "apify-log-"));
    const run = async (log: string) => {
      const urls: string[] = [];
      const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        urls.push(url);
        expect(url).not.toContain(TOKEN);
        if (init?.method === "POST") {
          return json({
            data: {
              id: "run-log",
              status: "SUCCEEDED",
              statusMessage: null,
              defaultDatasetId: "ds-log",
              usageTotalUsd: 0,
            },
          });
        }
        if (url.endsWith("/log")) return new Response(log, { status: 200 });
        if (url.includes("/items")) return json([]);
        return json({ data: { id: "run-log", status: "SUCCEEDED", usageTotalUsd: 0 } });
      };
      const result = await downloadYoutubeSection({
        token: TOKEN,
        videoId: VIDEO,
        startSec: 0,
        endSec: 20,
        cwd: dir,
        fetchImpl: fetchImpl as typeof fetch,
      });
      expect(urls.some((url) => url.endsWith("/actor-runs/run-log/log"))).toBe(true);
      return result;
    };
    const aged = await run(`${"x".repeat(100)}\nACTOR_ERROR no usable connections after scan\n`);
    const gapped = await run('INFO hello\nRESULTS_JSON {"ok":false,"error":"sabr-gapped"}\n');
    expect(aged.ok).toBe(false);
    expect(gapped.ok).toBe(false);
    if (aged.ok || gapped.ok) return;
    expect(aged.code).toBe("restricted");
    expect(aged.usd).toBe(0);
    expect(gapped.code).toBe("transient");
    expect(gapped.usd).toBe(0);
    await rm(dir, { recursive: true, force: true });
  });

  it("keeps the specific code when the fallback only manages a generic failure", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "apify-big-"));
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST" && url.includes(LINK_RUNS)) {
        return json({
          data: { id: "run-big", status: "SUCCEEDED", defaultDatasetId: "ds-big", usageTotalUsd: 0.02 },
        });
      }
      if (init?.method === "POST" && url.includes(SEGMENT_RUNS)) {
        return json({
          data: { id: "run-big-2", status: "SUCCEEDED", usageTotalUsd: 0 },
        });
      }
      if (url.includes("/items")) {
        return json([{ downloadUrl: "https://cdn.example/audio.m4a", duration: 213 }]);
      }
      if (url.endsWith("/log")) return new Response("plain log tail", { status: 200 });
      return new Response("nope", { status: 200, headers: { "content-length": String(17 * 1024 * 1024) } });
    };
    const result = await downloadYoutubeSection({
      token: "t",
      videoId: VIDEO,
      startSec: 0,
      endSec: 20,
      cwd: dir,
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("too_big");
    expect(result.usd).toBeCloseTo(0.02);
    await rm(dir, { recursive: true, force: true });
  });
});

describe("downloadYoutubeSection segment actor", () => {
  it("runs first on a long source and reads the key-value store, not the dataset", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "apify-seg-"));
    const calls: string[] = [];
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method || "GET"} ${url}`);
      if (url.includes(SEGMENT_RUNS)) {
        expect(url).not.toContain("maxTotalChargeUsd");
        expect(url).toContain("timeout=90");
        expect(JSON.parse(String(init?.body))).toEqual({
          videos: ["https://www.youtube.com/watch?v=abcdefghijk"],
          format: "wav",
          startTime: "300",
          endTime: "320",
          transcribe: false,
        });
        return json({
          data: {
            id: "run-seg",
            status: "SUCCEEDED",
            defaultKeyValueStoreId: "kv-9",
            usageTotalUsd: 0,
            chargedEventCounts: { "video-started": 1, "audio-minute-processed": 1, "apify-actor-start": 1 },
          },
        });
      }
      if (url.includes("/key-value-stores/kv-9/keys")) {
        return json({ data: { items: [{ key: "youtube-audio_abcdefghijk.wav" }] } });
      }
      if (url.includes("/key-value-stores/kv-9/records/")) {
        return new Response(Buffer.from("wav-audio"), { status: 200 });
      }
      return json({ error: "unexpected" }, 500);
    };
    const result = await downloadYoutubeSection({
      token: TOKEN,
      videoId: VIDEO,
      startSec: 300,
      endSec: 320,
      cwd: dir,
      videoSeconds: 2738,
      fetchImpl: fetchImpl as typeof fetch,
      probeImpl: async () => 20,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.actor).toBe("segment");
    expect(result.usd).toBeCloseTo(0.0901);
    expect(await readFile(result.file, "utf8")).toBe("wav-audio");
    expect(result.file.endsWith("audio.wav")).toBe(true);
    expect(calls.some((line) => line.includes(LINK_RUNS))).toBe(false);
    expect(calls.some((line) => line.includes("/datasets/"))).toBe(false);
    await rm(dir, { recursive: true, force: true });
  });

  it("treats a SUCCEEDED run with a FAILED record as blocked and falls back", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "apify-bot-"));
    const actors: string[] = [];
    const fetchImpl = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes(SEGMENT_RUNS)) {
        actors.push("segment");
        return json({
          data: {
            id: "run-bot",
            status: "SUCCEEDED",
            defaultKeyValueStoreId: "kv-bot",
            usageTotalUsd: 0,
            chargedEventCounts: { "apify-actor-start": 1 },
          },
        });
      }
      if (url.includes("/key-value-stores/kv-bot/keys")) {
        return json({ data: { items: [{ key: "FAILED_abcdefghijk.json" }] } });
      }
      if (url.includes("/key-value-stores/kv-bot/records/")) {
        return json({ error: "Sign in to confirm you're not a bot" });
      }
      if (url.includes(LINK_RUNS)) {
        actors.push("link");
        return json({
          data: { id: "run-link", status: "SUCCEEDED", defaultDatasetId: "ds-1", usageTotalUsd: 0.031 },
        });
      }
      if (url.includes("/items")) {
        return json([{ downloadUrl: "https://cdn.example/a.opus", filename: "a.opus" }]);
      }
      return new Response(Buffer.from("opus-audio"), { status: 200 });
    };
    const result = await downloadYoutubeSection({
      token: TOKEN,
      videoId: VIDEO,
      startSec: 300,
      endSec: 320,
      cwd: dir,
      videoSeconds: 4520,
      fetchImpl: fetchImpl as typeof fetch,
      probeImpl: async () => 20,
    });
    expect(actors).toEqual(["segment", "link"]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.actor).toBe("link");
    expect(result.usd).toBeCloseTo(0.031 + 0.00005);
    await rm(dir, { recursive: true, force: true });
  });

  it("floors a settled-at-zero segment charge at $0.05 plus $0.04 per started minute", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "apify-floor-"));
    const fetchImpl = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes(SEGMENT_RUNS)) {
        return json({
          data: { id: "run-floor", status: "SUCCEEDED", defaultKeyValueStoreId: "kv-f", usageTotalUsd: 0 },
        });
      }
      if (url.includes("/key-value-stores/kv-f/keys")) {
        return json({ data: { items: [{ key: "a.wav" }] } });
      }
      if (url.includes("/key-value-stores/kv-f/records/")) {
        return new Response(Buffer.from("wav"), { status: 200 });
      }
      return json({ data: { id: "run-floor", status: "SUCCEEDED", usageTotalUsd: 0 } });
    };
    const result = await downloadYoutubeSection({
      token: TOKEN,
      videoId: VIDEO,
      startSec: 300,
      endSec: 320,
      cwd: dir,
      videoSeconds: 2738,
      fetchImpl: fetchImpl as typeof fetch,
      probeImpl: async () => 20,
      sleep: async () => {},
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.usd).toBeCloseTo(0.09);
    await rm(dir, { recursive: true, force: true });
  }, 10_000);

  it("resolves a link actor KV clip when the dataset points at the Console page", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "apify-kv-link-"));
    const calls: { url: string; auth: string }[] = [];
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, auth: headers.get("authorization") || "" });
      if (url.includes(LINK_RUNS)) {
        return json({
          data: {
            id: "run-kv",
            status: "SUCCEEDED",
            defaultDatasetId: "ds-kv",
            defaultKeyValueStoreId: "IEU9H30LINYhas45K",
            usageTotalUsd: 0.045,
          },
        });
      }
      if (url.includes("/datasets/ds-kv/items")) {
        return json([
          {
            storedVia: "kv",
            filename: "0TmGbz-qYeo.webm",
            downloadUrl: "https://console.apify.com/storage/key-value-stores/IEU9H30LINYhas45K",
          },
        ]);
      }
      if (url.includes("/key-value-stores/IEU9H30LINYhas45K/keys")) {
        return json({ data: { items: [{ key: "0TmGbz-qYeo.webm" }] } });
      }
      if (url.includes("/key-value-stores/IEU9H30LINYhas45K/records/0TmGbz-qYeo.webm")) {
        return new Response(Buffer.from("webm-audio"), {
          status: 200,
          headers: { "content-type": "audio/webm", "content-length": "10" },
        });
      }
      return json({ error: "unexpected" }, 500);
    };
    try {
      const result = await downloadYoutubeSection({
        token: TOKEN,
        videoId: VIDEO,
        startSec: 0,
        endSec: 10,
        cwd: dir,
        fetchImpl: fetchImpl as typeof fetch,
        probeImpl: async () => 10.008,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.actor).toBe("link");
      expect(result.bytes).toBe(10);
      expect(await readFile(result.file, "utf8")).toBe("webm-audio");
      expect(calls.some((call) => call.url.includes("console.apify.com"))).toBe(false);
      const record = calls.find((call) =>
        call.url.includes("/key-value-stores/IEU9H30LINYhas45K/records/0TmGbz-qYeo.webm")
      );
      expect(record?.auth).toBe(`Bearer ${TOKEN}`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("resolves a Console downloadUrl through the key-value store without sending the token there", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "apify-console-"));
    const calls: { url: string; auth: string }[] = [];
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, auth: new Headers(init?.headers).get("authorization") || "" });
      if (url.includes(LINK_RUNS)) {
        return json({
          data: {
            id: "run-console",
            status: "SUCCEEDED",
            defaultDatasetId: "ds-console",
            defaultKeyValueStoreId: "kv-console",
            usageTotalUsd: 0.015,
          },
        });
      }
      if (url.includes("/items")) {
        return json([
          {
            filename: "clip.webm",
            downloadUrl: "https://console.apify.com/storage/key-value-stores/kv-console",
          },
        ]);
      }
      if (url.includes("/key-value-stores/kv-console/keys")) {
        return json({ data: { items: [{ key: "other.txt" }, { key: "clip.webm" }] } });
      }
      if (url.includes("/records/clip.webm")) {
        return new Response(Buffer.from("webm"), {
          status: 200,
          headers: { "content-type": "video/webm" },
        });
      }
      return json({ error: "unexpected" }, 500);
    };
    try {
      const result = await downloadYoutubeSection({
        token: TOKEN,
        videoId: VIDEO,
        startSec: 0,
        endSec: 10,
        cwd: dir,
        fetchImpl: fetchImpl as typeof fetch,
        probeImpl: async () => 10,
      });
      expect(result.ok).toBe(true);
      expect(calls.some((call) => call.url.includes("console.apify.com"))).toBe(false);
      expect(calls.filter((call) => call.url.includes("console.apify.com") && call.auth).length).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("downloads a direct media URL without the Apify bearer token", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "apify-cdn-"));
    let mediaAuth = "missing";
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes(LINK_RUNS)) {
        return json({
          data: { id: "run-cdn", status: "SUCCEEDED", defaultDatasetId: "ds-cdn", usageTotalUsd: 0.015 },
        });
      }
      if (url.includes("/items")) {
        return json([{ downloadUrl: "https://cdn.example/talk.opus", filename: "talk.opus" }]);
      }
      if (url === "https://cdn.example/talk.opus") {
        mediaAuth = new Headers(init?.headers).get("authorization") || "";
        return new Response(Buffer.from("opus"), {
          status: 200,
          headers: { "content-type": "audio/ogg" },
        });
      }
      return json({ error: "unexpected" }, 500);
    };
    try {
      const result = await downloadYoutubeSection({
        token: TOKEN,
        videoId: VIDEO,
        startSec: 0,
        endSec: 10,
        cwd: dir,
        fetchImpl: fetchImpl as typeof fetch,
        probeImpl: async () => 10,
      });
      expect(result.ok).toBe(true);
      expect(mediaAuth).toBe("");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("falls back to the segment actor when the link actor returns HTML", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "apify-html-"));
    const html = `<!doctype html><html><body>${"console".repeat(1800)}</body></html>`;
    expect(Buffer.byteLength(html)).toBeGreaterThan(12_000);
    const actors: string[] = [];
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST" && url.includes(LINK_RUNS)) {
        actors.push("link");
        return json({
          data: { id: "run-html", status: "SUCCEEDED", defaultDatasetId: "ds-html", usageTotalUsd: 0.045 },
        });
      }
      if (init?.method === "POST" && url.includes(SEGMENT_RUNS)) {
        actors.push("segment");
        return json({
          data: { id: "run-html-seg", status: "SUCCEEDED", defaultKeyValueStoreId: "kv-html", usageTotalUsd: 0.09 },
        });
      }
      if (url.includes("/items")) {
        return json([{ downloadUrl: "https://cdn.example/not-audio", filename: "audio.webm" }]);
      }
      if (url.includes("/key-value-stores/kv-html/keys")) {
        return json({ data: { items: [] } });
      }
      if (url.endsWith("/log")) return new Response("nothing useful", { status: 200 });
      return new Response(html, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    };
    try {
      const result = await downloadYoutubeSection({
        token: TOKEN,
        videoId: VIDEO,
        startSec: 0,
        endSec: 10,
        cwd: dir,
        fetchImpl: fetchImpl as typeof fetch,
        probeImpl: async () => {
          throw new Error("HTML must not be probed");
        },
      });
      expect(actors).toEqual(["link", "segment"]);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe("transient");
      expect(result.actorsTried).toBe(2);
      expect(result.usd).toBeCloseTo(0.045 + 0.09);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps the segment clip when the link actor returned HTML", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "apify-html-ok-"));
    const actors: string[] = [];
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST" && url.includes(LINK_RUNS)) {
        actors.push("link");
        return json({
          data: { id: "run-html-link", status: "SUCCEEDED", defaultDatasetId: "ds-html-ok", usageTotalUsd: 0.045 },
        });
      }
      if (init?.method === "POST" && url.includes(SEGMENT_RUNS)) {
        actors.push("segment");
        return json({
          data: { id: "run-html-seg-ok", status: "SUCCEEDED", defaultKeyValueStoreId: "kv-html-ok", usageTotalUsd: 0.09 },
        });
      }
      if (url.includes("/items")) {
        return json([{ downloadUrl: "https://cdn.example/not-audio", filename: "audio.webm" }]);
      }
      if (url.includes("/key-value-stores/kv-html-ok/keys")) {
        return json({ data: { items: [{ key: "clip.wav" }] } });
      }
      if (url.includes("/records/clip.wav")) {
        return new Response(Buffer.from("wav-audio"), {
          status: 200,
          headers: { "content-type": "audio/wav" },
        });
      }
      return new Response("<!doctype html><html><body>console</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    };
    try {
      const result = await downloadYoutubeSection({
        token: TOKEN,
        videoId: VIDEO,
        startSec: 0,
        endSec: 10,
        cwd: dir,
        fetchImpl: fetchImpl as typeof fetch,
        probeImpl: async (file) => {
          if (file.endsWith(".webm")) throw new Error("HTML must not be probed");
          return 10;
        },
      });
      expect(actors).toEqual(["link", "segment"]);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.actor).toBe("segment");
      expect(await readFile(result.file, "utf8")).toBe("wav-audio");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ["application/json", { "content-type": "application/json" }],
    ["headerless", {}],
  ] as const)("rejects a %s JSON body as transient before ffprobe", async (_label, headers) => {
    const dir = await mkdtemp(path.join(tmpdir(), "apify-json-"));
    const actors: string[] = [];
    const body = '{"error":"not audio"}';
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST" && url.includes(LINK_RUNS)) {
        actors.push("link");
        return json({
          data: { id: "run-json", status: "SUCCEEDED", defaultDatasetId: "ds-json", usageTotalUsd: 0.015 },
        });
      }
      if (init?.method === "POST" && url.includes(SEGMENT_RUNS)) {
        actors.push("segment");
        return json({
          data: { id: "run-json-seg", status: "FAILED", statusMessage: "Video not found", usageTotalUsd: 0 },
        });
      }
      if (url.includes("/items")) {
        return json([{ downloadUrl: "https://cdn.example/error.json", filename: "audio.webm" }]);
      }
      if (url.endsWith("/log")) return new Response("nothing useful", { status: 200 });
      return new Response(body, { status: 200, headers });
    };
    try {
      const result = await downloadYoutubeSection({
        token: TOKEN,
        videoId: VIDEO,
        startSec: 0,
        endSec: 10,
        cwd: dir,
        fetchImpl: fetchImpl as typeof fetch,
        probeImpl: async () => {
          throw new Error("JSON must not be probed");
        },
      });
      expect(actors).toEqual(["link", "segment"]);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe("transient");
      expect(result.actorsTried).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reads key-value audio when the dataset omits downloadUrl", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "apify-no-url-"));
    const fetchImpl = async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes(LINK_RUNS)) {
        return json({
          data: {
            id: "run-no-url",
            status: "SUCCEEDED",
            defaultDatasetId: "ds-no-url",
            defaultKeyValueStoreId: "kv-no-url",
            usageTotalUsd: 0.015,
          },
        });
      }
      if (url.includes("/items")) return json([{ filename: "clip.webm", storedVia: " KV " }]);
      if (url.includes("/key-value-stores/kv-no-url/keys")) {
        return json({ data: { items: [{ key: "clip.webm" }] } });
      }
      if (url.includes("/records/clip.webm")) {
        return new Response(Buffer.from("webm"), {
          status: 200,
          headers: { "content-type": "audio/webm" },
        });
      }
      return json({ error: "unexpected" }, 500);
    };
    try {
      const result = await downloadYoutubeSection({
        token: TOKEN,
        videoId: VIDEO,
        startSec: 0,
        endSec: 10,
        cwd: dir,
        fetchImpl: fetchImpl as typeof fetch,
        probeImpl: async () => 10,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.actor).toBe("link");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("sends the Apify bearer only to a direct API record URL", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "apify-record-"));
    const record = "https://api.apify.com/v2/key-value-stores/kv-direct/records/clip.webm";
    let recordAuth = "";
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes(LINK_RUNS)) {
        return json({
          data: { id: "run-direct", status: "SUCCEEDED", defaultDatasetId: "ds-direct", usageTotalUsd: 0.015 },
        });
      }
      if (url.includes("/items")) return json([{ downloadUrl: record, filename: "clip.webm" }]);
      if (url === record) {
        recordAuth = new Headers(init?.headers).get("authorization") || "";
        return new Response(Buffer.from("webm"), {
          status: 200,
          headers: { "content-type": "audio/webm" },
        });
      }
      return json({ error: "unexpected" }, 500);
    };
    try {
      const result = await downloadYoutubeSection({
        token: TOKEN,
        videoId: VIDEO,
        startSec: 0,
        endSec: 10,
        cwd: dir,
        fetchImpl: fetchImpl as typeof fetch,
        probeImpl: async () => 10,
      });
      expect(result.ok).toBe(true);
      expect(recordAuth).toBe(`Bearer ${TOKEN}`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does not fall back on a budget stop", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "apify-budget-"));
    const posts: string[] = [];
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST" && url.includes("/runs")) {
        posts.push(url);
        return json({ error: "limit" }, 402);
      }
      return json({});
    };
    const result = await downloadYoutubeSection({
      token: TOKEN,
      videoId: VIDEO,
      startSec: 0,
      endSec: 20,
      cwd: dir,
      videoSeconds: 2738,
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("budget");
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain("entertained_rattlesnake");
    await rm(dir, { recursive: true, force: true });
  });

  it("reports fallback once before the backup actor starts", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "apify-fallback-phase-"));
    let starts = 0;
    const onFallback = vi.fn(async () => {});
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/acts/")) {
        starts++;
        return json({ data: { id: `run-${starts}`, status: "SUCCEEDED", defaultDatasetId: "ds", usageTotalUsd: 0.02 } });
      }
      if (url.includes("/actor-runs/")) return json({ data: { usageTotalUsd: 0.02 } });
      if (url.includes("/items")) return json([{ downloadUrl: "https://cdn.example/audio.wav", filename: "audio.wav" }]);
      if (init?.method === "POST") return json({ data: {} });
      return new Response(Buffer.from("audio"));
    };
    try {
      const result = await downloadYoutubeSection({
        token: TOKEN,
        videoId: VIDEO,
        startSec: 10,
        endSec: 30,
        cwd: dir,
        fetchImpl: fetchImpl as typeof fetch,
        probeImpl: async () => 8,
        onFallback,
      });
      expect(result).toMatchObject({ ok: false, code: "range_unsupported", actorsTried: 2 });
      expect(starts).toBe(2);
      expect(onFallback).toHaveBeenCalledTimes(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

function abortError(): Error {
  return Object.assign(new Error("aborted"), { name: "AbortError" });
}

function hangUntilAbort(init?: RequestInit): Promise<Response> {
  return new Promise((_, reject) => {
    const signal = init?.signal;
    if (!signal) {
      reject(new Error("missing abort signal"));
      return;
    }
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    signal.addEventListener("abort", () => reject(abortError()), { once: true });
  });
}

describe("downloadYoutubeSection racing", () => {
  it("starts both actors, keeps the first success, and aborts the loser", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "apify-race-win-"));
    const starts: string[] = [];
    const aborts: string[] = [];
    let releaseSegment: () => void = () => {};
    const segmentStarted = new Promise<void>((resolve) => {
      releaseSegment = resolve;
    });
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      expect(url).not.toContain(TOKEN);
      if (init?.method === "POST" && url.includes(SEGMENT_RUNS)) {
        starts.push("segment");
        releaseSegment();
        return json({
          data: { id: "run-seg-race", status: "RUNNING", usageTotalUsd: 0.09 },
        });
      }
      if (init?.method === "POST" && url.includes(LINK_RUNS)) {
        starts.push("link");
        await segmentStarted;
        return json({
          data: { id: "run-link-race", status: "SUCCEEDED", defaultDatasetId: "ds-race", usageTotalUsd: 0.02 },
        });
      }
      if (url.includes("/actor-runs/run-seg-race/abort")) {
        aborts.push("segment");
        return json({ data: {} });
      }
      if (url.includes("/actor-runs/run-seg-race") && !url.includes("waitForFinish")) {
        return json({ data: { id: "run-seg-race", usageTotalUsd: 0.09 } });
      }
      if (url.includes("/actor-runs/run-seg-race")) return hangUntilAbort(init);
      if (url.includes("/items")) {
        return json([{ downloadUrl: "https://cdn.example/race.wav", filename: "race.wav" }]);
      }
      return new Response(Buffer.from("race-audio"), { status: 200 });
    };
    try {
      const result = await downloadYoutubeSection({
        token: TOKEN,
        videoId: VIDEO,
        startSec: 0,
        endSec: 20,
        cwd: dir,
        fetchImpl: fetchImpl as typeof fetch,
        probeImpl: async () => 20,
        mayFallback: async () => true,
      });
      expect(starts.sort()).toEqual(["link", "segment"]);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.actor).toBe("link");
      expect(result.usd).toBeCloseTo(0.11);
      expect(aborts).toEqual(["segment"]);
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps waiting when the first actor fails and the other succeeds", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "apify-race-recover-"));
    const onFallback = vi.fn(async () => {});
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST" && url.includes(LINK_RUNS)) {
        return json({
          data: {
            id: "run-link-fail",
            status: "FAILED",
            statusMessage: "Sign in to confirm you're not a bot",
            usageTotalUsd: 0.01,
          },
        });
      }
      if (init?.method === "POST" && url.includes(SEGMENT_RUNS)) {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return json({
          data: {
            id: "run-seg-ok",
            status: "SUCCEEDED",
            defaultKeyValueStoreId: "kv-seg-ok",
            usageTotalUsd: 0.09,
          },
        });
      }
      if (url.includes("/key-value-stores/kv-seg-ok/keys")) {
        return json({ data: { items: [{ key: "audio.wav" }] } });
      }
      if (url.includes("/key-value-stores/kv-seg-ok/records/")) {
        return new Response(Buffer.from("segment-audio"), { status: 200 });
      }
      if (url.endsWith("/log")) return new Response("nothing useful", { status: 200 });
      return json({});
    };
    try {
      const result = await downloadYoutubeSection({
        token: TOKEN,
        videoId: VIDEO,
        startSec: 0,
        endSec: 20,
        cwd: dir,
        fetchImpl: fetchImpl as typeof fetch,
        probeImpl: async () => 20,
        mayFallback: async () => true,
        onFallback,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.actor).toBe("segment");
      expect(result.usd).toBeCloseTo(0.1);
      expect(onFallback).toHaveBeenCalledTimes(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reports both failures with actorsTried 2 and summed spend", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "apify-race-fail-"));
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST" && url.includes(LINK_RUNS)) {
        return json({
          data: { id: "run-link-bad", status: "FAILED", statusMessage: "timeout", usageTotalUsd: 0.02 },
        });
      }
      if (init?.method === "POST" && url.includes(SEGMENT_RUNS)) {
        return json({
          data: { id: "run-seg-bad", status: "FAILED", statusMessage: "Video not found", usageTotalUsd: 0.05 },
        });
      }
      if (url.endsWith("/log")) return new Response("nothing useful", { status: 200 });
      return json({});
    };
    try {
      const result = await downloadYoutubeSection({
        token: TOKEN,
        videoId: VIDEO,
        startSec: 0,
        endSec: 20,
        cwd: dir,
        fetchImpl: fetchImpl as typeof fetch,
        mayFallback: async () => true,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.actorsTried).toBe(2);
      expect(result.usd).toBeCloseTo(0.07);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("runs only the primary actor when mayFallback is false", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "apify-race-budget-"));
    const posts: string[] = [];
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST" && url.includes("/runs")) {
        posts.push(url);
        return json({
          data: { id: "run-primary", status: "FAILED", statusMessage: "timeout", usageTotalUsd: 0.02 },
        });
      }
      if (url.endsWith("/log")) return new Response("nothing useful", { status: 200 });
      return json({});
    };
    try {
      const result = await downloadYoutubeSection({
        token: TOKEN,
        videoId: VIDEO,
        startSec: 0,
        endSec: 20,
        cwd: dir,
        fetchImpl: fetchImpl as typeof fetch,
        mayFallback: async () => false,
      });
      expect(posts).toHaveLength(1);
      expect(posts[0]).toContain("utils~youtube-link");
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.actorsTried).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("aborts the loser after a pending start POST returns its run id", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "apify-race-late-start-"));
    const aborts: string[] = [];
    let releaseLoser: () => void = () => {};
    const loserGate = new Promise<void>((resolve) => {
      releaseLoser = resolve;
    });
    let linkFinished = false;
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      expect(url).not.toContain(TOKEN);
      if (init?.method === "POST" && url.includes(SEGMENT_RUNS)) {
        expect(url).not.toContain("waitForFinish");
        await loserGate;
        await new Promise((resolve) => setTimeout(resolve, 25));
        return json({
          data: { id: "run-seg-late", status: "READY", usageTotalUsd: 0 },
        });
      }
      if (init?.method === "POST" && url.includes(LINK_RUNS)) {
        expect(url).not.toContain("waitForFinish");
        return json({
          data: {
            id: "run-link-late",
            status: "SUCCEEDED",
            defaultDatasetId: "ds-late",
            usageTotalUsd: 0.02,
          },
        });
      }
      if (url.includes("/actor-runs/run-seg-late/abort")) {
        aborts.push("run-seg-late");
        return json({ data: {} });
      }
      if (url.includes("/actor-runs/run-seg-late")) {
        return json({ data: { id: "run-seg-late", usageTotalUsd: 0.04 } });
      }
      if (url.includes("/items")) {
        linkFinished = true;
        releaseLoser();
        return json([{ downloadUrl: "https://cdn.example/late.wav", filename: "late.wav" }]);
      }
      return new Response(Buffer.from("late-audio"), { status: 200 });
    };
    try {
      const result = await downloadYoutubeSection({
        token: TOKEN,
        videoId: VIDEO,
        startSec: 0,
        endSec: 20,
        cwd: dir,
        fetchImpl: fetchImpl as typeof fetch,
        probeImpl: async () => 20,
        mayFallback: async () => true,
      });
      expect(linkFinished).toBe(true);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.actor).toBe("link");
      expect(aborts).toEqual(["run-seg-late"]);
      expect(result.usd).toBeCloseTo(0.06);
    } finally {
      releaseLoser();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("aborts the other racer when one start returns 402", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "apify-race-402-"));
    const aborts: string[] = [];
    const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST" && url.includes(LINK_RUNS)) {
        return json({ error: "limit" }, 402);
      }
      if (init?.method === "POST" && url.includes(SEGMENT_RUNS)) {
        return json({
          data: { id: "run-seg-402", status: "RUNNING", usageTotalUsd: 0.03 },
        });
      }
      if (url.includes("/actor-runs/run-seg-402/abort")) {
        aborts.push("run-seg-402");
        return json({ data: {} });
      }
      if (url.includes("/actor-runs/run-seg-402") && !url.includes("waitForFinish")) {
        return json({ data: { id: "run-seg-402", usageTotalUsd: 0.03 } });
      }
      if (url.includes("/actor-runs/run-seg-402")) return hangUntilAbort(init);
      return json({});
    };
    try {
      const result = await downloadYoutubeSection({
        token: TOKEN,
        videoId: VIDEO,
        startSec: 0,
        endSec: 20,
        cwd: dir,
        fetchImpl: fetchImpl as typeof fetch,
        mayFallback: async () => true,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe("budget");
      expect(result.actorsTried).toBe(2);
      expect(aborts).toEqual(["run-seg-402"]);
      expect(result.usd).toBeCloseTo(0.03);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
