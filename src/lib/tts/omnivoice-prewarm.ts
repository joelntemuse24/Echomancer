/**
 * Cheap OmniVoice GPU warm. A stock voice never
 * reaches this file.
 *
 * One POST of `{ warm: true }` starts a container. `enter` restores the
 * snapshot before the handler, and the handler returns without `generate`.
 * The class still idles after 10s, so this process re-posts until the
 * hold ends. A page open holds for 60s after the container answers.
 * Each tab has its own id. Hiding or closing one tab drops only that
 * tab, and the pings stop when no visible tab remains. A tab that
 * becomes visible again, or an action warm, clears that stop. Selecting
 * a clone, uploading, or Make lengthens the hold to 2.5 minutes. The
 * book joins the open warm, so it waits for that call instead of
 * starting a second GPU.
 *
 * A bounce that leaves the tab open is the cold restore (about 75s) plus
 * the 60s page-open hold: 135s of GPU. The explicit hold is the same
 * restore plus 2.5 minutes, about $0.05 at the L4 rate in
 * `modal/omnivoice_worker.py` ($0.80/h). A book started inside the hold
 * pays the restore once. Scaledown for a real render stays 10s.
 */

import { randomUUID } from "node:crypto";
import { responseAnsweredAt } from "@/lib/capacity/warm-answer";
import { claimWarmPool, releaseWarmPool } from "@/lib/capacity/warm";
import { persistRemoteEvent } from "@/lib/remote/store";
import { execute, queryOne } from "@/lib/turso";
import { omnivoiceBatchUrl } from "@/lib/tts/providers/omnivoice";
import { omnivoiceConfigured } from "@/lib/tts/providers/omnivoice-config";

/** How long an explicit warm (select, upload, Make) keeps pinging after ready. */
export const OMNIVOICE_PREWARM_HOLD_MS = 150_000;
/** A page-open warm. The pings stop 60s after the container answers. */
export const OMNIVOICE_PREWARM_VISIT_HOLD_MS = 60_000;
/** A second prewarm for the same person inside this window does not POST. */
export const OMNIVOICE_PREWARM_CLAIM_MS = 180_000;
/**
 * The worker accept. A claim younger than this is still that POST, so a
 * second tab does not drop it and start another GPU.
 */
export const OMNIVOICE_PREWARM_DISPATCH_MS = 10_000;
/** Deployed idle window. An override cannot raise it past this. */
export const OMNIVOICE_SCALEDOWN_S = 10;
/** Modal's published L4 rate, the figure in `omnivoice_worker.py`. */
export const OMNIVOICE_L4_USD_PER_HOUR = 0.8;
/** Cold restore measured on book ee478c9b (Make to first audio, ~75s). */
export const OMNIVOICE_COLD_START_S = 75;
/** Prep-hold ping cadence. Safely under the 10 s scaledown window. */
export const OMNIVOICE_PREP_WARM_INTERVAL_MS = 7_000;
/** Prep holds never ping past this, even if the caller forgets to release. */
export const OMNIVOICE_PREP_WARM_MAX_MS = 5 * 60_000;

const COLD_TIMEOUT_MS = 120_000;
const PING_TIMEOUT_MS = 15_000;

export function omnivoicePrewarmPool(userId: string): string {
  return `omnivoice:${userId}`;
}

/**
 * GPU dollars for a warm nobody turns into a book.
 * Cold start plus the hold. A book started during the hold does not add
 * the cold start a second time.
 */
export function abandonedOmniVoicePrewarmUsd(
  coldS = OMNIVOICE_COLD_START_S,
  holdMs = OMNIVOICE_PREWARM_HOLD_MS,
  usdPerHour = OMNIVOICE_L4_USD_PER_HOUR
): number {
  const seconds = Math.max(0, coldS) + Math.max(0, holdMs) / 1000;
  return Math.round((seconds / 3600) * usdPerHour * 1000) / 1000;
}

/**
 * Follow-up POST times, from the moment the container answered.
 * Each gap is inside the 10s idle window. The last one is
 * `hold − scaledown`, so the container goes idle as the hold ends.
 */
