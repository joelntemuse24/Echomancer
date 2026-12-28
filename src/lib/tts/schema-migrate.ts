/**
 * Runtime schema guard.
 *
 * Echomancer has no separate migrator service: every request path that touches
 * the database calls {@link ensureTtsJobColumns} first, which creates missing
 * tables and adds missing columns. Column adds stay additive and idempotent.
 * The one exception is a jobs-table rebuild when an existing `status` CHECK
 * rejects `waiting` or `cancelled`: SQLite cannot alter a CHECK, so the
 * migrator copies every row into a new table and renames it. That copy runs
 * inside a write transaction and does not drop rows.
 *
 * `migrate-turso.sql` is the same schema expressed for a fresh database.
 * `users` is additive: `CREATE TABLE IF NOT EXISTS` plus `ALTER TABLE ADD
 * COLUMN` for a table that already existed without `google_sub` (Auth.js-shaped
 * leftovers). `clone_uploads` is the pending-ownership row for a voice-clone
 * sample PUT to `clones/<id>/â€¦`.
 */

import { backfillTakehomeCreateKeys } from "@/lib/jobs/takehome-identity";
import { isTursoQuotaError, TURSO_QUOTA_BACKOFF_MS } from "@/lib/transient-error";
import { execute, executeBatch, query, queryOne } from "@/lib/turso";

let migrated = false;
/** While Turso is BLOCKED, do not issue another schema round trip. */
let schemaRetryNotBefore = 0;
let schemaInflight: Promise<"hot" | "migrated"> | null = null;
/** How many times this process actually talked to the database for schema. */
let schemaDbPasses = 0;

const JOB_COLUMNS: { name: string; def: string }[] = [
  { name: "generation_mode", def: "TEXT DEFAULT 'stock'" },
  { name: "job_kind", def: "TEXT DEFAULT 'takehome'" },
  { name: "tts_provider", def: "TEXT" },
  { name: "provider_voice_id", def: "TEXT" },
  { name: "catalog_voice_id", def: "TEXT" },
  { name: "tts_options", def: "TEXT" },
  { name: "stream_cursor", def: "INTEGER DEFAULT 0" },
  { name: "stream_chars_used", def: "INTEGER DEFAULT 0" },
  { name: "stream_max_chars", def: "INTEGER" },
  { name: "segments_json", def: "TEXT" },
  { name: "next_section_index", def: "INTEGER DEFAULT 0" },
  { name: "char_count", def: "INTEGER DEFAULT 0" },
  { name: "parent_job_id", def: "TEXT" },
  { name: "price_estimate_eur", def: "REAL" },
  { name: "processing_started_at", def: "INTEGER" },
  { name: "processing_lease_token", def: "TEXT" },
  { name: "lease_expires_at", def: "INTEGER" },
  { name: "total_sections", def: "INTEGER" },
  { name: "current_section", def: "INTEGER" },
  { name: "audio_storage_path", def: "TEXT" },
  { name: "error_message", def: "TEXT" },
  { name: "warning", def: "TEXT" },
  { name: "deleted_at", def: "INTEGER" },
  { name: "duration_seconds", def: "INTEGER" },
  { name: "generation_started_at", def: "INTEGER" },
  { name: "generation_baseline_sections", def: "INTEGER" },
  { name: "first_section_at", def: "INTEGER" },
  { name: "last_section_at", def: "INTEGER" },
  // TTFA stage markers (unix seconds). Additive; older rows stay NULL.
  { name: "upload_ready_at", def: "INTEGER" },
  { name: "first_claim_at", def: "INTEGER" },
  { name: "first_synth_done_at", def: "INTEGER" },
  { name: "first_section_published_at", def: "INTEGER" },
  { name: "download_ready_at", def: "INTEGER" },
  { name: "stream_timeline_json", def: "TEXT" },
  // Clone engine this book is committed to (`omnivoice` | `fish`). Written once,
  // so a later section cannot change the narrator. `modal` and `drama3` are
  // legacy values: `drama3` is re-pinned to Fish, and an unfinished `modal`
  // book is stopped rather than spoken on another engine.
  { name: "provider_pin", def: "TEXT" },
  // Unix time this book started waiting for a cold clone GPU. Null when it is
  // not waiting. OmniVoice uses this clock for its cold retry budget.
  { name: "clone_wait_started_at", def: "INTEGER" },
  // Unix time before which the drain must not claim this book. Set when
  // the book is waiting on CPU or a full provider cap so the same row
  // does not spin and hold the only orchestrator slot.
  { name: "sched_not_before", def: "INTEGER" },
  { name: "library_folder_id", def: "TEXT" },
  // Bumped when the book is deleted or its owner changes, so a playback
  // grant signed for the previous value stops on the next storage read.
  { name: "playback_nonce", def: "INTEGER DEFAULT 0" },
  // Studio chapter/speaker assignment. Per-section overrides live in
  // `job_sections`, not in `segments_json`.
  { name: "studio_json", def: "TEXT" },
];

