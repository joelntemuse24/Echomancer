import { statSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { createClient } from "@libsql/client";

const HELP = `Usage: node scripts/calibrate-generation-timing.mjs [--days N]

Print aggregate take-home job timing as JSON. No credentials are loaded from disk.
Supply TURSO_DATABASE_URL explicitly in the environment (file: for an existing
SQLite fixture, or libsql:// / https:// for Turso). A remote connection also
requires TURSO_AUTH_TOKEN. Use a read-only token.

  --days N   Include jobs created in the last N days (1–365, default 30).
  --help     Show this help without opening a database.

See docs/generation-timing-calibration.md for milestone definitions.`;

const jobsSql = (hasDownloadTiming) => `
  SELECT
    CASE
      WHEN provider_pin = 'modal' THEN 'modal-s2'
      WHEN provider_pin IN ('fish', 'omnivoice') THEN provider_pin
      WHEN provider_pin IS NOT NULL OR catalog_voice_id LIKE 'clone:%' THEN 'clone-unknown'
      WHEN tts_provider IN ('drew', 'heart', 'george', 'arthur', 'sowell') THEN 'kokoro'
      WHEN tts_provider IN ('edge', 'fish', 'paradee', 'google', 'openrouter', 'gemini', 'grok') THEN tts_provider
      ELSE 'unknown'
    END AS engine,
    CASE
      WHEN typeof(char_count) != 'integer' THEN 'unknown'
      WHEN char_count > 0 AND char_count < 20000 THEN 'under-20k'
      WHEN char_count >= 20000 AND char_count < 100000 THEN '20k-to-under-100k'
      WHEN char_count >= 100000 AND char_count < 300000 THEN '100k-to-under-300k'
      WHEN char_count >= 300000 THEN '300k-and-up'
      ELSE 'unknown'
    END AS size,
    CASE WHEN status IN ('waiting', 'queued', 'processing', 'ready', 'failed', 'cancelled')
      THEN status ELSE 'unknown' END AS outcome,
    created_at, generation_started_at, first_section_at, last_section_at,
    ${hasDownloadTiming ? "download_ready_at" : "NULL AS download_ready_at"},
    (status = 'ready' AND total_sections > 0 AND current_section = total_sections) AS narration_complete
  FROM jobs
  WHERE (job_kind = 'takehome' OR job_kind IS NULL)
    AND deleted_at IS NULL AND created_at BETWEEN ? AND ?`;

class InputError extends Error {}

function connect(env) {
  const url = env.TURSO_DATABASE_URL?.trim();
  if (!url) throw new InputError("Set TURSO_DATABASE_URL explicitly.");
  if (url.startsWith("file:")) {
    // The libSQL file driver can create missing databases. Require an ordinary
    // existing file and pass the same path that was checked to the driver.
    const rawPath = url.slice("file:".length);
    const path = resolve(rawPath.replace(/^\/\/\/(?=[A-Za-z]:\/)/, ""));
    const driverPath = process.platform === "win32" ? path.replaceAll("\\", "/") : path;
    if (!rawPath || /[?#%]/.test(driverPath) || driverPath.startsWith("//") ||
        !statSync(path, { throwIfNoEntry: false })?.isFile()) {
      throw new InputError("Use file:<path> pointing to an existing SQLite file (without URL encoding or query parameters).");
    }
    return createClient({ url: `file:${driverPath}` });
  }
  if (!/^(?:libsql|https):\/\/[^/?#@]+\/?$/.test(url)) {
    throw new InputError("Use a file: path or a libsql:// or https:// database origin without embedded credentials or options.");
  }
  const authToken = env.TURSO_AUTH_TOKEN?.trim();
  if (!authToken) throw new InputError("Set TURSO_AUTH_TOKEN explicitly for remote reads.");
  return createClient({ url, authToken });
}

function summarize(samples) {
  samples.sort((a, b) => a - b);
  const n = samples.length;
  const percentile = (p) => n ? samples[Math.ceil(n * p) - 1] : null;
  return { n, min: samples[0] ?? null, p10: percentile(0.1), p50: percentile(0.5), p90: percentile(0.9), max: samples[n - 1] ?? null };
}

function aggregate(rows, until) {
  const groups = new Map();
  const valid = (value) => Number.isSafeInteger(value) && value > 0 && value <= until;
  for (const row of rows) {
    const { engine, size, outcome } = row;
    const key = `${engine}:${size}`;
    if (!groups.has(key)) {
      groups.set(key, {
        engine,
        size,
        jobs: 0,
        outcomes: { waiting: 0, queued: 0, processing: 0, ready: 0, failed: 0, cancelled: 0, unknown: 0 },
        seconds: { createdToFirstClaim: [], claimToFirstPublished: [], createdToFirstPublished: [], firstToLastPublished: [], createdToLastPublished: [], createdToDownloadReady: [] },
      });
    }
    const group = groups.get(key);
    group.jobs++;
    group.outcomes[outcome]++;
    const { created_at: created, generation_started_at: claim, first_section_at: first, last_section_at: last } = row;
    if (!valid(created)) continue;
    const hasClaim = valid(claim) && claim >= created;
    const download = row.download_ready_at;
    if (row.narration_complete === 1 && valid(download) && download >= created &&
        [claim, first, last].every((milestone) => milestone == null || (valid(milestone) && milestone <= download))) {
      group.seconds.createdToDownloadReady.push(download - created);
    }
    if (hasClaim) group.seconds.createdToFirstClaim.push(claim - created);
    if (!valid(first) || first < created || (hasClaim && first < claim)) continue;
    if (hasClaim) group.seconds.claimToFirstPublished.push(first - claim);
    group.seconds.createdToFirstPublished.push(first - created);
    if (row.narration_complete === 1 && valid(last) && last >= first) {
      group.seconds.firstToLastPublished.push(last - first);
      group.seconds.createdToLastPublished.push(last - created);
    }
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, group]) => ({
      ...group,
      seconds: Object.fromEntries(Object.entries(group.seconds).map(([key, samples]) => [key, summarize(samples)])),
    }));
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({ options: { days: { type: "string", default: "30" }, help: { type: "boolean", short: "h" } } }));
  } catch {
    throw new InputError("Invalid arguments. See --help.");
  }
  if (values.help) {
    console.log(HELP);
    return;
  }
  const days = Number(values.days);
  if (!/^\d+$/.test(values.days) || days < 1 || days > 365) {
    throw new InputError("--days must be an integer from 1 to 365.");
  }
  const until = Math.floor(Date.now() / 1000);
  const since = until - days * 86_400;
  const db = connect(process.env);
  try {
    if (db.protocol === "file") await db.execute("PRAGMA query_only = ON");
    const { rows: columns } = await db.execute("PRAGMA table_info(jobs)");
    const hasDownloadTiming = columns.some((column) => column.name === "download_ready_at");
    const { rows } = await db.execute({ sql: jobsSql(hasDownloadTiming), args: [since, until] });
    console.log(JSON.stringify({
      window: { days, createdFrom: new Date(since * 1000).toISOString(), createdThrough: new Date(until * 1000).toISOString() },
      jobs: rows.length,
      percentileMethod: "nearest-rank",
      download: hasDownloadTiming
        ? { available: true }
        : { available: false, reason: "The database has no jobs.download_ready_at column." },
      groups: aggregate(rows, until),
    }, null, 2));
  } finally {
    db.close();
  }
}

main().catch((error) => {
  // Driver errors can contain connection details, so only expose our own diagnostics.
  const message = error instanceof InputError ? error.message :
    "Could not read the calibration data. Check the database configuration and the jobs timing columns in the runbook.";
  console.error(message);
  process.exitCode = 1;
});