export function omnivoicePrewarmDelays(
  holdMs = OMNIVOICE_PREWARM_HOLD_MS,
  scaledownS = OMNIVOICE_SCALEDOWN_S
): number[] {
  const scaledownMs = Math.max(2_000, Math.floor(scaledownS) * 1000);
  if (!(holdMs > scaledownMs)) return [];
  const interval = Math.max(5_000, Math.min(scaledownMs - 5_000, Math.floor(scaledownMs / 2)));
  const last = holdMs - scaledownMs;
  const delays: number[] = [];
  for (let t = interval; t < last; t += interval) delays.push(t);
  delays.push(last);
  return delays;
}

export type OmniVoiceWarmPost = "ready" | "busy" | "unconfigured" | "unreachable" | "timeout";

export type OmniVoiceWarmOutcome = {
  result: OmniVoiceWarmPost;
  callId?: string;
  /** When the container answered (HTTP Date when sane), else when the reply settled. */
  answeredAt: number;
  /** Client wall clock for the POST, when it was sent. */
  totalMs?: number;
  /** Container restore time from `x-modal-restore-ms`, when the image sends it. */
  restoreMs?: number;
  /** Placed GPU from `x-modal-gpu`, when the image sends it. */
  gpu?: string;
  /** Render wall time from `x-sowell-wall-ms`, when present. */
  execMs?: number;
  /** Queue estimate: total minus restore (minus exec when present). */
  queueEstMs?: number;
};

/**
 * Modal queue estimate: total wall clock minus the container's restore
 * (and render wall time when the response carries it), so queue time is
 * logged separately from restore time.
 */
export function warmQueueEstMs(
  totalMs: number,
  restoreMs?: number,
  execMs?: number
): number | undefined {
  if (execMs !== undefined && Number.isFinite(execMs)) {
    return Math.max(0, Math.round(totalMs - execMs - (restoreMs ?? 0)));
  }
  if (restoreMs !== undefined && restoreMs > 0) {
    return Math.max(0, Math.round(totalMs - restoreMs));
  }
  return undefined;
}

function warmTiming(response: Response, postedAt: number) {
  const totalMs = Math.max(0, Date.now() - postedAt);
  const restoreRaw = response.headers.get("x-modal-restore-ms")?.trim();
  const restoreValue = restoreRaw ? Number(restoreRaw) : NaN;
  const restoreMs =
    Number.isFinite(restoreValue) && restoreValue >= 0 ? Math.round(restoreValue) : undefined;
  const execRaw = response.headers.get("x-sowell-wall-ms")?.trim();
  const execValue = execRaw ? Number(execRaw) : NaN;
  const execMs =
    Number.isFinite(execValue) && execValue >= 0 ? Math.round(execValue) : undefined;
  const gpu = response.headers.get("x-modal-gpu")?.trim() || undefined;
  return {
    totalMs,
    restoreMs,
    gpu,
    execMs,
    queueEstMs: warmQueueEstMs(totalMs, restoreMs, execMs),
  };
}

/**
 * Whether Vercel can hand a warm to the take-home worker.
 * The Modal URL and token stay on that worker. A missing or unusable
 * worker address is the only unconfigured case for the page-visit route.
 */
export function omnivoiceWorkerTarget(env: NodeJS.ProcessEnv = process.env): {
  hasWorkerUrl: boolean;
  hasWorkerSecret: boolean;
  origin: string | null;
} {
  const raw = (env.WORKER_URL || env.TAKEHOME_WORKER_URL || "").trim();
  const secret = (
    env.WORKER_SECRET ||
    env.TAKEHOME_WORKER_SECRET ||
    env.INTERNAL_JOB_SECRET ||
    ""
  ).trim();
  let origin: string | null = null;
  if (raw) {
    try {
      origin = new URL(raw).origin;
    } catch {
      origin = null;
    }
  }
  return {
    hasWorkerUrl: Boolean(origin),
    hasWorkerSecret: Boolean(secret),
    origin,
  };
}

/**
 * One POST. No retry: a second POST while the first is still restoring
 * opens another GPU. 422 is an image that has
 * not been redeployed with the warm branch; the container still booted.
 */