const CREATE_JOBS_SQL = `
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL DEFAULT 'anonymous',
  book_title TEXT NOT NULL DEFAULT 'Untitled',
  voice_name TEXT DEFAULT 'Narrator',
  pdf_storage_path TEXT NOT NULL,
  audio_storage_path TEXT,
  status TEXT DEFAULT 'queued'
    CHECK (status IN ('queued', 'processing', 'ready', 'failed', 'cancelled', 'waiting')),
  progress INTEGER DEFAULT 0,
  current_section INTEGER DEFAULT 0,
  total_sections INTEGER DEFAULT 0,
  duration_seconds INTEGER,
  error_message TEXT,
  deleted_at INTEGER,
  created_at INTEGER DEFAULT (unixepoch()),
  updated_at INTEGER DEFAULT (unixepoch()),
  generation_mode TEXT DEFAULT 'stock',
  job_kind TEXT DEFAULT 'takehome',
  tts_provider TEXT,
  provider_voice_id TEXT,
  catalog_voice_id TEXT,
  tts_options TEXT,
  stream_cursor INTEGER DEFAULT 0,
  stream_chars_used INTEGER DEFAULT 0,
  stream_max_chars INTEGER,
  segments_json TEXT,
  next_section_index INTEGER DEFAULT 0,
  char_count INTEGER DEFAULT 0,
  parent_job_id TEXT,
  price_estimate_eur REAL,
  processing_started_at INTEGER,
  processing_lease_token TEXT,
  lease_expires_at INTEGER,
  generation_started_at INTEGER,
  generation_baseline_sections INTEGER,
  first_section_at INTEGER,
  last_section_at INTEGER,
  upload_ready_at INTEGER,
  first_claim_at INTEGER,
  first_synth_done_at INTEGER,
  first_section_published_at INTEGER,
  download_ready_at INTEGER,
  stream_timeline_json TEXT,
  provider_pin TEXT,
  clone_wait_started_at INTEGER,
  sched_not_before INTEGER,
  library_folder_id TEXT,
  playback_nonce INTEGER DEFAULT 0
)`;

/**
 * Ownership record for an uploaded document. Job creation refuses any
 * `pdfStoragePath` that does not appear here for the calling session, which is
 * what stops one visitor from narrating (and being billed for) another
 * visitor's upload.
 */
const CREATE_UPLOADS_SQL = `
CREATE TABLE IF NOT EXISTS uploads (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  storage_path TEXT NOT NULL,
  source_path TEXT,
  file_name TEXT,
  format TEXT,
  byte_size INTEGER DEFAULT 0,
  char_count INTEGER DEFAULT 0,
  created_at INTEGER DEFAULT (unixepoch()),
  status TEXT DEFAULT 'ready',
  error_message TEXT,
  content_type TEXT,
  extract_started_at INTEGER,
  extract_host TEXT,
  extract_attempts INTEGER DEFAULT 0,
  extract_accepted_at INTEGER
)`;

const UPLOAD_COLUMNS: { name: string; def: string }[] = [
  { name: "status", def: "TEXT DEFAULT 'ready'" },
  { name: "error_message", def: "TEXT" },
  { name: "content_type", def: "TEXT" },
  { name: "extract_started_at", def: "INTEGER" },
  { name: "extract_host", def: "TEXT" },
  { name: "extract_attempts", def: "INTEGER DEFAULT 0" },
  { name: "extract_accepted_at", def: "INTEGER" },
];

const CREATE_USAGE_LOGS_SQL = `
CREATE TABLE IF NOT EXISTS usage_logs (
  id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  user_id TEXT NOT NULL DEFAULT 'anonymous',
  action TEXT NOT NULL,
  chars_processed INTEGER DEFAULT 0,
  duration_seconds INTEGER,
  created_at INTEGER DEFAULT (unixepoch()),
  month_key TEXT,
  job_id TEXT
)`;

const USAGE_COLUMNS: { name: string; def: string }[] = [
  { name: "month_key", def: "TEXT" },
  { name: "job_id", def: "TEXT" },
];

/**
 * Per-session Fish Audio voice clones. `fish_voice_id` is the Fish
 * `reference_id` used at synthesis time via the direct Fish adapter.
 */
const CREATE_CLONED_VOICES_SQL = `
CREATE TABLE IF NOT EXISTS cloned_voices (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  fish_voice_id TEXT NOT NULL,
  title TEXT NOT NULL,
  sample_storage_path TEXT,
  state TEXT NOT NULL DEFAULT 'trained',
  model TEXT NOT NULL DEFAULT 's2.1-pro-free',
  accent TEXT NOT NULL DEFAULT 'american',
  source_kind TEXT,
  source_url TEXT,
  source_start_sec REAL,
  source_end_sec REAL,
  source_consented_at INTEGER,
  reference_transcript TEXT,
  preview_bake_attempts INTEGER NOT NULL DEFAULT 0,
  preview_bake_not_before INTEGER,
  preview_bake_terminal INTEGER NOT NULL DEFAULT 0,
  preview_bake_running_until INTEGER,
  preview_storage_path TEXT,
  preview_probed_at INTEGER,
  omnivoice_ref_path TEXT,
  omnivoice_ref_transcript TEXT,
  omnivoice_pace REAL,
  omnivoice_ref_sample_path TEXT,
  omnivoice_ref_source_transcript TEXT,
  created_at INTEGER DEFAULT (unixepoch()),
  deleted_at INTEGER
)`;

/**
 * Additive columns for a pre-existing `cloned_voices` table.
 * `accent` is the catalog label (american / british / australian / irish).
 * Existing rows pick up DEFAULT 'american' so current clones stay American
 * until an owner PATCH or a direct UPDATE sets another accent.
 */
