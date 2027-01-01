/**
 * Vitest setup, applied before any module in a test file is imported.
 *
 * Several modules read configuration at import time (`STORAGE_ROOT`, R2
 * credentials, the Turso URL), so the environment has to be in place before the
 * first import rather than inside a `beforeEach`.
 *
 * Tests run against a real in-memory libSQL database and a real temp directory
 * so route handlers exercise the production code paths — only the upstream TTS
 * provider is faked.
 */

import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";

process.env.TURSO_DATABASE_URL = ":memory:";
delete process.env.TURSO_AUTH_TOKEN;

// A fixed key keeps signed session tokens reproducible across a test file.
process.env.SESSION_SECRET = "test-session-secret";
process.env.AUTH_SECRET = "test-session-secret";
process.env.AUTH_GOOGLE_ID = "test-google-id.apps.googleusercontent.com";
process.env.AUTH_GOOGLE_SECRET = "test-google-secret";
process.env.AUTH_URL = "http://localhost:3000";
process.env.AUTH_TRUST_HOST = "true";
// Email sign-in is opt-in per test; a host key must never send real mail.
delete process.env.RESEND_API_KEY;
delete process.env.AUTH_EMAIL_FROM;
process.env.INTERNAL_JOB_SECRET = "test-internal-secret";
process.env.CRON_SECRET = "test-cron-secret";

// No R2 credentials → the storage layer uses this directory.
delete process.env.R2_ACCOUNT_ID;
delete process.env.R2_ACCESS_KEY_ID;
delete process.env.R2_SECRET_ACCESS_KEY;
process.env.STORAGE_PATH = mkdtempSync(path.join(tmpdir(), "echomancer-test-"));

// Never let a test accidentally reach OpenRouter or Fish, or start a Modal
// snapshot compile. The warm hook spawns `modal run` when a token is set.
delete process.env.OPENROUTER_API_KEY;
delete process.env.FISH_API_KEY;
// Billing is opt-in per test; a host key must never reach the billing provider.
delete process.env.DODO_PAYMENTS_API_KEY;
delete process.env.DODO_PAYMENTS_WEBHOOK_KEY;
delete process.env.DODO_PAYMENTS_ENVIRONMENT;
delete process.env.DODO_PAYMENTS_BASE_URL;
delete process.env.DODO_PRODUCT_GO;
delete process.env.DODO_PRODUCT_PREMIUM;
delete process.env.MODAL_TOKEN_ID;
delete process.env.MODAL_TOKEN_SECRET;
delete process.env.MODAL_PROFILE;
// A spawned `modal` CLI reads ~/.modal.toml when this is unset.
{
  const modalConfig = path.join(process.env.STORAGE_PATH, "empty-modal.toml");
  writeFileSync(modalConfig, "");
  process.env.MODAL_CONFIG_PATH = modalConfig;
}
// Drew always speaks Prosody G. A leftover host flag must not change that.
delete process.env.DREW_PROSODY_RULES;
// Live Kokoro / OmniVoice endpoints must not leak into tests. A configured
// L4 URL would send a Kokoro book to the production GPU.
for (const name of [
  "KOKORO_GPU_URL",
  "KOKORO_GPU_TOKEN",
  "KOKORO_GPU",
  "KOKORO_TOKEN",
  "KOKORO_LOCAL",
  "KOKORO_LOCAL_OPENER_URL",
  "DREW_ENABLED",
  "DREW_URL",
  "DREW_TOKEN",
  "ARTHUR_ENABLED",
  "ARTHUR_URL",
  "ARTHUR_TOKEN",
  "HEART_ENABLED",
  "HEART_URL",
  "HEART_TOKEN",
  "SOWELL_ENABLED",
  "SOWELL_URL",
  "SOWELL_TOKEN",
  "OMNIVOICE_TTS_URL",
  "OMNIVOICE_TOKEN",
]) {
  delete process.env[name];
}

// Polling paths must not synthesize during tests; workers are driven explicitly.
process.env.TTS_POLL_NUDGE_BUDGET_MS = "0";
process.env.TTS_RETRY_BACKOFF_MS = "0";
// Kokoro 429 backoff is real in production. Tests retry immediately.
process.env.KOKORO_BUSY_BACKOFF_MS = "0";
// Whole-book mastering is VM-only. Tests must not inherit a host flag.
delete process.env.VERCEL;
delete process.env.WORKER;
delete process.env.WORKER_URL;
delete process.env.TAKEHOME_WORKER_URL;
delete process.env.WORKER_SECRET;
delete process.env.TAKEHOME_WORKER_SECRET;
delete process.env.TTS_MASTER_SKIP;
delete process.env.TTS_MASTER_FULL_BOOK;
delete process.env.DEEP_FILTER_BIN;
// The OmniVoice page size is asserted from the code default. A host override
// must not change how many sections one call carries.
delete process.env.OMNIVOICE_BATCH_SIZE;
// Existing Studio tests exercise the feature. Hide-by-default tests unset this.
process.env.NEXT_PUBLIC_STUDIO_ENABLED = "true";
