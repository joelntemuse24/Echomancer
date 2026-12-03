/**
 * Guards around the self-hosted S2-Pro clone path.
 *
 * The October 25 attempt left requests Pending while several H100s each
 * spent about 20 minutes compiling. These checks decide, before a synthesize
 * call, whether Modal should be asked at all: a warm container, a daily
 * character budget, and a take that is long enough for the text.
 */

import { modalCloneBatchRowsForTransport } from "@/lib/tts/providers/modal-clone-transport";

/** Product narration rate. `CHARS_PER_AUDIO_HOUR` (54_000) is 900 × 60. */
export const CLONE_CHARS_PER_AUDIO_MINUTE = 900;

/**
 * A take shorter than this fraction of the 900-character pace is truncated.
 *
 * 900 characters a minute is about 150 words a minute. A fast read at 200
 * words a minute still lasts about three quarters of that, so it stays above
 * a floor of one half. A frame-cap cutoff that drops a paragraph lands under
 * half. Sections whose expected audio is under {@link CLONE_DURATION_MIN_EXPECTED_S}
 * skip the ratio; the server's `truncated_units` still rejects those.
 */
export const CLONE_DURATION_MIN_RATIO = 0.5;

/** About 120 characters. Shorter lines are headings, not truncated chapters. */
export const CLONE_DURATION_MIN_EXPECTED_S = 8;

export const MODAL_CLONE_TIMEOUT_DEFAULT_MS = 60_000;
export const MODAL_CLONE_TIMEOUT_MIN_MS = 30_000;
export const MODAL_CLONE_TIMEOUT_MAX_MS = 60_000;
export const MODAL_CLONE_READY_TIMEOUT_DEFAULT_MS = 5_000;

/**
 * The action name clone usage is recorded under in `usage_logs`.
 *
 * ## Accounting, not an allowance
 *
 * There is deliberately **no** character allowance on this path. Until
 * 2026-11-07 this module also enforced a per-user and a global daily character
 * cap (`MODAL_S2_USER_DAILY_CHARS` / `MODAL_S2_GLOBAL_DAILY_CHARS`, defaulting
 * to 500,000 and 2,000,000), refusing the GPU pool and routing a clone book to
 * the backup engine once a person had generated their way past it.
 *
 * That cap caused `job 75944dc9`: 492,425 characters had already been used that
 * day, the book needed 17,022 more, so the gate refused it — and the refusal was
 * reported as "Clone provider modal failed", with zero requests in Modal's log,
 * while the five sections that did exist were cached takes from older builds.
 * A product that sells a book should not stop generating books at an
 * undocumented number that resets at midnight UTC.
 *
 * The ledger stays, because cost visibility is real and is not the same thing as
 * a limit: every characters-processed row is still written here so usage can be
 * reported per account and in aggregate. A failure to write it is logged and
 * ignored — accounting must never be able to block generation. Provider-side
 * quota, auth and billing errors still surface as real errors, because those are
 * facts about the account rather than a number this app invented.
 */
export const MODAL_CLONE_USAGE_ACTION = "modal_s2_clone";

/**
 * Which narrator engine a book is committed to.
 *
 * A book must never change narrator halfway through. The choice is made once,
 * stored on the job (`jobs.provider_pin`), and every later section either uses
 * it or fails visibly. Previously a Modal failure fell through to Drama 3 per
 * section, so a slow container could hand someone a book that changes voice at
 * section 12 with no notice.
 *
 * There are exactly two engines, and neither is a substitute for the other:
 *
 *   - `modal` — the self-hosted S2-Pro pool. This is the clone engine.
 *   - `fish`  — the direct Fish API, which is the engine that trained the
 *               reference and can therefore speak it with the real private
 *               model. It is the only *other* engine that is genuinely the
 *               same voice, so a rollback to it is not a narrator change.
 *
 * Drama 3 is gone. It re-cloned the raw sample through a different hosted
 * model, so a take it produced was a neighbour of the customer's voice, not
 * that voice — and on 2026-11-06 one of its takes was stored under an S2
 * preview key and then served as "the S2 preview". A clone now fails visibly
 * rather than being re-dressed as somebody else.
 *
 * `drama3` is still *parsed* so a book already stored under that pin keeps
 * resolving to a real engine instead of becoming unreadable, but nothing new
 * is ever pinned to it.
 */