const CLONED_VOICE_COLUMNS: { name: string; def: string }[] = [
  { name: "accent", def: "TEXT NOT NULL DEFAULT 'american'" },
  { name: "source_kind", def: "TEXT" },
  { name: "source_url", def: "TEXT" },
  { name: "source_start_sec", def: "REAL" },
  { name: "source_end_sec", def: "REAL" },
  { name: "source_consented_at", def: "INTEGER" },
  // Spoken text of the reference clip. OmniVoice needs it, and passing it
  // saves a transcription per cold call. Null rows are transcribed on demand.
  { name: "reference_transcript", def: "TEXT" },
  // Preview bake ledger. One Fish render per user action. `terminal` stops
  // Play from enqueueing again; `not_before` is the backoff before Retry.
  { name: "preview_bake_attempts", def: "INTEGER NOT NULL DEFAULT 0" },
  { name: "preview_bake_not_before", def: "INTEGER" },
  { name: "preview_bake_terminal", def: "INTEGER NOT NULL DEFAULT 0" },
  { name: "preview_bake_running_until", def: "INTEGER" },
  // Key of a stored clone preview, or '' after a miss. Null means not looked up.
  // preview_probed_at is the miss clock so a later bake is found again.
  { name: "preview_storage_path", def: "TEXT" },
  { name: "preview_probed_at", def: "INTEGER" },
  // Stored OmniVoice reference. Rebuilt when the sample path or the
  // source transcript no longer matches, or when its pace has not been
  // stored yet. The transcript is the words inside the cut. The pace is the
  // clip against its whole sample, from the model's own duration estimator;
  // 1 when the clip is the whole sample. A clone stored before it, with the
  // old wpm columns, has no pace and rebuilds on its next use.
  { name: "omnivoice_ref_path", def: "TEXT" },
  { name: "omnivoice_ref_transcript", def: "TEXT" },
  { name: "omnivoice_pace", def: "REAL" },
  { name: "omnivoice_ref_sample_path", def: "TEXT" },
  { name: "omnivoice_ref_source_transcript", def: "TEXT" },
];

/**
 * Pending clone-sample PUT. The browser uploads to R2; complete reads the
 * object and inserts `cloned_voices`. Same id as the eventual clone row.
 */
const CREATE_CLONE_UPLOADS_SQL = `
CREATE TABLE IF NOT EXISTS clone_uploads (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  sample_storage_path TEXT NOT NULL,
  file_name TEXT,
  content_type TEXT,
  byte_size INTEGER DEFAULT 0,
  status TEXT DEFAULT 'pending',
  error_message TEXT,
  cloned_voice_id TEXT,
  created_at INTEGER DEFAULT (unixepoch())
)`;

/**
 * Best-effort live Fish inflight leases so take-home can leave a concurrency
 * slot for Live Listen / Live Stream on the same FISH_API_KEY.
 */
const CREATE_FISH_INFLIGHT_SQL = `
CREATE TABLE IF NOT EXISTS fish_inflight (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  expires_at INTEGER NOT NULL
)`;

/**
 * Durable Google accounts. `id` is our `user_*` â€” never the Google `sub`.
 * Additive and idempotent; existing `jobs.user_id` values stay valid.
 */
const CREATE_USERS_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  google_sub TEXT NOT NULL UNIQUE,
  email TEXT,
  name TEXT,
  image TEXT,
  created_at INTEGER DEFAULT (unixepoch())
)`;

/**
 * Single-use email sign-in links. Only the SHA-256 of the token is stored, so a
 * database read cannot be replayed as a login.
 */
const CREATE_EMAIL_LOGIN_TOKENS_SQL = `
CREATE TABLE IF NOT EXISTS email_login_tokens (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at INTEGER DEFAULT (unixepoch())
)`;

/**
 * Shared YouTube search hits. In-memory maps reset on every Vercel isolate, so
 * a repeated query would otherwise call search.list again (100 quota units).
 */
const CREATE_YOUTUBE_SEARCH_CACHE_SQL = `
CREATE TABLE IF NOT EXISTS youtube_search_cache (
  query_key TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  expires_at INTEGER NOT NULL
)`;

/** Proxied YouTube section clips. One worker claims a queued row at a time. */
const CREATE_YOUTUBE_CLIPS_SQL = `
CREATE TABLE IF NOT EXISTS youtube_clips (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  video_id TEXT NOT NULL,
  start_seconds REAL NOT NULL,
  length_seconds REAL NOT NULL,
  status TEXT NOT NULL,
  error_code TEXT,
  bytes_proxy INTEGER NOT NULL DEFAULT 0,
  apify_run_id TEXT,
  apify_usd REAL NOT NULL DEFAULT 0,
  r2_key TEXT,
  consent_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  finished_at INTEGER,
  phase TEXT,
  title TEXT
)`;

/** Quiet progress on a clip the worker is already running; source length picks the Apify actor. */
const CLIP_COLUMNS: { name: string; def: string }[] = [
  { name: "phase", def: "TEXT" },
  { name: "video_seconds", def: "REAL" },
  { name: "title", def: "TEXT" },
  { name: "lease_token", def: "TEXT" },
  { name: "lease_expires_at", def: "INTEGER" },
  { name: "create_started_at", def: "INTEGER" },
  { name: "quality_json", def: "TEXT" },
  { name: "accept_quality_risk", def: "INTEGER NOT NULL DEFAULT 0" },
];

/**
 * Additive columns for a pre-existing `users` table.
 * CREATE_USERS_SQL uses `google_sub TEXT NOT NULL UNIQUE` and
 * `created_at INTEGER DEFAULT (unixepoch())`. SQLite forbids UNIQUE,
 * NOT NULL-without-default, and non-constant defaults on ADD COLUMN, so
 * ALTER uses nullable TEXT / bare INTEGER. Uniqueness is idx_users_google_sub.
 */
const USER_COLUMNS: { name: string; def: string }[] = [
  { name: "google_sub", def: "TEXT" },
  { name: "email", def: "TEXT" },
  { name: "name", def: "TEXT" },
  { name: "image", def: "TEXT" },
  { name: "created_at", def: "INTEGER" },
  { name: "email_verified", def: "INTEGER" },
];

const CPU_TASK_COLUMNS: { name: string; def: string }[] = [
  { name: "placed_at", def: "INTEGER" },
  { name: "started_at", def: "INTEGER" },
  { name: "finished_at", def: "INTEGER" },
  { name: "deadline_at", def: "INTEGER" },
];

async function addMissingColumns(
  table:
    | "jobs"
    | "uploads"
    | "users"
    | "cloned_voices"
    | "youtube_clips"
    | "cpu_tasks"
    | "usage_logs",
  columns: { name: string; def: string }[]
): Promise<boolean> {
  const existingCols = await queryOne<{ cols: string }>(
    `SELECT GROUP_CONCAT(name) as cols FROM pragma_table_info('${table}')`
  );
  const existingSet = new Set(
    (existingCols?.cols || "").split(",").map((s) => s.trim())
  );

  let allOk = true;
  for (const col of columns) {
    if (existingSet.has(col.name)) continue;
    try {
      await execute(`ALTER TABLE ${table} ADD COLUMN ${col.name} ${col.def}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Concurrent requests race on the same ALTER; a duplicate is success.
      if (!/duplicate column/i.test(msg)) {
        allOk = false;
        console.error(`[schema-migrate] ALTER ${table}.${col.name} failed:`, msg);
      }
    }
  }
  return allOk;
}

