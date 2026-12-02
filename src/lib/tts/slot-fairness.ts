/**
 * Who may take the next free provider or ffmpeg slot.
 *
 * The cap does not change. A job that is alone still uses all of it. When
 * another job is waiting, the job that already holds more slots yields, and
 * a job that has not yet started its first two sections is served before a
 * job that already has a backlog. Equal holders alternate, so a long book
 * keeps its share.
 */

export const FIRST_AUDIO_SECTIONS = 2;

type Demand = { waiting: number; grants: number; held: number };

const tables = new Map<string, Map<string, Demand>>();
const lastGrant = new Map<string, string>();

function row(provider: string, jobId: string): Demand {
  let jobs = tables.get(provider);
  if (!jobs) {
    jobs = new Map();
    tables.set(provider, jobs);
  }
  let demand = jobs.get(jobId);
  if (!demand) {
    demand = { waiting: 0, grants: 0, held: 0 };
    jobs.set(jobId, demand);
  }
  return demand;
}

/** Test seam. A live worker keeps this for the process. */
export function resetSlotFairnessForTests(): void {
  tables.clear();
  lastGrant.clear();
}

export function heldSlots(provider: string, jobId: string): number {
  return tables.get(provider)?.get(jobId)?.held ?? 0;
}

/** A job is in `holdProviderSlot` or the ffmpeg queue. */
export function beginSlotWait(provider: string, jobId: string): () => void {
  const demand = row(provider, jobId);
  demand.waiting += 1;
  return () => {
    demand.waiting = Math.max(0, demand.waiting - 1);
  };
}

/** One slot this job actually received. Release drops the hold, not the grant count. */
export function beginSlotHold(provider: string, jobId: string): () => void {
  const demand = row(provider, jobId);
  demand.grants += 1;
  demand.held += 1;
  lastGrant.set(provider, jobId);
  return () => {
    demand.held = Math.max(0, demand.held - 1);
  };
}

/**
 * `selfHeld` is the live count (the table, or the in-process gate).
 * Grants are how many sections this job has already started on this provider.
 */
export function fairClaimAllowed(
  provider: string,
  jobId: string,
  cap: number,
  selfHeld: number
): boolean {
  const jobs = tables.get(provider);
  if (!jobs) return true;
  const self = jobs.get(jobId);
  const others = [...jobs.entries()].filter(
    ([id, demand]) => id !== jobId && (demand.waiting > 0 || demand.held > 0)
  );
  const waiting = others.filter(([, demand]) => demand.waiting > 0);
  if (waiting.length === 0) return true;

  const safeCap = Number.isFinite(cap) && cap >= 1 ? Math.floor(cap) : 1;
  const share = Math.max(1, Math.floor(safeCap / (1 + others.length)));
  const selfGrants = self?.grants ?? 0;
  const selfFirst = selfGrants < FIRST_AUDIO_SECTIONS;
  const waiterFirst = waiting.some(([, demand]) => demand.grants < FIRST_AUDIO_SECTIONS);
  // A new book's opening sections jump a job that already has a backlog,
  // even when that job just dropped to the same hold count. The new book
  // also keeps taking those opening slots: if both sides yielded, the
  // free slot would sit unused until a wait timed out.
  if (waiterFirst && !selfFirst) return false;
  if (selfFirst && !waiterFirst) return true;

  const waiterHeld = Math.min(...waiting.map(([, demand]) => demand.held));
  // Stay inside the fair share. The larger holder waits until the other
  // job has caught up, and then they alternate so neither side stalls.
  if (selfHeld > waiterHeld && selfHeld >= share) return false;
  if (selfHeld > waiterHeld && waiterHeld < share) return false;
  if (
    selfHeld === waiterHeld &&
    lastGrant.get(provider) === jobId &&
    waiterHeld < share
  ) {
    return false;
  }
  return true;
}