export type CloneProviderChoice = "modal" | "drama3" | "fish" | "omnivoice";

export const CLONE_PROVIDER_PIN_VALUES: readonly CloneProviderChoice[] = [
  "modal",
  "drama3",
  "fish",
  "omnivoice",
];

/** Pins a new book may be given. `drama3` is legacy-read-only. */
export const WRITABLE_CLONE_PROVIDER_PINS: readonly CloneProviderChoice[] = [
  "modal",
  "fish",
  "omnivoice",
];

export function parseCloneProviderPin(
  raw: unknown
): CloneProviderChoice | null {
  const text = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return (CLONE_PROVIDER_PIN_VALUES as readonly string[]).includes(text)
    ? (text as CloneProviderChoice)
    : null;
}

/**
 * A legacy `drama3` pin resolved to the engine that can actually speak this
 * clone. Drama 3 is never called again, so an old row continues on the real
 * voice instead of a hosted neighbour of it.
 *
 * `fish` is the honest target: the clone was trained by Fish, so its private
 * reference id is what reproduces the voice. Modal is preferred when it is
 * configured, because that is the product engine and it costs nothing extra.
 */
export function resolveLegacyDramaPin(opts: {
  modalConfigured: boolean;
}): CloneProviderChoice {
  return opts.modalConfigured ? "modal" : "fish";
}

/**
 * Shown on a finished book whose sections came from more than one engine.
 * Still reachable: a book created before this change may finish on its
 * original engine while a later retry uses the other.
 */
export const CLONE_PROVIDER_SWITCH_WARNING =
  "Part of this book used the backup narrator while your cloned voice was preparing. Regenerate to hear it in your voice throughout.";

/**
 * Shown when the deferred wait for a warm container ran out.
 *
 * This warning is now only ever attached to a book that finished on **Fish**,
 * the same voice, after the S2 pool could not start. Nothing is substituted.
 */
export const CLONE_COLD_TIMEOUT_WARNING =
  "Your cloned voice took too long to start on the fast engine, so the rest of this book was made with the same voice on the backup engine.";

/**
 * Shown when the clone engine answered with a hard fault for the whole defer
 * window. Distinct from {@link CLONE_COLD_TIMEOUT_WARNING}: nothing was cold,
 * the provider was broken, and saying so is what makes the next incident
 * diagnosable from the job row alone.
 */
export const CLONE_PROVIDER_FAULT_WARNING =
  "The cloned voice service returned an error while this book was being made. The rest of this book was made with the same voice on the backup engine.";

/**
 * The message a book fails with when no engine is left that can speak the
 * clone. Deliberately says what happened and what to do, and never names a
 * substitute voice — there is no substitute.
 */
export const CLONE_ENGINE_UNAVAILABLE_MESSAGE =
  "Your cloned voice is unavailable right now. Nothing was generated, because we will not swap in a different voice. Try again in a few minutes.";

export function resetModalCloneGuardForTests(): void {
  // Nothing to reset: the allowance that used to keep per-job state here is
  // gone. Kept so existing tests that call it keep compiling.
}

export function modalCloneCallTimeoutMs(
  env: NodeJS.ProcessEnv = process.env
): number {
  return clampMs(
    env.MODAL_S2_TIMEOUT_MS,
    MODAL_CLONE_TIMEOUT_DEFAULT_MS,
    MODAL_CLONE_TIMEOUT_MIN_MS,
    MODAL_CLONE_TIMEOUT_MAX_MS
  );
}

export function modalCloneReadyTimeoutMs(
  env: NodeJS.ProcessEnv = process.env
): number {
  return clampMs(env.MODAL_S2_READY_TIMEOUT_MS, MODAL_CLONE_READY_TIMEOUT_DEFAULT_MS, 1_000, 15_000);
}

/** `MODAL_S2_READY=0` skips the probe. The synthesize timeout still applies. */
export function modalCloneReadyProbeEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env.MODAL_S2_READY !== "0";
}