const INDEXES = [
  `CREATE INDEX IF NOT EXISTS idx_jobs_user_id ON jobs (user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs (status)`,
  `CREATE INDEX IF NOT EXISTS idx_jobs_created_at ON jobs (created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_jobs_user_created ON jobs (user_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_jobs_user_folder_created ON jobs (user_id, library_folder_id, deleted_at, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_jobs_pdf_path ON jobs (pdf_storage_path)`,
  `CREATE INDEX IF NOT EXISTS idx_uploads_user_id ON uploads (user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_uploads_storage_path ON uploads (storage_path)`,
  `CREATE INDEX IF NOT EXISTS idx_uploads_status ON uploads (status)`,
  `CREATE INDEX IF NOT EXISTS idx_usage_logs_user_id ON usage_logs (user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_usage_logs_month ON usage_logs (user_id, month_key)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_logs_job_action ON usage_logs (job_id, action)`,
  `CREATE INDEX IF NOT EXISTS idx_cloned_voices_user_id ON cloned_voices (user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_cloned_voices_user_created ON cloned_voices (user_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_clone_uploads_user_id ON clone_uploads (user_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub ON users (google_sub)`,
  `CREATE INDEX IF NOT EXISTS idx_users_email ON users (email)`,
  `CREATE INDEX IF NOT EXISTS idx_email_login_tokens_expires ON email_login_tokens (expires_at)`,
  `CREATE INDEX IF NOT EXISTS idx_youtube_clips_queue ON youtube_clips (status, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_youtube_clips_user_day ON youtube_clips (user_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_jobs_takehome_queue ON jobs (job_kind, status, updated_at)`,
  `CREATE INDEX IF NOT EXISTS idx_cpu_tasks_status ON cpu_tasks (status, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_cpu_tasks_job ON cpu_tasks (job_id, status)`,
  `CREATE INDEX IF NOT EXISTS idx_cpu_tasks_lease ON cpu_tasks (status, lease_expires_at)`,
  `CREATE INDEX IF NOT EXISTS idx_jobs_takehome_due ON jobs (job_kind, status, sched_not_before)`,
  `CREATE INDEX IF NOT EXISTS idx_jobs_takehome_active ON jobs (job_kind, status, lease_expires_at)`,
  `CREATE INDEX IF NOT EXISTS idx_bookmarks_user_job ON bookmarks (user_id, job_id, section_index, position_seconds)`,
  `CREATE INDEX IF NOT EXISTS idx_users_email_lower ON users (lower(email), email_verified, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_remote_calls_started ON remote_calls (started_at, flight_key)`,
  `CREATE INDEX IF NOT EXISTS idx_remote_calls_outcome_started ON remote_calls (outcome, started_at)`,
  `CREATE INDEX IF NOT EXISTS idx_remote_calls_ended ON remote_calls (ended_at)`,
  `CREATE INDEX IF NOT EXISTS idx_remote_calls_flight_end ON remote_calls (flight_key, ended_at)`,
  `CREATE INDEX IF NOT EXISTS idx_remote_calls_flight_outcome_end ON remote_calls (flight_key, outcome, ended_at)`,
  `CREATE INDEX IF NOT EXISTS idx_remote_calls_open ON remote_calls (outcome, started_at) WHERE ended_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_remote_calls_open_flight ON remote_calls (flight_key) WHERE ended_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_remote_calls_open_job_section ON remote_calls (job_id, section_key) WHERE ended_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_remote_calls_live ON remote_calls (outcome, started_at) WHERE outcome IN ('still_live', 'submit_unconfirmed')`,
  `CREATE INDEX IF NOT EXISTS idx_remote_calls_closed_started ON remote_calls (ended_at) WHERE ended_at IS NOT NULL AND outcome = 'started'`,
  `CREATE INDEX IF NOT EXISTS idx_remote_calls_joined_open ON remote_calls (started_at) WHERE outcome = 'joined' AND ended_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_youtube_clips_created ON youtube_clips (created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_job_sections_job ON job_sections (job_id, section_index)`,
  `CREATE INDEX IF NOT EXISTS idx_job_section_takes_section ON job_section_takes (job_id, section_index, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_job_section_takes_selected ON job_section_takes (job_id, section_index, selected)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_pronunciation_user_job_phrase ON pronunciation_entries (user_id, job_id, phrase)`,
  `CREATE INDEX IF NOT EXISTS idx_pronunciation_user_job ON pronunciation_entries (user_id, job_id)`,
];