export async function postOmniVoiceWarm(
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<OmniVoiceWarmOutcome> {
  if (!omnivoiceConfigured(env)) return { result: "unconfigured", answeredAt: Date.now() };
  let url: string;
  try {
    url = omnivoiceBatchUrl(env);
  } catch {
    return { result: "unconfigured", answeredAt: Date.now() };
  }
  const token = env.OMNIVOICE_TOKEN?.trim() || "";
  if (!token) return { result: "unconfigured", answeredAt: Date.now() };
  const postedAt = Date.now();
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        "x-echomancer-token": token,
      },
      body: JSON.stringify({ warm: true }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
    const callId = modalCallId(response);
    const answeredAt = responseAnsweredAt(response, postedAt, Date.now());
    const timing = warmTiming(response, postedAt);
    if (response.status === 401) return { result: "unconfigured", callId, answeredAt, ...timing };
    if (response.status === 429) return { result: "busy", callId, answeredAt, ...timing };
    if (response.status === 200 || response.status === 422)
      return { result: "ready", callId, answeredAt, ...timing };
    return { result: "unreachable", callId, answeredAt, ...timing };
  } catch (err) {
    const totalMs = Math.max(0, Date.now() - postedAt);
    if (isTimeout(err)) return { result: "timeout", answeredAt: Date.now(), totalMs };
    return { result: "unreachable", answeredAt: Date.now(), totalMs };
  }
}

function modalCallId(response: Response): string | undefined {
  const id =
    response.headers.get("x-modal-function-call-id") ||
    response.headers.get("modal-function-call-id") ||
    "";
  return id.trim() || undefined;
}

type Slot = {
  stopped: boolean;
  /** The book has joined this warm. A later begin must not open a GPU. */
  joined: boolean;
  /** The book finished with this warm. The hold loop must not ping again. */
  released: boolean;
  /**
   * Pings stop at {@link Slot.holdUntil}. Anchored at readyAt + holdMs when
   * the container answers; a refresh by an action/prep ping slides it (see
   * `applyHold`). A longer explicit hold raises this.
   */
  holdMs: number;
  holdUntil: number;
  /** When the container answered. 0 while the restore POST is still open. */
  readyAt: number;
  /** How many follow-up pings have been sent or skipped. */
  sent: number;
  holding: boolean;
  /** The POST that is on the wire, if any. Not the rest of the hold. */
  inflight: Promise<void> | null;
  wake: (() => void) | null;
  env: NodeJS.ProcessEnv;
  fetchImpl: typeof fetch;
};

/** Users with no visible tab left. A page-open begin after this does not POST. */
const hiddenUsers = new Set<string>();
/** Visible tabs per user. A release stops the hold only when this set is empty. */
const visibleTabs = new Map<string, Set<string>>();
/** An explicit hold that arrived while the page-open dispatch was still open. */
const pendingHoldMs = new Map<string, number>();

const slots = new Map<string, Slot>();

export function resetOmniVoicePrewarmForTests(): void {
  for (const slot of slots.values()) {
    slot.stopped = true;
    slot.joined = true;
    slot.wake?.();
  }
  slots.clear();
  hiddenUsers.clear();
  visibleTabs.clear();
  pendingHoldMs.clear();
}

function tabsFor(userId: string): Set<string> {
  let tabs = visibleTabs.get(userId);
  if (!tabs) {
    tabs = new Set();
    visibleTabs.set(userId, tabs);
  }
  return tabs;
}

/** A tab is on screen again. The hold is not stopped while any tab is visible. */
export function showOmniVoiceTab(
  userId: string | null | undefined,
  tabId: string | null | undefined
): void {
  if (!userId || !tabId) return;
  tabsFor(userId).add(tabId);
  hiddenUsers.delete(userId);
  const slot = slots.get(userId);
  if (!slot || slot.joined || slot.released) return;
  slot.stopped = false;
  if (!slot.readyAt || slot.inflight) return;
  if (slot.holdUntil < slot.readyAt + slot.holdMs) {
    slot.holdUntil = slot.readyAt + slot.holdMs;
  }
  ensureHoldLoop(slot, userId);
}

export function omnivoicePrewarmHoldMs(hold: unknown): number {
  return hold === "action" ? OMNIVOICE_PREWARM_HOLD_MS : OMNIVOICE_PREWARM_VISIT_HOLD_MS;
}