export function cloneTakeIsTruncated(input: {
  text: string;
  durationSeconds: number;
  truncatedUnits?: number;
}): { truncated: boolean; reason?: string } {
  const units = Number(input.truncatedUnits ?? 0);
  if (Number.isFinite(units) && units > 0) {
    return { truncated: true, reason: `truncated_units=${units}` };
  }
  const chars = Math.max(0, input.text?.length ?? 0);
  const expected = (chars / CLONE_CHARS_PER_AUDIO_MINUTE) * 60;
  if (expected < CLONE_DURATION_MIN_EXPECTED_S) return { truncated: false };
  const duration = input.durationSeconds;
  if (!Number.isFinite(duration) || duration <= 0) {
    return { truncated: true, reason: "missing duration" };
  }
  const floor = expected * CLONE_DURATION_MIN_RATIO;
  if (duration < floor) {
    return {
      truncated: true,
      reason: `duration ${duration.toFixed(1)}s is under half of ${expected.toFixed(1)}s at 900 chars/min`,
    };
  }
  return { truncated: false };
}

/**
 * Non-blocking usage accounting for clone characters.
 *
 * Delegates to the shared `logUsage` helper rather than opening its own INSERT,
 * so there is one place that writes the ledger and one place that decides what a
 * failed write means. `logUsage` already never throws.
 *
 * It **never** refuses anything and its return value carries no permission
 * meaning: an unwritable ledger is logged and generation continues, because
 * accounting must not be able to stop a book. (Before 2026-11-07 the
 * corresponding function was the enforcement point, and an unreadable ledger
 * silently blocked every clone section.)
 */
export async function recordModalCloneUsage(
  userId: string,
  chars: number
): Promise<void> {
  if (chars <= 0) return;
  const { logUsage } = await import("@/lib/turso/jobs");
  await logUsage({
    userId,
    action: MODAL_CLONE_USAGE_ACTION,
    charsProcessed: Math.floor(chars),
  });
}

function clampMs(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  const n = Number(raw);
  const chosen = Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
  return Math.min(max, Math.max(min, chosen));
}

// ── lanes, cold start, and deferral ────────────────────────────────────────

/**
 * Shared slot cap across workers, not the number of GPUs one book opens.
 *
 * A book wave sends one call. This cap stays at 4 so a second worker blocks
 * on the slot instead of posting without a limit. The class is
 * `@modal.concurrent(max_inputs=2)`: a second render waits on the GPU
 * thread, and a web handler answers 429 immediately. A 429 `lane_busy`
 * body is still busy, not cold. Do not raise the autoscaler to match
 * this number. `min_containers` stays 0.
 */
export const MODAL_CLONE_LANES_DEFAULT = 4;
export const MODAL_CLONE_LANES_MAX = 8;

export function modalCloneLanes(env: NodeJS.ProcessEnv = process.env): number {
  return clampInt(env.MODAL_S2_SECTION_CONCURRENCY, MODAL_CLONE_LANES_DEFAULT, 1, MODAL_CLONE_LANES_MAX);
}

/** Sections per HTTP call. One lane carries this many rows of one decode batch. */
export const MODAL_CLONE_BATCH_DEFAULT = 24;
export const MODAL_CLONE_BATCH_MAX = 32;

/**
 * Rows one call may carry.
 *
 * An explicit `MODAL_S2_BATCH_SIZE` wins. Without it the width follows what the
 * container has actually proven: 32 only once `/ready` reports an `r2`
 * transport **and** `max_batch_items >= 32`, and 24 otherwise. That is what lets
 * the worker deploy before the Modal app: a worker that planned 32 rows against
 * the live v9 container would get `422 batch_too_large` on every full page.
 */
export function modalCloneBatchItems(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MODAL_S2_BATCH_SIZE;
  if (raw !== undefined && String(raw).trim() !== "") {
    return clampInt(raw, MODAL_CLONE_BATCH_DEFAULT, 1, MODAL_CLONE_BATCH_MAX);
  }
  return Math.min(
    MODAL_CLONE_BATCH_MAX,
    modalCloneBatchRowsForTransport(env)
  );
}

/**
 * Pack rows from more than one book into one `synthesize_batch`.
 *
 * Off. The deployed container takes one `reference_audio_base64` for the
 * whole call and applies it to every row (`s2_clone_service.synthesize_batch`,
 * `S2Engine.render`). Per-item references need that container redeployed.
 * Turning this on against the current container would speak every row in
 * the top-level voice. The tick does not send a mixed payload either way.
 */
export function modalCloneMixedBookBatchEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return (env.MODAL_S2_MIXED_BOOK_BATCH ?? "").trim() === "1";
}

