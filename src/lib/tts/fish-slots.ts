/**
 * Fish Starter allows 5 concurrent requests account-wide. Live Listen /
 * Live Stream on Vercel share FISH_API_KEY with Whole book on the VM, so
 * Whole book defaults to 4 and only uses 5 when no live request is in flight.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { execute, queryOne } from "@/lib/turso";
import { holdFishTakehomeSlot } from "@/lib/tts/provider-slots";

const fishSlotScope = new AsyncLocalStorage<true>();

/** True while this async call already holds a Fish permit. */
export function insideFishSlot(): boolean {
  return fishSlotScope.getStore() === true;
}

export function runInsideFishSlot<T>(fn: () => Promise<T>): Promise<T> {
  return fishSlotScope.run(true, fn);
}

export const FISH_ACCOUNT_CONCURRENCY = 5;
export const DEFAULT_TAKEHOME_FANOUT = 4;

const CREATE_SQL = `
CREATE TABLE IF NOT EXISTS fish_inflight (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  expires_at INTEGER NOT NULL
)`;

let tableReady = false;

async function ensureTable(): Promise<void> {
  if (tableReady) return;
  try {
    await execute(CREATE_SQL);
    tableReady = true;
  } catch (err) {
    console.warn(
      "[fish-slots] table create failed:",
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Live Fish HTTP streams (preview / listen) hold one account permit until
 * the body is finished or the caller cancels. A full account throws.
 * The inflight row is only the fan-out signal (4 vs 5). It is renewed with
 * the permit so a listen longer than two minutes still counts as live.
 * A failed inflight insert does not release the permit and does not throw:
 * the permit is the cap.
 */
export async function beginLiveFish(): Promise<() => Promise<void>> {
  const slot = await holdFishTakehomeSlot(FISH_ACCOUNT_CONCURRENCY);
  const id = `live_${Date.now()}_${Math.random().toString(16).slice(2)}`;
  try {
    await ensureTable();
    await execute(
      `INSERT INTO fish_inflight (id, kind, expires_at)
       VALUES (?, 'live', unixepoch() + 120)`,
      [id]
    );
  } catch (err) {
    console.warn(
      "[fish-slots] begin live accounting failed:",
      err instanceof Error ? err.message : err
    );
  }

  const renew = setInterval(() => {
    void execute(
      `UPDATE fish_inflight SET expires_at = unixepoch() + 120 WHERE id = ?`,
      [id]
    ).catch(() => undefined);
  }, 30_000);
  renew.unref?.();

  let ended = false;
  return async () => {
    if (ended) return;
    ended = true;
    clearInterval(renew);
    await slot.release();
    try {
      await execute(`DELETE FROM fish_inflight WHERE id = ?`, [id]);
    } catch {
      /* ignore */
    }
  };
}

export async function countLiveFishInflight(): Promise<number> {
  try {
    await ensureTable();
    await execute(
      `DELETE FROM fish_inflight WHERE expires_at <= unixepoch()`
    ).catch(() => {});
    const row = await queryOne<{ n: number }>(
      `SELECT COUNT(*) as n FROM fish_inflight
       WHERE kind = 'live' AND expires_at > unixepoch()`
    );
    return Number(row?.n ?? 0);
  } catch {
    return 0;
  }
}

/**
 * Take-home fan-out: 4 when live traffic is sharing the key, 5 when idle.
 * Never above 5. `TTS_TAKEHOME_FANOUT` can pin a lower cap.
 */
export async function takehomeFanoutCap(): Promise<number> {
  const pinned = Number(process.env.TTS_TAKEHOME_FANOUT);
  if (Number.isFinite(pinned) && pinned > 0) {
    return Math.max(1, Math.min(FISH_ACCOUNT_CONCURRENCY, Math.floor(pinned)));
  }
  const live = await countLiveFishInflight();
  return live > 0 ? DEFAULT_TAKEHOME_FANOUT : FISH_ACCOUNT_CONCURRENCY;
}

let inProcess = 0;
const waiters: Array<() => void> = [];

/**
 * In-process gate so one worker never opens a sixth Fish call.
 */
export async function withFishSlot<T>(fn: () => Promise<T>): Promise<T> {
  while (inProcess >= FISH_ACCOUNT_CONCURRENCY) {
    await new Promise<void>((resolve) => waiters.push(resolve));
  }
  inProcess += 1;
  try {
    // The in-process gate still stops one process opening more than five
    // database acquires. The shared row is what a second process sees.
    const slot = await holdFishTakehomeSlot(FISH_ACCOUNT_CONCURRENCY);
    try {
      return await runInsideFishSlot(fn);
    } finally {
      await slot.release();
    }
  } finally {
    inProcess -= 1;
    const next = waiters.shift();
    if (next) next();
  }
}

