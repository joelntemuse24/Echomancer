/**
 * Fetch one YouTube section through Apify. Two actors share the work:
 *
 * - `link`    utils/youtube-link — timeframe cut, original container. Fast on
 *             short sources, slows down as the source gets longer.
 * - `segment` entertained_rattlesnake/youtube-audio-segment-downloader —
 *             yt-dlp --download-sections, WAV out. Flat ~30–45s regardless of
 *             source length, but YouTube's bot check can block it where the
 *             link actor gets through.
 *
 * The source length picks the primary actor (`clipActorOrder`). When the daily
 * budget allows both actors, they start together and the first valid clip wins;
 * the loser is aborted once its run id is known. A tight budget runs only the
 * primary actor. A 402 on either racer stops the other. Callers that omit the
 * budget check keep the older sequential fallback. APIFY_TOKEN is sent as a
 * bearer header and is never logged.
 *
 * Segment-actor gotchas (benched 2026-10-02): the run reports SUCCEEDED even
 * when the video failed — the audio and the failure detail (`FAILED_<id>.json`)
 * live in the run's key-value store, not the dataset. `transcribe` stays false.
 */

import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import {
  apifyClipInput,
  apifyFailureCode,
  apifyLogSignal,
  apifySegmentClipInput,
  apifyLinkFloorUsd,
  apifySegmentFloorUsd,
  apifyUsdFromRun,
  apifyWaitSeconds,
  clampClipLength,
  clipDurationMatches,
  clipActorOrder,
  clipAttemptWallMs,
  clipFallbackable,
  CLIP_ACTOR_IDS,
  CLIP_PROXY_BYTE_CAP,
  scrubToken,
  type ClipActor,
  type ClipErrorCode,
} from "@/lib/youtube/clip-policy";

const API = "https://api.apify.com/v2";
/** Immediate, then 1s, then 1.5s. Overlaps the download. The old loop slept 2s four times before the file started. */
const BILL_DELAYS_MS = [0, 1_000, 1_500];
/** Racing start POST returns the run id without long-polling. */
const RACE_START_TIMEOUT_MS = 15_000;

export type SectionDownload =
  | { ok: true; file: string; bytes: number; runId: string; usd: number; actor: ClipActor }
  | {
      ok: false;
      code: ClipErrorCode;
      bytes: number;
      runId: string | null;
      usd: number;
      actor: ClipActor;
      /** 2 once the other actor ran, or was skipped because the daily cap was already spent. */
      actorsTried: number;
    };

type RunData = {
  id?: string;
  status?: string;
  statusMessage?: string;
  defaultDatasetId?: string;
  defaultKeyValueStoreId?: string;
  usageTotalUsd?: number;
  chargedEventCounts?: Record<string, number>;
  startedAt?: string;
  finishedAt?: string;
};

type DatasetItem = {
  downloadUrl?: string;
  filename?: string;
  error?: string;
  /** `kv` when the link actor stored the file in the run key-value store. */
  storedVia?: string;
  /** Whole video, in seconds. Not the cut file. */
  duration?: number;
};

const AUDIO_KEY = /\.(wav|mp3|m4a|opus|webm|ogg)$/i;

type AudioPointer = { url: string; filename: string };

function authHeaders(token: string): HeadersInit {
  return { authorization: `Bearer ${token}`, "content-type": "application/json" };
}

/** The bearer token stays on the Apify API. Console pages and CDNs do not get it. */
function audioFetchHeaders(url: string, token: string): HeadersInit | undefined {
  try {
    return new URL(url).origin === "https://api.apify.com" ? authHeaders(token) : undefined;
  } catch {
    return undefined;
  }
}

function isApifyConsoleUrl(url: string): boolean {
  try {
    return new URL(url).hostname === "console.apify.com";
  } catch {
    return false;
  }
}