/**
 * Start the warm and the short hold. A live warm for this person is
 * left as it is. The returned promise settles when the first POST does,
 * not when the hold ends.
 */
/** True while this process still holds a warm that has not been joined. */
export function omnivoicePrewarmLive(userId: string): boolean {
  const existing = slots.get(userId);
  if (!existing || existing.stopped || existing.released) return false;
  return existing.inflight != null || Date.now() < existing.holdUntil;
}

/**
 * This process has handled a warm for the user since it booted.
 * A worker restart is the only case with no slot. A joined book and a
 * hold that already ended still have one, so the 3-minute claim stays.
 */
export function omnivoicePrewarmTracked(userId: string): boolean {
  return slots.has(userId);
}

function applyHold(slot: Slot, holdMs: number): void {
  if (holdMs > slot.holdMs) slot.holdMs = holdMs;
  if (slot.readyAt) {
    // A refresh slides the expiry instead of staying pinned to
    // readyAt + holdMs. Prep pings every 7s with the prep ceiling, so a
    // pinned expiry would let a 150s action hold expire mid-prep and the
    // next prep ping would spawn a second cold slot (and orphan the old
    // hold loop). Sliding keeps one slot alive through the prep ceiling;
    // the prep release (or its ceiling release) still stops the slot.
    slot.holdUntil = Math.max(slot.holdUntil, slot.readyAt + slot.holdMs, Date.now() + holdMs);
    // The hold loop pings on delays derived from holdMs, so widen it to
    // cover the slid expiry or it would stop at the old anchored last ping
    // while the slot is still nominally live.
    const anchoredHoldMs = slot.holdUntil - slot.readyAt;
    if (anchoredHoldMs > slot.holdMs) slot.holdMs = anchoredHoldMs;
  } else {
    slot.holdUntil = Math.max(slot.holdUntil, Date.now() + slot.holdMs);
  }
  slot.wake?.();
}

/**
 * Retire a slot being replaced in `slots`. Marks it stopped/released and
 * wakes any sleeper so its hold loop exits instead of being orphaned
 * pinging for a slot nobody tracks any more.
 */
function retireSlot(slot: Slot): void {
  slot.stopped = true;
  slot.released = true;
  slot.holdUntil = 0;
  slot.wake?.();
  slot.wake = null;
}

function ensureHoldLoop(slot: Slot, userId: string): void {
  if (slot.holding || slot.stopped || slot.joined || slot.released || !slot.readyAt) return;
  slot.holding = true;
  void (async () => {
    try {
      while (!slot.stopped && !slot.joined && !slot.released && slots.get(userId) === slot) {
        const delays = omnivoicePrewarmDelays(slot.holdMs);
        const next = delays[slot.sent];
        if (next == null || slot.readyAt + next >= slot.holdUntil) break;
        const wait = slot.readyAt + next - Date.now();
        if (wait > 0) {
          await sleepUntil(wait, slot);
          continue;
        }
        if (Date.now() >= slot.holdUntil) break;
        // Due, or overdue because the loop was blocked while prep ran: send
        // this ping now. Points missed in the meantime are skipped after it,
        // so a stall costs one catch-up ping, never a burst. A hidden tab
        // sets `stopped` and never reaches here, so returning tabs cannot
        // burst either.
        slot.sent += 1;
        const ping = postOmniVoiceWarm(slot.env, slot.fetchImpl, PING_TIMEOUT_MS).then(
          (pingResult) => {
            logOmniVoiceWarm({
              userId,
              phase: "ping",
              result: pingResult.result,
              total_ms: pingResult.totalMs,
              restore_ms: pingResult.restoreMs,
              queue_est_ms: pingResult.queueEstMs,
              gpu: pingResult.gpu,
            });
          },
          () => {
            logOmniVoiceWarm({ userId, phase: "ping", result: "unreachable" });
          }
        );
        slot.inflight = ping;
        await ping;
        if (slots.get(userId) === slot) slot.inflight = null;
        const fresh = omnivoicePrewarmDelays(slot.holdMs);
        while (slot.sent < fresh.length && slot.readyAt + fresh[slot.sent]! <= Date.now()) {
          slot.sent += 1;
        }
      }
    } finally {
      slot.holding = false;
    }
  })();
}