/**
 * `CREATE INDEX IF NOT EXISTS` on every start, including a database that
 * `schemaAlreadyCurrent` already accepts. That check does not look at
 * these indexes, so a production database would otherwise never gain them.
 * A quota error is rethrown so the caller can wait instead of marking
 * the schema hot and skipping the next attempt. Any other index failure
 * returns false so the caller does not mark the schema done and the next
 * pass retries the index.
 */
async function ensureIndexes(): Promise<boolean> {
  try {
    await executeBatch(INDEXES.map((sql) => ({ sql })));
    return true;
  } catch (err) {
    if (isTursoQuotaError(err)) throw err;
    let ok = true;
    for (const sql of INDEXES) {
      try {
        await execute(sql);
      } catch (inner) {
        if (isTursoQuotaError(inner)) throw inner;
        ok = false;
      }
    }
    return ok;
  }
}

/**
 * Last listening position. One row per listener per book. `section_index`
 * is set only when the book clock could not be built yet (a part whose
 * earlier durations are still unknown). New bookmarks leave their own
 * `label` empty; this table is the automatic resume, not a mark.
 */
const CREATE_PLAYBACK_POSITIONS_SQL = `
CREATE TABLE IF NOT EXISTS playback_positions (
  user_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  position_seconds REAL NOT NULL,
  section_index INTEGER,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (user_id, job_id)
)`;

/** Per-section Studio overrides. One row per edited section, not a blob on jobs. */
const CREATE_JOB_SECTIONS_SQL = `
CREATE TABLE IF NOT EXISTS job_sections (
  job_id TEXT NOT NULL,
  section_index INTEGER NOT NULL,
  voice_id TEXT,
  speaker TEXT,
  pre_delay_ms INTEGER NOT NULL DEFAULT 0,
  speed REAL,
  volume_db REAL NOT NULL DEFAULT 0,
  text_override TEXT,
  selected_take_id TEXT,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (job_id, section_index)
)`;

/** Timestamped takes for one section. The selected take is the published audio. */
const CREATE_JOB_SECTION_TAKES_SQL = `
CREATE TABLE IF NOT EXISTS job_section_takes (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  section_index INTEGER NOT NULL,
  storage_key TEXT NOT NULL,
  voice_id TEXT,
  speed REAL,
  volume_db REAL,
  text_hash TEXT,
  text_snapshot TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  selected INTEGER NOT NULL DEFAULT 0
)`;

/**
 * User-wide (`job_id = ''`) and per-book pronunciation. `job_id` is never
 * NULL so the unique index can treat a user-wide phrase as one row.
 */
const CREATE_PRONUNCIATION_ENTRIES_SQL = `
CREATE TABLE IF NOT EXISTS pronunciation_entries (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  job_id TEXT NOT NULL DEFAULT '',
  phrase TEXT NOT NULL,
  spoken TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
)`;

/** Book-level Studio state: detected speakers and the optional music bed. */
const CREATE_JOB_STUDIO_STATE_SQL = `
CREATE TABLE IF NOT EXISTS job_studio_state (
  job_id TEXT PRIMARY KEY,
  speakers_json TEXT,
  dialogue_status TEXT NOT NULL DEFAULT 'pending',
  music_storage_key TEXT,
  music_enabled INTEGER NOT NULL DEFAULT 0,
  music_volume_db REAL NOT NULL DEFAULT -18,
  music_duck_ratio REAL NOT NULL DEFAULT 8,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
)`;

const CREATE_TAKEHOME_CREATE_KEYS_SQL = `
CREATE TABLE IF NOT EXISTS takehome_create_keys (
  idem_key TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  committed INTEGER NOT NULL DEFAULT 0,
  reserved_until INTEGER NOT NULL DEFAULT 0
)`;

const CREATE_MODAL_GPU_LEASES_SQL = `
CREATE TABLE IF NOT EXISTS modal_gpu_leases (
  job_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  owner_token TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
)`;

const CREATE_PROVIDER_SLOTS_SQL = `
CREATE TABLE IF NOT EXISTS provider_slots (
  provider TEXT NOT NULL,
  slot_id INTEGER NOT NULL,
  owner_token TEXT NOT NULL,
  job_id TEXT,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (provider, slot_id)
)`;

const CREATE_TAKEHOME_FAIRNESS_SQL = `
CREATE TABLE IF NOT EXISTS takehome_fairness (
  user_id TEXT PRIMARY KEY,
  last_served_at INTEGER NOT NULL
)`;

const CREATE_PROVIDER_THROTTLE_SQL = `
CREATE TABLE IF NOT EXISTS provider_throttle (
  provider TEXT PRIMARY KEY,
  cap INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
)`;

const CREATE_CAPACITY_WARMS_SQL = `
CREATE TABLE IF NOT EXISTS capacity_warms (
  pool TEXT PRIMARY KEY,
  started_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
)`;

const CREATE_REMOTE_CALLS_SQL = `
CREATE TABLE IF NOT EXISTS remote_calls (
  id TEXT PRIMARY KEY,
  flight_key TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  provider TEXT NOT NULL,
  path TEXT NOT NULL,
  job_id TEXT,
  section_key TEXT,
         call_id TEXT,
         call_tag TEXT,
         status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  outcome TEXT NOT NULL,
  est_cost_usd REAL,
  error TEXT
)`;

const CREATE_REMOTE_BRAKE_SQL = `
CREATE TABLE IF NOT EXISTS remote_brake (
  app TEXT PRIMARY KEY,
  saved_max INTEGER NOT NULL,
  active INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
)`;