function redactedAudioTarget(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname}`;
  } catch {
    return "invalid-url";
  }
}

function textHead(buf: Buffer): string {
  let text = buf.subarray(0, Math.min(buf.length, 256)).toString("utf8");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text.trimStart();
}

function looksLikeHtml(buf: Buffer): boolean {
  const head = textHead(buf).toLowerCase();
  return head.startsWith("<!doctype html") || head.startsWith("<html");
}

/** A JSON error body is not audio. Parse only a small body so a clip cannot match by accident. */
function looksLikeJson(buf: Buffer): boolean {
  const head = textHead(buf);
  if (!head.startsWith("{") && !head.startsWith("[")) return false;
  if (buf.length > 256 * 1024) return true;
  try {
    const text = buf.toString("utf8").replace(/^\uFEFF/, "");
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function genericMediaType(type: string): boolean {
  return (
    !type ||
    type === "application/octet-stream" ||
    type === "binary/octet-stream" ||
    type === "text/plain"
  );
}

/** HTML or JSON is not a clip, even when the status is 200. */
function isNonMediaResponse(contentType: string | null, buf: Buffer): boolean {
  const type = (contentType || "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (type === "text/html" || type === "application/json" || type === "text/json") return true;
  if (genericMediaType(type)) return looksLikeHtml(buf) || looksLikeJson(buf);
  return false;
}

function asRun(body: unknown): RunData {
  const data = (body as { data?: RunData })?.data;
  return data && typeof data === "object" ? data : (body as RunData);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function actorRunMs(run: RunData): number | null {
  const start = Date.parse(String(run.startedAt || ""));
  const end = Date.parse(String(run.finishedAt || ""));
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return end - start;
}

async function readCapped(
  response: Response,
  maxBytes: number
): Promise<{ ok: true; buf: Buffer } | { ok: false; code: "too_big"; bytes: number }> {
  const declared = Number(response.headers.get("content-length") || 0);
  if (declared > maxBytes) return { ok: false, code: "too_big", bytes: declared };
  const reader = response.body?.getReader();
  if (!reader) return { ok: false, code: "too_big", bytes: 0 };
  const chunks: Buffer[] = [];
  let bytes = 0;
  while (true) {
    const step = await reader.read();
    if (step.done) break;
    const chunk = Buffer.from(step.value);
    bytes += chunk.length;
    if (bytes > maxBytes) {
      await reader.cancel().catch(() => {});
      return { ok: false, code: "too_big", bytes };
    }
    chunks.push(chunk);
  }
  return { ok: true, buf: Buffer.concat(chunks) };
}

/** File length in seconds. The dataset `duration` field is the whole video. */
export function probeMediaDurationSec(file: string): Promise<number | null> {
  const bin = process.env.FFPROBE_PATH?.trim() || "ffprobe";
  return new Promise((resolve) => {
    const child = spawn(
      bin,
      ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file],
      { stdio: ["ignore", "pipe", "ignore"] }
    );
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(null); }, 10_000);
    child.once("close", () => clearTimeout(timer));
    let out = "";
    child.stdout?.on("data", (chunk) => {
      out += String(chunk);
    });
    child.once("error", () => resolve(null));
    child.once("exit", (code) => {
      if (code !== 0) return resolve(null);
      const n = Number(out.trim());
      resolve(Number.isFinite(n) && n > 0 ? n : null);
    });
  });
}

type AttemptOpts = {
  token: string;
  videoId: string;
  startSec: number;
  endSec: number;
  cwd: string;
  actor: ClipActor;
  why: string;
  wallMs: number;
  videoSeconds: number | null;
  fetchImpl: typeof fetch;
  abortFetch: typeof fetch;
  probe: (file: string) => Promise<number | null>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  fileStem: string;
  /** Racing start POST is not cancelled by the loser abort, so the run id can still be read. */
  startFetch?: typeof fetch;
  raceStart?: boolean;
  stopSignal?: AbortSignal;
};

async function listKeyValueKeys(
  opts: AttemptOpts,
  storeId: string,
  deadline: number
): Promise<string[] | null> {
  const keysRes = await opts
    .fetchImpl(`${API}/key-value-stores/${storeId}/keys`, {
      headers: authHeaders(opts.token),
      signal: AbortSignal.timeout(Math.max(1_000, deadline - opts.now())),
    })
    .catch(() => null);
  if (!keysRes?.ok) return null;
  const body = (await keysRes.json().catch(() => null)) as {
    data?: { items?: { key?: string }[] };
  } | null;
  return (body?.data?.items ?? [])
    .map((item) => item.key)
    .filter((key): key is string => Boolean(key));
}

function pickAudioKey(keys: string[], preferred?: string): string | null {
  if (preferred && keys.includes(preferred)) return preferred;
  return keys.find((key) => AUDIO_KEY.test(key)) ?? null;
}

function storeRecordPointer(storeId: string, key: string): AudioPointer {
  return {
    url: `${API}/key-value-stores/${storeId}/records/${encodeURIComponent(key)}`,
    filename: key,
  };
}

/** Audio stored in the run key-value store. `preferred` is the dataset filename when it is a real key. */
async function readStoreAudio(
  opts: AttemptOpts,
  run: RunData,
  deadline: number,
  preferred?: string
): Promise<AudioPointer | null> {
  const storeId = run.defaultKeyValueStoreId;
  if (!storeId) return null;
  const keys = await listKeyValueKeys(opts, storeId, deadline);
  if (!keys) return null;
  const audioKey = pickAudioKey(keys, preferred);
  return audioKey ? storeRecordPointer(storeId, audioKey) : null;
}

function linkNeedsStore(item: DatasetItem): boolean {
  if (item.storedVia?.trim().toLowerCase() === "kv") return true;
  if (!item.downloadUrl) return true;
  return isApifyConsoleUrl(item.downloadUrl);
}

/**
 * The link actor usually puts a direct `downloadUrl` in the dataset.
 * `storedVia: "kv"` and a Console store page are not the audio file.
 */
async function readLinkAudio(
  opts: AttemptOpts,
  run: RunData,
  deadline: number
): Promise<{ audio: AudioPointer | null; item: DatasetItem | null }> {
  const datasetId = run.defaultDatasetId;
  if (!datasetId) return { audio: null, item: null };
  const itemsRes = await opts
    .fetchImpl(`${API}/datasets/${datasetId}/items`, {
      headers: authHeaders(opts.token),
      signal: AbortSignal.timeout(Math.max(1_000, deadline - opts.now())),
    })
    .catch(() => null);
  if (!itemsRes?.ok) return { audio: null, item: null };
  const items = (await itemsRes.json()) as DatasetItem[];
  const item = items.find((row) => row.downloadUrl || row.filename || row.storedVia) ?? items[0] ?? null;
  if (!item) return { audio: null, item: null };
  if (!linkNeedsStore(item) && item.downloadUrl) {
    return { audio: { url: item.downloadUrl, filename: item.filename || "audio.m4a" }, item };
  }
  const audio = await readStoreAudio(opts, run, deadline, item.filename);
  return { audio, item };
}

/** Pull a failure reason out of the segment actor's `FAILED_<videoId>.json` record. */
function segmentFailureDetail(body: string): string {
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    for (const key of ["error", "message", "reason", "statusMessage", "details"]) {
      const value = parsed?.[key];
      if (typeof value === "string" && value.trim()) return value;
    }
    return JSON.stringify(parsed).slice(0, 500);
  } catch {
    return body.slice(0, 500);
  }
}

/**
 * The segment actor stores the audio in the run's key-value store and writes
 * failures there as `FAILED_<videoId>.json`. The dataset only carries a
 * transcript stub, and the run status says SUCCEEDED either way.
 */
async function readSegmentAudio(
  opts: AttemptOpts,
  run: RunData,
  deadline: number
): Promise<{ audio: AudioPointer | null; failure: string }> {
  const storeId = run.defaultKeyValueStoreId;
  if (!storeId) return { audio: null, failure: "" };
  const headers = authHeaders(opts.token);
  const keys = await listKeyValueKeys(opts, storeId, deadline);
  if (!keys) return { audio: null, failure: "" };
  const audioKey = pickAudioKey(keys);
  if (audioKey) return { audio: storeRecordPointer(storeId, audioKey), failure: "" };
  const failedKey =
    keys.find((key) => new RegExp(`^FAILED_${opts.videoId}`, "i").test(key)) ??
    keys.find((key) => /^FAILED_/i.test(key));
  if (!failedKey) return { audio: null, failure: "" };
  const record = await opts
    .fetchImpl(`${API}/key-value-stores/${storeId}/records/${encodeURIComponent(failedKey)}`, {
      headers,
      signal: AbortSignal.timeout(Math.max(1_000, deadline - opts.now())),
    })
    .catch(() => null);
  if (!record?.ok) return { audio: null, failure: "" };
  const text = await record.text().catch(() => "");
  return { audio: null, failure: segmentFailureDetail(scrubToken(text, opts.token)) };
}

async function runActorAttempt(opts: AttemptOpts): Promise<SectionDownload> {
  const { fetchImpl, now, sleep } = opts;
  const startedAt = now();
  const deadline = startedAt + opts.wallMs;
  const input =
    opts.actor === "segment"
      ? apifySegmentClipInput(opts.videoId, opts.startSec, opts.endSec)
      : apifyClipInput(opts.videoId, opts.startSec, opts.endSec);
  const headers = authHeaders(opts.token);
  let runId: string | null = null;
  let usd = 0;

  const fail = (code: ClipErrorCode, bytes = 0, bill = false): SectionDownload => {
    let charged = usd;
    if (bill && charged <= 0 && runId) {
      const asked = Math.max(1, opts.endSec - opts.startSec);
      charged =
        opts.actor === "segment"
          ? apifySegmentFloorUsd(asked)
          : apifyLinkFloorUsd(opts.videoSeconds);
    }
    return {
      ok: false,
      code,
      bytes,
      runId,
      usd: charged,
      actor: opts.actor,
      actorsTried: 1,
    };
  };

  const abortRun = async () => {
    if (!runId) return;
    await opts.abortFetch(`${API}/actor-runs/${runId}/abort`, {
      method: "POST",
      headers,
      signal: AbortSignal.timeout(5_000),
    }).catch(() => {});
  };

  const rememberUsd = (run: RunData) => {
    const next = apifyUsdFromRun(run);
    if (next > 0) usd = next;
  };

  const settleAbort = async () => {
    await abortRun();
    if (!runId) return;
    try {
      const billed = await opts.abortFetch(`${API}/actor-runs/${runId}`, {
        headers,
        signal: AbortSignal.timeout(5_000),
      });
      if (billed.ok) rememberUsd(asRun(await billed.json()));
    } catch {
      // Best-effort: the abort already happened.
    }
  };

  try {
    const startUrl = new URL(`${API}/acts/${CLIP_ACTOR_IDS[opts.actor]}/runs`);
    startUrl.searchParams.set("timeout", String(Math.ceil(opts.wallMs / 1000)));
    const firstWait = apifyWaitSeconds(deadline - now());
    if (!opts.raceStart && firstWait > 0) startUrl.searchParams.set("waitForFinish", String(firstWait));
    const startFetch = opts.startFetch ?? fetchImpl;
    const started = await startFetch(startUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(
        opts.raceStart ? RACE_START_TIMEOUT_MS : Math.max(1_000, deadline - now())
      ),
    });
    if (!started.ok) return fail(started.status === 402 ? "budget" : "unavailable");
    let run = asRun(await started.json());
    runId = run.id ?? null;
    rememberUsd(run);
    if (!runId) return fail("unavailable");
    if (opts.stopSignal?.aborted) {
      await settleAbort();
      return fail("timeout");
    }

    let status = run.status || "READY";
    let message = run.statusMessage || "";
    while (status === "READY" || status === "RUNNING") {
      const remain = deadline - now();
      if (remain <= 0) {
        await settleAbort();
        return fail("timeout");
      }
      const wait = apifyWaitSeconds(remain);
      if (wait <= 0) {
        await settleAbort();
        return fail("timeout");
      }
      const polled = await fetchImpl(`${API}/actor-runs/${runId}?waitForFinish=${wait}`, {
        headers,
        signal: AbortSignal.timeout(Math.max(1_000, remain)),
      });
      if (!polled.ok) return fail("unavailable");
      run = asRun(await polled.json());
      status = run.status || status;
      message = run.statusMessage || message;
      rememberUsd(run);
    }
    const waitMs = now() - startedAt;

    const readLogSignal = async (): Promise<string> => {
      const res = await fetchImpl(`${API}/actor-runs/${runId}/log`, {
        headers,
        signal: AbortSignal.timeout(8_000),
      }).catch(() => null);
      if (!res?.ok) return "";
      const reader = res.body?.getReader();
      if (!reader) return apifyLogSignal(scrubToken(await res.text(), opts.token));
      const chunks: Buffer[] = [];
      let bytes = 0;
      while (true) {
        const step = await reader.read();
        if (step.done) break;
        const chunk = Buffer.from(step.value);
        chunks.push(chunk);
        bytes += chunk.length;
        while (bytes > 64_000 && chunks.length > 1) {
          const dropped = chunks.shift();
          if (dropped) bytes -= dropped.length;
        }
      }
      const tail = Buffer.concat(chunks).subarray(-64_000).toString("utf8");
      return apifyLogSignal(scrubToken(tail, opts.token));
    };

    let audio: AudioPointer | null = null;
    let itemError = "";
    if (opts.actor === "segment") {
      const out = await readSegmentAudio(opts, run, deadline);
      audio = out.audio;
      itemError = out.failure;
    } else {
      const out = await readLinkAudio(opts, run, deadline);
      audio = out.audio;
      itemError = out.item?.error || "";
    }

    if (status !== "SUCCEEDED" || !audio) {
      if (runId && usd <= 0) {
        const billed = await fetchImpl(`${API}/actor-runs/${runId}`, {
          headers,
          signal: AbortSignal.timeout(5_000),
        }).catch(() => null);
        if (billed?.ok) rememberUsd(asRun(await billed.json()));
      }
      const detail = `${message} ${itemError}`.trim();
      const code = detail ? apifyFailureCode(detail) : apifyFailureCode(await readLogSignal());
      console.info(
        `[yt-clip] apify actor=${opts.actor} why=${opts.why} run=${runId} status=${status} usd=${usd} code=${code} waitMs=${waitMs}`
      );
      // No file yet: record only what Apify has billed. A blocked video stays at $0.
      return fail(code);
    }

    const billStarted = now();
    const downloadStarted = now();
    const audioPromise = fetchImpl(audio.url, {
      headers: audioFetchHeaders(audio.url, opts.token),
      signal: AbortSignal.timeout(Math.max(1_000, deadline - now())),
    }).then((res) => ({ res, downloadMs: now() - downloadStarted }));
    const billPromise = (async () => {
      if (usd > 0) return { usd, billMs: now() - billStarted };
      for (const delay of BILL_DELAYS_MS) {
        if (now() >= deadline) break;
        if (delay) await sleep(delay);
        const billed = await fetchImpl(`${API}/actor-runs/${runId}`, {
          headers,
          signal: AbortSignal.timeout(5_000),
        }).catch(() => null);
        if (!billed?.ok) continue;
        rememberUsd(asRun(await billed.json()));
        if (usd > 0) break;
      }
      return { usd, billMs: now() - billStarted };
    })();

    const [audioWrap, billWrap] = await Promise.all([audioPromise, billPromise]);
    usd = billWrap.usd;
    const actorMs = actorRunMs(run);
    console.info(
      `[yt-clip] apify actor=${opts.actor} why=${opts.why} run=${runId} status=${status} usd=${usd} waitMs=${waitMs} actorMs=${actorMs ?? "-"} downloadMs=${audioWrap.downloadMs} billMs=${billWrap.billMs}`
    );

    const res = audioWrap.res;
    if (!res.ok) return fail("unavailable", 0, true);
    const body = await readCapped(res, CLIP_PROXY_BYTE_CAP);
    if (!body.ok) return fail(body.code, body.bytes, true);
    if (body.buf.length === 0) return fail("unavailable", 0, true);
    const contentType = res.headers.get("content-type");
    if (isNonMediaResponse(contentType, body.buf)) {
      console.info(
        `[yt-clip] apify actor=${opts.actor} why=${opts.why} run=${runId} non-media content-type=${contentType || "-"} target=${redactedAudioTarget(audio.url)}`
      );
      // `transient` tries the other actor. `unavailable` is a missing or blocked video.
      return fail("transient", body.buf.length, true);
    }
    const ext = (audio.filename.split(".").pop() || "m4a").replace(/[^\w]/g, "") || "m4a";
    const file = path.join(opts.cwd, `${opts.fileStem}.${ext}`);
    await writeFile(file, body.buf);

    const asked = opts.endSec - opts.startSec;
    const probed = await opts.probe(file);
    if (!clipDurationMatches(probed, asked)) return fail("range_unsupported", body.buf.length, true);
    if (usd <= 0) {
      usd =
        opts.actor === "segment"
          ? apifySegmentFloorUsd(asked)
          : apifyLinkFloorUsd(opts.videoSeconds);
    }
    return { ok: true, file, bytes: body.buf.length, runId, usd, actor: opts.actor };
  } catch (err) {
    await settleAbort();
    const text = err instanceof Error ? err.message : "";
    const timed = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    console.info(
      `[yt-clip] apify actor=${opts.actor} ${timed ? "timeout" : "error"} ${scrubToken(text, opts.token).slice(0, 160)}`
    );
    return fail(timed ? "timeout" : "unavailable");
  }
}

export async function downloadYoutubeSection(opts: {
  token: string;
  videoId: string;
  startSec: number;
  endSec: number;
  cwd: string;
  /** Source video length in seconds, from the queue-time videos.list call. Unknown rows default to the link actor. */
  videoSeconds?: number | null;
  /** False skips the second actor. The caller passes the daily cap, including this clip's spend so far. */
  mayFallback?: (spentUsd: number) => Promise<boolean>;
  /** Sequential: backup actor is about to start. Racing: the first actor failed and the other is still running. */
  onFallback?: () => Promise<void> | void;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  probeImpl?: (file: string) => Promise<number | null>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<SectionDownload> {
  const transport = opts.fetchImpl ?? fetch;
  const wrapFetch = (extra?: AbortSignal): typeof fetch => {
    return (input, init) => {
      opts.signal?.throwIfAborted();
      extra?.throwIfAborted();
      const signals = [opts.signal, extra, init?.signal].filter(
        (signal): signal is AbortSignal => signal != null
      );
      return transport(input, {
        ...init,
        signal: signals.length ? AbortSignal.any(signals) : undefined,
      });
    };
  };
  const probe = opts.probeImpl ?? probeMediaDurationSec;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? defaultSleep;
  const videoSeconds =
    opts.videoSeconds != null && Number.isFinite(opts.videoSeconds) && opts.videoSeconds > 0
      ? opts.videoSeconds
      : null;
  const order = clipActorOrder(videoSeconds);
  // A stored row longer than the clip cap is fetched at the cap. The row is left as it is.
  const length = clampClipLength(opts.endSec - opts.startSec);
  const startSec = opts.startSec;
  const endSec = startSec + length;

  const attemptFor = (
    actor: ClipActor,
    why: string,
    fetchImpl: typeof fetch,
    fileStem: string,
    race?: { startFetch: typeof fetch; stopSignal: AbortSignal }
  ): Promise<SectionDownload> =>
    runActorAttempt({
      token: opts.token,
      videoId: opts.videoId,
      startSec,
      endSec,
      cwd: opts.cwd,
      actor,
      why,
      wallMs: clipAttemptWallMs(actor, videoSeconds),
      videoSeconds,
      fetchImpl,
      abortFetch: transport,
      probe,
      now,
      sleep,
      fileStem,
      startFetch: race?.startFetch,
      raceStart: Boolean(race),
      stopSignal: race?.stopSignal,
    }).catch((err) => {
      const text = err instanceof Error ? err.message : "";
      console.info(`[yt-clip] apify actor=${actor} error ${scrubToken(text, opts.token).slice(0, 160)}`);
      return {
        ok: false as const,
        code: "unavailable" as ClipErrorCode,
        bytes: 0,
        runId: null,
        usd: 0,
        actor,
        actorsTried: 1,
      };
    });

  const whyFor = (actor: ClipActor) =>
    actor === "segment"
      ? `long-source-${Math.round(videoSeconds ?? 0)}s`
      : "short-source";

  // Production always passes mayFallback. Omitting it keeps the sequential
  // tests on the old path. A false budget check runs only the primary actor.
  if (opts.mayFallback) {
    const race = await opts.mayFallback(0);
    if (!race) {
      console.info("[yt-clip] apify race skipped budget");
      const primary = order[0]!;
      const attempt = await attemptFor(primary, whyFor(primary), wrapFetch(), "audio");
      if (attempt.ok) return attempt;
      return { ...attempt, actorsTried: order.length };
    }
    return raceActors({
      order,
      whyFor,
      attemptFor,
      wrapFetch,
      startFetch: transport,
      onFallback: opts.onFallback,
      parentSignal: opts.signal,
    });
  }

  const fetchImpl = wrapFetch();
  let last: Extract<SectionDownload, { ok: false }> | null = null;
  let totalUsd = 0;
  for (let i = 0; i < order.length; i += 1) {
    const actor = order[i]!;
    if (i > 0) await opts.onFallback?.();
    const why = i === 0 ? whyFor(actor) : `fallback-after-${last ? last.code : "unknown"}`;
    const attempt = await attemptFor(actor, why, fetchImpl, "audio");
    totalUsd += attempt.usd;
    if (attempt.ok) {
      return totalUsd > attempt.usd ? { ...attempt, usd: totalUsd } : attempt;
    }
    const tried = i + 1;
    if (last && attempt.code === "unavailable" && last.code !== "unavailable") {
      last = { ...attempt, code: last.code, usd: totalUsd, actorsTried: tried };
    } else {
      last = { ...attempt, usd: totalUsd, actorsTried: tried };
    }
    const next = order[i + 1];
    if (!next || !clipFallbackable(attempt.code)) break;
    console.info(`[yt-clip] apify fallback from=${actor} to=${next} after=${attempt.code}`);
  }
  const out = last ?? {
    ok: false as const,
    code: "unavailable" as ClipErrorCode,
    bytes: 0,
    runId: null,
    usd: 0,
    actor: order[0]!,
    actorsTried: 0,
  };
  return out.usd !== totalUsd ? { ...out, usd: totalUsd } : out;
}

async function raceActors(opts: {
  order: [ClipActor, ClipActor];
  whyFor: (actor: ClipActor) => string;
  attemptFor: (
    actor: ClipActor,
    why: string,
    fetchImpl: typeof fetch,
    fileStem: string,
    race?: { startFetch: typeof fetch; stopSignal: AbortSignal }
  ) => Promise<SectionDownload>;
  wrapFetch: (extra?: AbortSignal) => typeof fetch;
  startFetch: typeof fetch;
  onFallback?: () => Promise<void> | void;
  parentSignal?: AbortSignal;
}): Promise<SectionDownload> {
  const controllers = {
    link: new AbortController(),
    segment: new AbortController(),
  };
  const abortBoth = () => {
    controllers.link.abort();
    controllers.segment.abort();
  };
  opts.parentSignal?.addEventListener("abort", abortBoth, { once: true });
  if (opts.parentSignal?.aborted) abortBoth();

  const pending = new Map<ClipActor, Promise<SectionDownload>>();
  for (const actor of opts.order) {
    pending.set(
      actor,
      opts.attemptFor(
        actor,
        `race-${opts.whyFor(actor)}`,
        opts.wrapFetch(controllers[actor].signal),
        `audio-${actor}`,
        { startFetch: opts.startFetch, stopSignal: controllers[actor].signal }
      )
    );
  }

  let totalUsd = 0;
  const failures: Extract<SectionDownload, { ok: false }>[] = [];
  try {
    while (pending.size > 0) {
      const winner = await Promise.race(
        [...pending.entries()].map(async ([actor, task]) => ({ actor, result: await task }))
      );
      pending.delete(winner.actor);
      totalUsd += winner.result.usd;
      if (winner.result.ok) {
        for (const [actor, task] of pending) {
          controllers[actor].abort();
          const loser = await task;
          totalUsd += loser.usd;
          console.info(
            `[yt-clip] apify race winner=${winner.actor} aborted=${actor} loserUsd=${loser.usd}`
          );
        }
        return totalUsd > winner.result.usd ? { ...winner.result, usd: totalUsd } : winner.result;
      }
      if (winner.result.code === "budget") {
        for (const [actor, task] of pending) {
          controllers[actor].abort();
          const other = await task;
          totalUsd += other.usd;
          console.info(
            `[yt-clip] apify race budget actor=${winner.actor} aborted=${actor} otherUsd=${other.usd}`
          );
        }
        return { ...winner.result, usd: totalUsd, actorsTried: 2 };
      }
      failures.push(winner.result);
      if (pending.size > 0) {
        console.info(
          `[yt-clip] apify race actor=${winner.actor} failed=${winner.result.code} waiting for the other actor`
        );
        await opts.onFallback?.();
      }
    }
  } finally {
    opts.parentSignal?.removeEventListener("abort", abortBoth);
    for (const [actor, task] of pending) {
      controllers[actor].abort();
      const leftover = await task;
      totalUsd += leftover.usd;
    }
  }

  const first = failures[0];
  const last = failures[failures.length - 1] ?? first;
  const code =
    last && first && last.code === "unavailable" && first.code !== "unavailable"
      ? first.code
      : (last?.code ?? "unavailable");
  return {
    ok: false,
    code,
    bytes: last?.bytes ?? 0,
    runId: last?.runId ?? first?.runId ?? null,
    usd: totalUsd,
    actor: last?.actor ?? opts.order[0],
    actorsTried: 2,
  };
}