/**
 * How long one book placement may wait for a cold container.
 *
 * A snapshot restore is about 30–90 s. A compile on an unseen worker variant
 * is 8–16 min, and the HTTP proxy kills that compile at ~542 s, so the book
 * never gets a snapshot out of waiting. The ceiling is under both: a mis-set
 * `MODAL_S2_COLD_WAIT_MS` cannot make a customer book sit through a compile.
 * The compile is finished off this path by `modal run …::cover`.
 */
export const MODAL_CLONE_COLD_WAIT_DEFAULT_MS = 150_000;
export const MODAL_CLONE_COLD_WAIT_MIN_MS = 0;
/** Longest a book may block on one placement. Under an 8 min compile and the ~542 s proxy kill. */
export const MODAL_CLONE_COLD_WAIT_MAX_MS = 180_000;
/** Shortest wall time that means "this call compiled", not "it restored". */
export const MODAL_CLONE_COMPILE_FLOOR_MS = 8 * 60_000;

export function modalCloneColdWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.MODAL_S2_COLD_WAIT_MS ?? "").trim();
  if (!raw) return MODAL_CLONE_COLD_WAIT_DEFAULT_MS;
  const n = Number(raw);
  if (!Number.isFinite(n)) return MODAL_CLONE_COLD_WAIT_DEFAULT_MS;
  return Math.max(
    MODAL_CLONE_COLD_WAIT_MIN_MS,
    Math.min(MODAL_CLONE_COLD_WAIT_MAX_MS, Math.floor(n))
  );
}

/**
 * How long a job waits out a cold pool before it is allowed to fall back.
 *
 * The book is asynchronous: nothing in the browser is holding a request open,
 * so the right answer to "no warm container yet" is to come back later, not to
 * quietly switch narrators. `MODAL_S2_DEFER_MS=0` disables waiting and gives
 * the old fail-fast behaviour back for a rollback.
 */
export const MODAL_CLONE_DEFER_DEFAULT_MS = 25 * 60_000;
export const MODAL_CLONE_DEFER_MAX_MS = 6 * 60 * 60_000;

/**
 * How long the **first-light** call waits for a restore.
 *
 * A book's normal placement may wait the full `MODAL_S2_COLD_WAIT_MS` (150 s),
 * because a book that parks simply resumes later. The call that delivers
 * section 0 is different: its wait is wall clock the person is sitting in
 * front of, and a placement that is *compiling* will not answer inside any
 * budget a book may use (#237). Giving up earlier loses nothing — the retry
 * wave tries the placement again, and the off-path RPC finishes the compile.
 * Production `max_containers` stays 1, so that retry queues on the same GPU
 * and does not open a second one. It turns "stuck behind a 150 s compile
 * wait" into a retry in 75 s.
 *
 * Default 75 s: a measured restore is ~57 s, so this still covers a real
 * restore with ~18 s of margin, and it is half the normal budget so a bad
 * placement is abandoned twice as fast. The 2026-11-11 smoke's whole cold
 * call was 57 s for 673 characters. A 1,500-character opening plans to
 * about 75 s. The armed wait grows with that work, so the call still fits.
 * `MODAL_S2_FIRST_LIGHT_WAIT_MS=0`
 * falls back to the full cold wait.
 */
export const MODAL_CLONE_FIRST_LIGHT_WAIT_DEFAULT_MS = 75_000;

/**
 * Extra time a call needs beyond narration: reference encode, prompt
 * preparation, and codec decode of the finished rows.
 *
 * Measured on `job 7e4a8b48`: 28.3s of execution for 15.9s of generation on a
 * single 2-unit row, i.e. ~12s of preparation. A lane that carries more rows
 * pays it once per call, not per row, so it is a constant, not a multiplier.
 */
export const MODAL_CLONE_CALL_PREP_MS = 20_000;

/**
 * Modal's web proxy drops a request at about this. A book call must finish
 * inside it; a compile is not a book call and is not waited on here.
 */
export const MODAL_CLONE_PROXY_KILL_MS = 542_000;

/** Left under the proxy kill for MP3 encode and the JSON body. */
export const MODAL_CLONE_PROXY_MARGIN_MS = 60_000;