const CREATE_LIBRARY_FOLDERS_SQL = `
CREATE TABLE IF NOT EXISTS library_folders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL
)`;

/**
 * One playhead mark per tap, owned by the same user id as the book.
 * `label` is kept for rows already stored. New marks leave it empty:
 * the list shows the book-clock timestamp, not a snippet.
 */
const CREATE_BOOKMARKS_SQL = `
CREATE TABLE IF NOT EXISTS bookmarks (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  position_seconds REAL NOT NULL,
  section_index INTEGER,
  label TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
)`;

const CREATE_CPU_TASKS_SQL = `
CREATE TABLE IF NOT EXISTS cpu_tasks (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  job_id TEXT,
  upload_id TEXT,
  section_index INTEGER,
  status TEXT NOT NULL,
  owner_token TEXT,
  lease_expires_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  input_path TEXT,
  output_path TEXT,
  payload_json TEXT,
  error_message TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  placed_at INTEGER,
  started_at INTEGER,
  finished_at INTEGER,
  deadline_at INTEGER
)`;

const USER_COLUMN_NAMES_SQL = USER_COLUMNS.map((c) => `'${c.name}'`).join(", ");
const CLIP_COLUMN_NAMES_SQL = CLIP_COLUMNS.map((c) => `'${c.name}'`).join(", ");
// Derived from the list, not hand-written: a hardcoded subset let
// `reference_transcript` ship undetected, so a database missing it passed as
// "current" and every cloned-voice query failed with "no such column".
const JOB_COLUMN_NAMES_SQL = JOB_COLUMNS.map((c) => `'${c.name}'`).join(", ");
const CLONE_COLUMN_NAMES_SQL = CLONED_VOICE_COLUMNS.map((c) => `'${c.name}'`).join(
  ", "
);

const SCHEMA_CURRENT_SQL = `
SELECT
  (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN (
    'jobs', 'uploads', 'usage_logs', 'cloned_voices', 'clone_uploads',
    'fish_inflight', 'users', 'email_login_tokens', 'youtube_search_cache',
    'youtube_clips', 'takehome_create_keys', 'provider_slots', 'takehome_fairness',
    'provider_throttle', 'cpu_tasks', 'capacity_warms', 'modal_gpu_leases',
    'remote_calls', 'remote_brake', 'bookmarks', 'playback_positions', 'library_folders',
    'job_sections', 'job_section_takes', 'pronunciation_entries', 'job_studio_state'
  )) AS tables_ok,
  (SELECT COUNT(*) FROM pragma_table_info('jobs') WHERE name IN (${JOB_COLUMN_NAMES_SQL})) AS jobs_col,
  (SELECT COUNT(*) FROM pragma_table_info('uploads') WHERE name IN (
    'extract_started_at', 'extract_host', 'extract_attempts', 'extract_accepted_at'
  )) AS uploads_col,
  (SELECT COUNT(*) FROM pragma_table_info('usage_logs') WHERE name IN (
    'month_key', 'job_id'
  )) AS usage_col,
  (SELECT COUNT(*) FROM pragma_table_info('users') WHERE name IN (${USER_COLUMN_NAMES_SQL})) AS users_col,
  (SELECT COUNT(*) FROM pragma_table_info('cloned_voices')
    WHERE name IN (${CLONE_COLUMN_NAMES_SQL})) AS clones_col,
  (SELECT COUNT(*) FROM pragma_table_info('youtube_clips') WHERE name IN (${CLIP_COLUMN_NAMES_SQL})) AS clips_phase,
  (SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_users_google_sub') AS users_idx,
  (SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_bookmarks_user_job') AS bookmarks_idx
`;

/**
 * A missing CHECK accepts every status. A CHECK that omits `waiting` or
 * `cancelled` is the production table: cancel returns 500, and a parked
 * take-home cannot leave `queued` without a rebuild.
 */
export function jobsStatusCheckAllows(sql: string | null | undefined): boolean {
  if (!sql) return false;
  if (!/CHECK\s*\(/i.test(sql)) return true;
  return sql.includes("'waiting'") && sql.includes("'cancelled'");
}

interface JobsColumnInfo {
  name: string;
  type: string | null;
  nn: number;
  dflt_value: string | number | null;
  pk: number;
}

function quoteJobsIdent(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`[schema-migrate] unexpected jobs column ${name}`);
  }
  return `"${name}"`;
}

function jobsDefaultClause(value: string | number | null): string {
  if (value == null) return "";
  const text = String(value);
  if (/^[-\d.]+$/.test(text) || /^'(?:[^']|'')*'$/.test(text)) {
    return ` DEFAULT ${text}`;
  }
  if (/^\(?unixepoch\(\)\)?$/i.test(text)) return " DEFAULT (unixepoch())";
  if (/^NULL$/i.test(text)) return " DEFAULT NULL";
  throw new Error(`[schema-migrate] unexpected jobs default ${text}`);
}

function jobsColumnDef(col: JobsColumnInfo): string {
  const type = col.type && /^[A-Za-z0-9_ ]+$/.test(col.type) ? col.type : "TEXT";
  const parts = [quoteJobsIdent(col.name), type];
  if (Number(col.pk) === 1) {
    parts.push("PRIMARY KEY");
  } else if (Number(col.nn) === 1) {
    parts.push("NOT NULL");
  }
  if (Number(col.pk) !== 1) parts.push(jobsDefaultClause(col.dflt_value).trim());
  if (col.name === "status") {
    parts.push(
      "CHECK (status IN ('queued', 'processing', 'ready', 'failed', 'cancelled', 'waiting'))"
    );
  }
  return parts.filter(Boolean).join(" ");
}