export function beginOmniVoicePrewarm(
  userId: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  holdMs = OMNIVOICE_PREWARM_HOLD_MS,
  tabId?: string | null
): Promise<OmniVoiceWarmPost> {
  if (tabId) showOmniVoiceTab(userId, tabId);
  const existing = slots.get(userId);
  if (existing && !existing.released && existing.joined) {
    return Promise.resolve("busy");
  }
  if (existing && !existing.released && existing.inflight) {
    // The restore is already on the wire. A second POST opens another GPU.
    if (holdMs > OMNIVOICE_PREWARM_VISIT_HOLD_MS) {
      hiddenUsers.delete(userId);
      existing.stopped = false;
      applyHold(existing, holdMs);
    }
    return Promise.resolve("busy");
  }
  if (
    existing &&
    !existing.released &&
    !existing.stopped &&
    existing.readyAt &&
    Date.now() < existing.holdUntil
  ) {
    if (holdMs > OMNIVOICE_PREWARM_VISIT_HOLD_MS) {
      hiddenUsers.delete(userId);
      applyHold(existing, holdMs);
      ensureHoldLoop(existing, userId);
    }
    return Promise.resolve("busy");
  }
  if (hiddenUsers.has(userId) && holdMs <= OMNIVOICE_PREWARM_VISIT_HOLD_MS) {
    return Promise.resolve("busy");
  }
  if (holdMs > OMNIVOICE_PREWARM_VISIT_HOLD_MS) hiddenUsers.delete(userId);
  const slot: Slot = {
    stopped: false,
    joined: false,
    released: false,
    holdMs,
    holdUntil: Date.now() + holdMs,
    readyAt: 0,
    sent: 0,
    holding: false,
    inflight: null,
    wake: null,
    env,
    fetchImpl,
  };
  const previous = slots.get(userId);
  slots.set(userId, slot);
  // A replaced slot must never keep pinging untracked. Retiring it stops
  // and wakes its hold loop (and blocks a late cold reply from starting
  // a hold on it) before the new slot's POST settles.
  if (previous && previous !== slot) retireSlot(previous);
  const postedAt = Date.now();
  const outcome = postOmniVoiceWarm(env, fetchImpl, COLD_TIMEOUT_MS);
  const cold = outcome.then((row) => row.result);
  slot.inflight = cold.then(
    () => undefined,
    () => undefined
  );
  void outcome.then(async (row) => {
    const result = row.result;
    logOmniVoiceWarm({
      userId,
      phase: "post",
      result,
      hasCallId: Boolean(row.callId),
      total_ms: row.totalMs ?? Date.now() - postedAt,
      restore_ms: row.restoreMs,
      queue_est_ms: row.queueEstMs,
      gpu: row.gpu,
    });
    void recordOmniVoiceWarm(userId, result, postedAt, row.callId);
    if (slots.get(userId) === slot) slot.inflight = null;
    if (slot.released || slot.joined || result !== "ready") {
      slot.holdUntil = 0;
      return;
    }
    // A hidden tab stops pings. The book clears `stopped` while this POST
    // is still open, and the container then stays up for the hold.
    if (slot.stopped) {
      slot.holdUntil = 0;
      return;
    }
    // Time the hold from when the container answered (its Date header when
    // sane), not from when a busy loop processed the reply. Pings already
    // due by then go out as one catch-up in the hold loop.
    slot.readyAt = row.answeredAt;
    slot.holdUntil = slot.readyAt + slot.holdMs;
    ensureHoldLoop(slot, userId);
  });
  return cold;
}

/**
 * One tab was hidden or closed. Pings stop only when no visible tab
 * remains. The restore POST already on the wire is left to finish, and
 * a stop that lands while it is open does not start the hold.
 */