/**
 * HTTP wait for a batch whose container has already answered this process.
 *
 * Longer than the cold placement ceiling (`MODAL_CLONE_COLD_WAIT_MAX_MS`),
 * because that ceiling exists so a cold call cannot sit through a compile.
 * A warm call is not compiling. 400s is still ~140s under the proxy kill.
 */
export const MODAL_CLONE_WARM_WAIT_DEFAULT_MS = 400_000;

/**
 * Idle time after the last synthesize before Modal releases the H100.
 *
 * Applied with `Function.update_autoscaler(scaledown_window=…)`. It is not
 * the decorator default, and it does not take effect until an operator runs
 * `scripts/s2/set-live-autoscaler.py`. The worker posts the next batch as
 * soon as the previous one returns, so a mid-book gap stays under this
 * window. 15s is the idle tail after the last call (~$0.016 at $3.95/h),
 * down from 45s. A gap longer than 15s costs one restore and a cold-sized
 * call. This constant does not change a deployed container. Restart the
 * worker before lowering the live window.
 */
export const MODAL_CLONE_SCALEDOWN_TARGET_S = 15;

/**
 * How long after a successful call this process still treats that book's
 * H100 as restored.
 *
 * Five seconds under {@link MODAL_CLONE_SCALEDOWN_TARGET_S} so a batch is
 * not planned after the container can already be gone. Raise
 * `MODAL_S2_WARM_HOLD_MS` only when the live scaledown is longer, and keep
 * it shorter than that window. Restart the worker before lowering the live
 * window.
 */
export const MODAL_CLONE_WARM_HOLD_DEFAULT_MS =
  (MODAL_CLONE_SCALEDOWN_TARGET_S - 5) * 1000;

/**
 * What happens when a clone book settles. The GPU lease row is already
 * released by the tick. The container itself goes away when it has had no
 * input for `scaledown_window`. This process does not spawn a cover to
 * "let it go", and it does not release a container another book still holds.
 */
export function cloneIdleScaledown(input: {
  bookSettled: boolean;
  otherLiveGpuLeases: number;
}): {
  releaseContainer: boolean;
  spawn: false;
  mechanism: "scaledown_window";
  scaledownSeconds: number;
} {
  return {
    releaseContainer: input.bookSettled && input.otherLiveGpuLeases <= 0,
    spawn: false,
    mechanism: "scaledown_window",
    scaledownSeconds: MODAL_CLONE_SCALEDOWN_TARGET_S,
  };
}

export function modalCloneWarmWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  const ceiling = MODAL_CLONE_PROXY_KILL_MS - MODAL_CLONE_PROXY_MARGIN_MS;
  const raw = Number(env.MODAL_S2_WARM_WAIT_MS);
  const chosen =
    Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : MODAL_CLONE_WARM_WAIT_DEFAULT_MS;
  return Math.min(ceiling, Math.max(30_000, chosen));
}

export function modalCloneWarmHoldMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.MODAL_S2_WARM_HOLD_MS);
  const chosen =
    Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : MODAL_CLONE_WARM_HOLD_DEFAULT_MS;
  return Math.min(30 * 60_000, Math.max(0, chosen));
}

export function modalCloneFirstLightWaitMs(
  env: NodeJS.ProcessEnv = process.env
): number {
  const raw = (env.MODAL_S2_FIRST_LIGHT_WAIT_MS ?? "").trim();
  if (!raw) return MODAL_CLONE_FIRST_LIGHT_WAIT_DEFAULT_MS;
  const n = Number(raw);
  if (!Number.isFinite(n)) return MODAL_CLONE_FIRST_LIGHT_WAIT_DEFAULT_MS;
  if (n <= 0) return modalCloneColdWaitMs(env);
  // Never longer than a normal placement: this budget exists to be shorter.
  return Math.min(modalCloneColdWaitMs(env), Math.floor(n));
}

/**
 * How long the HTTP client keeps the original first-light POST.
 *
 * The pack abort stays the short first-light wait, so a 7,700-character
 * opening is still not planned. This budget is only the wait on a call
 * that already fits that abort. Modal can take minutes to place an H100;
 * abandoning the POST at ~92s leaves the container with nothing to render.
 * Default 6 minutes. Clamped under the proxy kill, and never shorter than
 * the pack abort, so generation of a legal opening is not cut.
 */
export const MODAL_CLONE_PLACEMENT_BUDGET_DEFAULT_MS = 360_000;