/**
 * Copy `jobs` onto a table whose status CHECK allows `waiting` and
 * `cancelled`. Rows, column values, and existing indexes are kept.
 */
async function widenJobsStatusCheck(): Promise<void> {
  const current = await queryOne<{ sql: string | null }>(
    `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'jobs'`
  );
  if (jobsStatusCheckAllows(current?.sql)) return;

  const cols = await query<JobsColumnInfo>(
    `SELECT name, type, "notnull" AS nn, dflt_value, pk
     FROM pragma_table_info('jobs') ORDER BY cid`
  );
  if (cols.length === 0) return;
  const primaryKeys = cols.filter((col) => Number(col.pk) > 0);
  if (primaryKeys.length !== 1) {
    throw new Error("[schema-migrate] jobs primary key is not a single column");
  }

  const indexes = await query<{ sql: string | null }>(
    `SELECT sql FROM sqlite_master
     WHERE type = 'index' AND tbl_name = 'jobs' AND sql IS NOT NULL`
  );
  const defs = cols.map((col) => jobsColumnDef(col)).join(",\n  ");
  const names = cols.map((col) => quoteJobsIdent(col.name)).join(", ");
  // One write batch, not client.transaction(): that helper drops the
  // connection, and an in-memory database would come back empty.
  const statements: { sql: string }[] = [
    { sql: `DROP TABLE IF EXISTS jobs_status_rebuild` },
    { sql: `CREATE TABLE jobs_status_rebuild (\n  ${defs}\n)` },
    {
      sql: `INSERT INTO jobs_status_rebuild (${names}) SELECT ${names} FROM jobs`,
    },
    { sql: `DROP TABLE jobs` },
    { sql: `ALTER TABLE jobs_status_rebuild RENAME TO jobs` },
  ];
  for (const index of indexes) {
    if (index.sql) statements.push({ sql: index.sql });
  }
  await executeBatch(statements);
  console.info(
    "[schema-migrate] rebuilt jobs so status allows waiting and cancelled"
  );
}

/**
 * Take-homes still marked `queued` while their file is unread are visible to
 * a claim that only matches queued rows. Move them to `waiting` once that
 * status is legal.
 */
async function parkTakehomesWaitingOnText(): Promise<void> {
  const parked = await execute(
    `UPDATE jobs SET status = 'waiting', updated_at = unixepoch()
     WHERE deleted_at IS NULL
       AND job_kind = 'takehome'
       AND status = 'queued'
       AND pdf_storage_path IN (
         SELECT storage_path FROM uploads
         WHERE status IN ('pending', 'uploaded', 'extracting')
       )`
  );
  if (parked.rowsAffected > 0) {
    console.info(
      `[schema-migrate] parked ${parked.rowsAffected} take-home job(s) as waiting`
    );
  }
}

async function schemaAlreadyCurrent(): Promise<boolean> {
  try {
    const row = await queryOne<{
      tables_ok: number;
      jobs_col: number;
      uploads_col: number;
      usage_col: number;
      users_col: number;
      clones_col: number;
      clips_phase: number;
      users_idx: number;
      bookmarks_idx: number;
    }>(SCHEMA_CURRENT_SQL);
    const jobsDdl = await queryOne<{ sql: string | null }>(
      `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'jobs'`
    );
    return (
      Number(row?.tables_ok || 0) >= 26 &&
      Number(row?.jobs_col || 0) >= JOB_COLUMNS.length &&
      Number(row?.uploads_col || 0) >= 4 &&
      Number(row?.usage_col || 0) >= USAGE_COLUMNS.length &&
      Number(row?.users_col || 0) >= USER_COLUMNS.length &&
      Number(row?.clones_col || 0) >= CLONED_VOICE_COLUMNS.length &&
      Number(row?.clips_phase || 0) >= CLIP_COLUMNS.length &&
      Number(row?.users_idx || 0) >= 1 &&
      Number(row?.bookmarks_idx || 0) >= 1 &&
      jobsStatusCheckAllows(jobsDdl?.sql)
    );
  } catch {
    return false;
  }
}

export async function ensureTtsJobColumns(): Promise<"hot" | "migrated"> {
  if (migrated) return "hot";
  if (Date.now() < schemaRetryNotBefore) return "hot";
  if (schemaInflight) return schemaInflight;
  schemaInflight = runSchemaEnsure().finally(() => {
    schemaInflight = null;
  });
  return schemaInflight;
}

/**
 * One schema pass per process. A later call in the same process does not
 * repeat `CREATE TABLE IF NOT EXISTS`. A Turso `BLOCKED` error waits
 * minutes before the next attempt, so a drain loop cannot hammer a
 * quota-blocked database.
 */