export function stopOmniVoicePrewarm(
  userId: string | null | undefined,
  tabId?: string | null
): void {
  if (!userId) return;
  if (tabId) {
    const tabs = visibleTabs.get(userId);
    tabs?.delete(tabId);
    if (tabs && tabs.size > 0) return;
    visibleTabs.delete(userId);
  } else {
    visibleTabs.delete(userId);
  }
  hiddenUsers.add(userId);
  const slot = slots.get(userId);
  if (!slot || slot.joined || slot.released) return;
  slot.stopped = true;
  slot.holdUntil = 0;
  slot.wake?.();
}

/**
 * The book is about to POST. Stop further pings and wait for the one
 * that is already open, so this render uses that container.
 */
export function joinOmniVoicePrewarm(userId: string | null | undefined): Promise<void> {
  if (!userId) return Promise.resolve();
  const slot = slots.get(userId);
  if (!slot || slot.released) return Promise.resolve();
  const pending = slot.inflight;
  slot.joined = true;
  slot.stopped = true;
  slot.holdUntil = 0;
  slot.wake?.();
  slot.wake = null;
  return pending ?? Promise.resolve();
}

/**
 * Join a browser prewarm before section 0 is posted.
 *
 * A warm already restoring is waited on, including one whose tab hid and
 * stopped the pings. A container that answered inside the scaledown
 * window is held again. When no browser prewarm is active, this returns
 * without posting `{warm:true}`: section 0 itself restores the GPU.
 */
export async function awaitOmniVoiceWarm(userId: string | null | undefined): Promise<void> {
  if (!userId) return;
  hiddenUsers.delete(userId);
  const slot = slots.get(userId);
  if (slot && !slot.released && !slot.joined && slot.inflight) {
    slot.stopped = false;
    await slot.inflight;
    return;
  }
  if (
    slot &&
    !slot.released &&
    !slot.joined &&
    slot.readyAt &&
    !slot.inflight &&
    Date.now() < slot.readyAt + OMNIVOICE_SCALEDOWN_S * 1000
  ) {
    slot.stopped = false;
    applyHold(slot, OMNIVOICE_PREWARM_HOLD_MS);
    ensureHoldLoop(slot, userId);
    return;
  }
  if (
    slot &&
    !slot.released &&
    !slot.joined &&
    !slot.stopped &&
    Date.now() < slot.holdUntil
  ) {
    return;
  }
}

function unrefPrepTimer(timer: ReturnType<typeof setInterval>): void {
  try {
    const candidate = timer as { unref?: unknown };
    if (typeof candidate.unref === "function") {
      (candidate.unref as () => void).call(timer);
    }
  } catch {
    // A fake or exotic timer without unref still holds correctly.
  }
}

/**
 * Keep the OmniVoice GPU warm through book prep (extract, normalize,
 * split), independent of any browser tab or page-visit hold window.
 *
 * Starts (or extends) the warm with the prep ceiling hold immediately,
 * then re-pings every {@link OMNIVOICE_PREP_WARM_INTERVAL_MS} until the
 * returned release runs or the {@link OMNIVOICE_PREP_WARM_MAX_MS} safety
 * ceiling passes. Each ping goes through {@link beginOmniVoicePrewarm}
 * with {@link OMNIVOICE_PREP_WARM_MAX_MS} under this hold's own synthetic
 * `prep:` tab id (whose action hold clears a hidden tab's stop, so a prep
 * hold keeps pinging after a browser tab hides). Passing the ceiling —
 * and sliding the slot expiry on each refresh in `applyHold` — keeps a
 * single slot alive through the whole prep instead of expiring at the
 * 150s action hold and spawning a new slot. The timer is unref'd so a
 * hold never keeps a process alive on its own. Release is idempotent and
 * drops only this hold's prep tab: pings
 * stop only when no visible tab (browser or another prep hold) remains;
 * section rendering then joins (or restores) the GPU on its first POST as
 * before. When OmniVoice is unconfigured there is nothing to warm, so this
 * returns a no-op release without starting a timer.
 */