/**
 * Book-path HTTP wait for a first-light call whose container has not started.
 *
 * The warm page and the cover RPC keep the long clocks. A customer call that
 * is still compiling must not sit until the 6 minute placement budget and
 * then start another GPU. 180s is the top of the 120–180s book window.
 */
export const MODAL_CLONE_BOOK_CALL_TIMEOUT_DEFAULT_MS = 180_000;
export const MODAL_CLONE_BOOK_CALL_TIMEOUT_MIN_MS = 120_000;
export const MODAL_CLONE_BOOK_CALL_TIMEOUT_MAX_MS = 180_000;

export function modalCloneBookCallTimeoutMs(
  env: NodeJS.ProcessEnv = process.env
): number {
  const raw = Number((env.MODAL_S2_BOOK_CALL_TIMEOUT_MS ?? "").trim());
  const chosen =
    Number.isFinite(raw) && raw > 0
      ? Math.floor(raw)
      : MODAL_CLONE_BOOK_CALL_TIMEOUT_DEFAULT_MS;
  return Math.min(
    MODAL_CLONE_BOOK_CALL_TIMEOUT_MAX_MS,
    Math.max(MODAL_CLONE_BOOK_CALL_TIMEOUT_MIN_MS, chosen)
  );
}

export function modalCloneProxyCeilingMs(): number {
  return MODAL_CLONE_PROXY_KILL_MS - MODAL_CLONE_PROXY_MARGIN_MS;
}

export function modalClonePlacementBudgetMs(
  env: NodeJS.ProcessEnv = process.env
): number {
  const ceiling = modalCloneProxyCeilingMs();
  const raw = Number((env.MODAL_S2_PLACEMENT_BUDGET_MS ?? "").trim());
  const chosen =
    Number.isFinite(raw) && raw > 0
      ? Math.floor(raw)
      : MODAL_CLONE_PLACEMENT_BUDGET_DEFAULT_MS;
  const floor = modalCloneFirstLightWaitMs(env);
  return Math.min(ceiling, Math.max(floor, chosen));
}

/**
 * HTTP wait for an already-legal first-light call.
 * Packing still uses {@link modalCloneArmedWaitMs}.
 */
export function modalCloneFirstLightHttpWaitMs(
  armedMs: number,
  env: NodeJS.ProcessEnv = process.env
): number {
  const armed = Number.isFinite(armedMs) && armedMs > 0 ? armedMs : 0;
  return Math.min(
    modalCloneProxyCeilingMs(),
    Math.max(armed, modalClonePlacementBudgetMs(env))
  );
}

export function modalCloneDeferMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.MODAL_S2_DEFER_MS ?? "").trim();
  if (!raw) return MODAL_CLONE_DEFER_DEFAULT_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return MODAL_CLONE_DEFER_DEFAULT_MS;
  return Math.min(MODAL_CLONE_DEFER_MAX_MS, Math.floor(n));
}

/**
 * Backoff between attempts to reach a pool that has no warm container. Starts
 * short because a restore finishes in about a minute; the ceiling keeps a
 * genuinely down endpoint from being hammered for the whole defer window.
 */
export const MODAL_CLONE_RETRY_BASE_MS = 15_000;
export const MODAL_CLONE_RETRY_MAX_MS = 120_000;

/**
 * Render section 0 alone before opening the rest of the fan-out.
 *
 * Default on. Nothing is playable until section 0 is, so a fan-out that opens
 * every lane at once on a scaled-to-zero pool makes the person wait for the
 * whole wave (and pays several cold restores) before they can hear anything.
 * `MODAL_S2_FIRST_LIGHT=0` restores the older all-lanes-at-once wave, which is
 * faster to a *finished* book and slower to the first second of audio.
 */
export function modalCloneFirstLightEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const raw = (env.MODAL_S2_FIRST_LIGHT ?? "").trim().toLowerCase();
  return !["0", "false", "off", "no"].includes(raw);
}

export function modalCloneRetryDelayMs(attempt: number): number {
  const n = Math.max(1, Math.floor(attempt));
  return Math.min(MODAL_CLONE_RETRY_MAX_MS, MODAL_CLONE_RETRY_BASE_MS * 2 ** (n - 1));
}

function clampInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  const n = Number(raw);
  const chosen = Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
  return Math.min(max, Math.max(min, chosen));
}