async function runSchemaEnsure(): Promise<"hot" | "migrated"> {
  schemaDbPasses += 1;
  try {
    if (await schemaAlreadyCurrent()) {
      if (await ensureIndexes()) migrated = true;
      return migrated ? "hot" : "migrated";
    }

    try {
      await executeBatch([
        { sql: CREATE_JOBS_SQL },
        { sql: CREATE_UPLOADS_SQL },
        { sql: CREATE_USAGE_LOGS_SQL },
        { sql: CREATE_CLONED_VOICES_SQL },
        { sql: CREATE_CLONE_UPLOADS_SQL },
        { sql: CREATE_FISH_INFLIGHT_SQL },
        { sql: CREATE_USERS_SQL },
        { sql: CREATE_EMAIL_LOGIN_TOKENS_SQL },
        { sql: CREATE_YOUTUBE_SEARCH_CACHE_SQL },
        { sql: CREATE_YOUTUBE_CLIPS_SQL },
        { sql: CREATE_TAKEHOME_CREATE_KEYS_SQL },
        { sql: CREATE_PROVIDER_SLOTS_SQL },
        { sql: CREATE_MODAL_GPU_LEASES_SQL },
        { sql: CREATE_TAKEHOME_FAIRNESS_SQL },
        { sql: CREATE_PROVIDER_THROTTLE_SQL },
        { sql: CREATE_CPU_TASKS_SQL },
        { sql: CREATE_CAPACITY_WARMS_SQL },
        { sql: CREATE_REMOTE_CALLS_SQL },
        { sql: CREATE_REMOTE_BRAKE_SQL },
        { sql: CREATE_BOOKMARKS_SQL },
        { sql: CREATE_LIBRARY_FOLDERS_SQL },
        { sql: CREATE_PLAYBACK_POSITIONS_SQL },
        { sql: CREATE_JOB_SECTIONS_SQL },
        { sql: CREATE_JOB_SECTION_TAKES_SQL },
        { sql: CREATE_PRONUNCIATION_ENTRIES_SQL },
        { sql: CREATE_JOB_STUDIO_STATE_SQL },
      ]);
    } catch {
      await execute(CREATE_JOBS_SQL);
      await execute(CREATE_UPLOADS_SQL);
      await execute(CREATE_USAGE_LOGS_SQL);
      await execute(CREATE_CLONED_VOICES_SQL);
      await execute(CREATE_CLONE_UPLOADS_SQL);
      await execute(CREATE_FISH_INFLIGHT_SQL);
      await execute(CREATE_USERS_SQL);
      await execute(CREATE_EMAIL_LOGIN_TOKENS_SQL);
      await execute(CREATE_YOUTUBE_SEARCH_CACHE_SQL);
      await execute(CREATE_YOUTUBE_CLIPS_SQL);
      await execute(CREATE_TAKEHOME_CREATE_KEYS_SQL);
      await execute(CREATE_PROVIDER_SLOTS_SQL);
      await execute(CREATE_MODAL_GPU_LEASES_SQL);
      await execute(CREATE_TAKEHOME_FAIRNESS_SQL);
      await execute(CREATE_PROVIDER_THROTTLE_SQL);
      await execute(CREATE_CPU_TASKS_SQL);
      await execute(CREATE_CAPACITY_WARMS_SQL);
      await execute(CREATE_REMOTE_CALLS_SQL);
      await execute(CREATE_REMOTE_BRAKE_SQL);
      await execute(CREATE_BOOKMARKS_SQL);
      await execute(CREATE_LIBRARY_FOLDERS_SQL);
      await execute(CREATE_PLAYBACK_POSITIONS_SQL);
      await execute(CREATE_JOB_SECTIONS_SQL);
      await execute(CREATE_JOB_SECTION_TAKES_SQL);
      await execute(CREATE_PRONUNCIATION_ENTRIES_SQL);
      await execute(CREATE_JOB_STUDIO_STATE_SQL);
    }

    await execute(`ALTER TABLE remote_calls ADD COLUMN call_tag TEXT`).catch(() => {});
    await execute(CREATE_REMOTE_BRAKE_SQL).catch(() => {});

    const tableCheck = await queryOne<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='jobs' LIMIT 1`
    );
    if (!tableCheck) {
      console.error("[schema-migrate] jobs table still missing after CREATE");
      return "migrated";
    }

    let allOk = true;
    allOk =
      (await addMissingColumns("jobs", JOB_COLUMNS)) && allOk;
    allOk =
      (await addMissingColumns("uploads", UPLOAD_COLUMNS)) && allOk;
    allOk =
      (await addMissingColumns("usage_logs", USAGE_COLUMNS)) && allOk;
    allOk =
      (await addMissingColumns("users", USER_COLUMNS)) && allOk;
    allOk =
      (await addMissingColumns("cloned_voices", CLONED_VOICE_COLUMNS)) && allOk;
    allOk =
      (await addMissingColumns("youtube_clips", CLIP_COLUMNS)) && allOk;
    allOk =
      (await addMissingColumns("cpu_tasks", CPU_TASK_COLUMNS)) && allOk;

    if (allOk) {
      await widenJobsStatusCheck();
      await parkTakehomesWaitingOnText();
    }

    // Indexes after ADD COLUMN so idx_users_google_sub can see the new field.
    const indexesOk = await ensureIndexes();

    // Oldest live row per book+narrator. Duplicate jobs stay. A second run
    // inserts nothing because the key already exists.
    await backfillTakehomeCreateKeys().catch((err) => {
      console.error("[schema-migrate] take-home key backfill failed:", err);
    });

    // Finished without a quota error. Do not run CREATE again this process,
    // even when one ALTER failed: the worker calls this on every tick.
    // A failed index stays unlatched so the next pass retries it.
    if (indexesOk) migrated = true;
    return "migrated";
  } catch (err) {
    if (isTursoQuotaError(err)) {
      schemaRetryNotBefore = Date.now() + TURSO_QUOTA_BACKOFF_MS;
      console.error(
        "[schema-migrate] Turso read quota is blocked; schema ensure paused",
        err
      );
      return "hot";
    }
    console.error("[schema-migrate] failed:", err);
    return "migrated";
  }
}

/** Test seam: how many schema passes have touched the database. */
export function schemaEnsureDbPasses(): number {
  return schemaDbPasses;
}

/** Test seam: forget that migration already ran. */
export function resetSchemaMigrationCache(): void {
  migrated = false;
  schemaRetryNotBefore = 0;
  schemaInflight = null;
  schemaDbPasses = 0;
}