export function holdOmniVoiceWarmDuringPrep(
  userId: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): () => void {
  if (!omnivoiceConfigured(env)) return () => {};
  const prepTabId = `prep:${randomUUID()}`;
  const ping = (): void => {
    void beginOmniVoicePrewarm(
      userId,
      env,
      fetchImpl,
      OMNIVOICE_PREP_WARM_MAX_MS,
      prepTabId
    ).catch(() => undefined);
  };
  ping();
  const deadline = Date.now() + OMNIVOICE_PREP_WARM_MAX_MS;
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    clearInterval(timer);
    stopOmniVoicePrewarm(userId, prepTabId);
  };
  const timer = setInterval(() => {
    if (released) return;
    if (Date.now() >= deadline) {
      release();
      return;
    }
    ping();
  }, OMNIVOICE_PREP_WARM_INTERVAL_MS);
  unrefPrepTimer(timer);
  return release;
}

function sleepUntil(ms: number, slot: Slot): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      if (slot.wake === finish) slot.wake = null;
      resolve();
    }
    slot.wake = finish;
  });
}

/** How long the current claim has been held. Null when there is no row. */
export async function omnivoicePrewarmClaimAgeMs(
  userId: string,
  now = Date.now()
): Promise<number | null> {
  const row = await queryOne<{ started_at: number }>(
    `SELECT started_at FROM capacity_warms WHERE pool = ?`,
    [omnivoicePrewarmPool(userId)]
  );
  if (!row || !Number.isFinite(Number(row.started_at))) return null;
  return Math.max(0, now - Number(row.started_at));
}

const dispatching = new Set<string>();

/** True while this process is still posting the warm to the worker. */
export function omnivoicePrewarmDispatching(userId: string): boolean {
  return dispatching.has(userId);
}

export async function claimOmniVoicePrewarm(
  userId: string,
  now = Date.now()
): Promise<{ claimed: boolean; startedAt: number }> {
  return claimWarmPool(omnivoicePrewarmPool(userId), now, OMNIVOICE_PREWARM_CLAIM_MS);
}

export async function releaseOmniVoicePrewarm(userId: string, startedAt: number): Promise<void> {
  await releaseWarmPool(omnivoicePrewarmPool(userId), startedAt);
}

/**
 * Hand the warm to the take-home worker when one is configured, so the
 * hold outlives this request. Otherwise start it in this process.
 * A connection that never left, including the 8s dispatch timeout,
 * returns a result other than `started`. The caller drops the claim.
 * Leaving that claim for 180s blocks the warm Make actually needs.
 */
/**
 * Whether the worker still has this warm in memory. Null when it cannot
 * be asked: a failed probe must not drop a claim that may still be live.
 * With no worker URL the warm runs here, so a slot in this process is the answer.
 */
export async function probeOmniVoicePrewarm(
  userId: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<boolean | null> {
  const raw = (env.WORKER_URL || env.TAKEHOME_WORKER_URL || "").trim();
  if (!raw) return omnivoicePrewarmTracked(userId);
  const secret = (
    env.WORKER_SECRET ||
    env.TAKEHOME_WORKER_SECRET ||
    env.INTERNAL_JOB_SECRET ||
    ""
  ).trim();
  if (!secret) return null;
  let origin: string;
  try {
    origin = new URL(raw).origin;
  } catch {
    return null;
  }
  try {
    // A separate path. An older worker answers 404 and does not warm.
    // Posting the probe to /omnivoice-warm would start a GPU on that build.
    const response = await fetchImpl(`${origin}/omnivoice-warm-status`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({ userId }),
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { live?: unknown };
    return body.live === true;
  } catch {
    return null;
  }
}

/**
 * The render that joined this warm has returned. The slot stays so a
 * restart probe can tell this process from a fresh one. The hold loop
 * does not ping again.
 */
export function finishOmniVoicePrewarm(userId: string | null | undefined): void {
  if (!userId) return;
  const slot = slots.get(userId);
  if (!slot) return;
  // stopped stays set. The hold loop is already awake from the join,
  // and a released slot is what lets the next claim post again.
  slot.released = true;
  slot.holdUntil = 0;
  slot.wake?.();
}

/** Drop a claim whose container died with the worker. */
export async function dropOmniVoicePrewarmClaim(userId: string): Promise<void> {
  const id = userId.trim();
  if (!id) return;
  await execute(`DELETE FROM capacity_warms WHERE pool = ?`, [omnivoicePrewarmPool(id)]);
}

export function noteOmniVoicePrewarmHold(userId: string, holdMs: number): void {
  pendingHoldMs.set(userId, Math.max(pendingHoldMs.get(userId) ?? 0, holdMs));
}

export function takeOmniVoicePrewarmHold(userId: string): number {
  const value = pendingHoldMs.get(userId) ?? 0;
  pendingHoldMs.delete(userId);
  return value;
}

export async function dispatchOmniVoicePrewarm(
  userId: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  holdMs = OMNIVOICE_PREWARM_HOLD_MS,
  tabId?: string | null
): Promise<"started" | "unreachable" | "timeout"> {
  const secret = (
    env.WORKER_SECRET ||
    env.TAKEHOME_WORKER_SECRET ||
    env.INTERNAL_JOB_SECRET ||
    ""
  ).trim();
  const target = omnivoiceWorkerTarget(env);
  if (!target.origin || !target.hasWorkerSecret) {
    // This process is often Vercel. It does not hold the Modal token, and
    // a bad worker URL must not fall through to a direct GPU POST.
    return "unreachable";
  }
  dispatching.add(userId);
  try {
    const response = await fetchImpl(`${target.origin}/omnivoice-warm`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({
        userId,
        holdMs,
        ...(tabId ? { tabId } : {}),
      }),
      signal: AbortSignal.timeout(8_000),
    });
    if (response.status === 202 || response.ok) return "started";
    return "unreachable";
  } catch (err) {
    if (isTimeout(err)) return "timeout";
    return "unreachable";
  } finally {
    dispatching.delete(userId);
  }
}

/** Tell the worker this tab is visible again. It does not start a GPU. */
export async function dispatchOmniVoiceTabVisible(
  userId: string,
  tabId: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  const secret = (
    env.WORKER_SECRET ||
    env.TAKEHOME_WORKER_SECRET ||
    env.INTERNAL_JOB_SECRET ||
    ""
  ).trim();
  const target = omnivoiceWorkerTarget(env);
  if (!target.origin || !secret || !tabId) {
    showOmniVoiceTab(userId, tabId);
    return;
  }
  try {
    await fetchImpl(`${target.origin}/omnivoice-warm`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({ userId, tabId, visible: true }),
      signal: AbortSignal.timeout(3_000),
      keepalive: true,
    });
  } catch {
    showOmniVoiceTab(userId, tabId);
  }
}

/** Tell the worker to stop pings for this tab. A missing worker does not start a GPU. */
export async function dispatchOmniVoicePrewarmStop(
  userId: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  tabId?: string | null
): Promise<void> {
  const secret = (
    env.WORKER_SECRET ||
    env.TAKEHOME_WORKER_SECRET ||
    env.INTERNAL_JOB_SECRET ||
    ""
  ).trim();
  const target = omnivoiceWorkerTarget(env);
    if (!target.origin || !secret) {
    stopOmniVoicePrewarm(userId, tabId);
    return;
  }
  try {
    await fetchImpl(`${target.origin}/omnivoice-warm-stop`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({ userId, ...(tabId ? { tabId } : {}) }),
      signal: AbortSignal.timeout(3_000),
      keepalive: true,
    });
  } catch {
    stopOmniVoicePrewarm(userId, tabId);
  }
}

function logOmniVoiceWarm(event: Record<string, unknown>): void {
  console.info(`[omnivoice-warm] ${JSON.stringify(event)}`);
}

/** One queryable row for the Modal warm POST. */
async function recordOmniVoiceWarm(
  userId: string,
  result: OmniVoiceWarmPost,
  startedAt: number,
  callId?: string
): Promise<void> {
  const endedAt = Date.now();
  const outcome = result === "ready" ? "success" : result === "timeout" ? "timeout" : "failure";
  await persistRemoteEvent({
    id: randomUUID(),
    flightKey: `omnivoice-warm|${userId}|${endedAt}`,
    idempotencyKey: `omnivoice-warm|${userId}|${endedAt}`,
    provider: "omnivoice",
    path: "warm",
    section: userId,
    outcome,
    startedAt,
    endedAt,
    error: result === "ready" ? undefined : result,
    callId,
  }).catch(() => undefined);
}

function isTimeout(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "TimeoutError" || err.name === "AbortError")
  );
}
