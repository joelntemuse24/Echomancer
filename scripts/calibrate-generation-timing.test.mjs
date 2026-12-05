import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";


const script = "scripts/calibrate-generation-timing.mjs";

function run(args, dbPath, token = "") {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    env: { ...process.env, TURSO_DATABASE_URL: dbPath, TURSO_AUTH_TOKEN: token },
  });
}

test("help works without credentials and remote access requires an explicit token", () => {
  assert.match(run(["--help"], "").stdout, /TURSO_DATABASE_URL/);
  const denied = run([], "libsql://example.invalid");
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /TURSO_AUTH_TOKEN/);
  assert.doesNotMatch(denied.stderr, /example\.invalid/);
  const invalid = run(["--days", "0"], "");
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /--days/);
});

test("reports aggregate milestones and outcomes from an unchanged SQLite fixture", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "generation-timing-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const file = join(temp, "fixture.db");
  const url = `file:${file}`;
  const statements = [];
  const created = Math.floor(Date.now() / 1000) - 4_000;
  {
    statements.push(`CREATE TABLE jobs (
      id TEXT, user_id TEXT, book_title TEXT, job_kind TEXT, status TEXT, deleted_at INTEGER,
      tts_provider TEXT, catalog_voice_id TEXT, provider_pin TEXT, char_count INTEGER,
      created_at INTEGER, generation_started_at INTEGER, first_section_at INTEGER,
      last_section_at INTEGER, current_section INTEGER, total_sections INTEGER,
      audio_storage_path TEXT, updated_at INTEGER, download_ready_at INTEGER
    )`);
    statements.push(`CREATE TABLE usage_logs (user_id TEXT, action TEXT, created_at INTEGER)`);
    statements.push({ sql: "INSERT INTO usage_logs VALUES ('private-user', 'takehome_complete', ?)", args: [created + 500] });
    const rows = [
      // kind, status, deleted, provider, catalog, pin, chars, created, start, first, last, done, total
      ["takehome", "ready", null, "drew", "drew", null, 10_000, created, created+10, created+30, created+100, 3, 3],
      ["takehome", "ready", null, "heart", "heart", null, 15_000, created, created+20, created+40, created+150, 4, 4],
      ["takehome", "ready", null, "george", "george", null, 15_000, created, created+30, created+50, created+200, 2, 2],
      ["takehome", "failed", null, "drew", "drew", null, 10_000, created, created+40, created+65, created+160, 1, 3],
      [null, "processing", null, "drew", "drew", null, 10_000, created, created+20, null, null, 0, 3],
      ["takehome", "ready", null, "fish", "clone:private-reference", "modal", 20_000, created, created+2, created+9, created+9, 1, 1],
      ["takehome", "ready", null, "fish", "clone:private-reference", "modal", 20_000, created, created+2, created+9, created+19, 1, 2],
      ["takehome", "cancelled", null, "fish", "clone:private-reference", null, 0, created, created-1, null, null, 0, 0],
      ["takehome", "private-invalid-status", null, "private-provider", "private-id", null, null, created, null, null, null, 0, 0],
      ["stream", "ready", null, "edge", "standard", null, 20_000, created, created+1, created+2, created+3, 1, 1],
      ["takehome", "ready", created+4, "edge", "standard", null, 20_000, created, created+1, created+2, created+3, 1, 1],
      ["takehome", "ready", null, "edge", "standard", null, 20_000, created-100*86400, null, null, null, 1, 1],
    ];
    for (const row of rows) {
      const catalog = row[4];
      const download = catalog === "drew" ? created + 120 : catalog === "heart" ? created + 149 : null;
      statements.push({ sql: `INSERT INTO jobs VALUES ('private-job', 'private-user', 'private-title',
        ${row.map(() => "?").join(",")}, 'private-path', ?, ?)`,
        args: [...row, created+999, download] });
    }
  }
  const fixture = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { readFileSync } from "node:fs";
    import { createClient } from "@libsql/client";
    const { url, statements } = JSON.parse(readFileSync(0, "utf8"));
    const db = createClient({ url });
    try {
      await db.batch(statements, "write");
    } finally {
      db.close();
    }
  `], { input: JSON.stringify({ url, statements }), encoding: "utf8" });
  assert.equal(fixture.status, 0, fixture.stderr);
  const before = readFileSync(file);
  const result = run(["--days", "7"], url);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /private-/);
  const report = JSON.parse(result.stdout);
  assert.equal(report.jobs, 9);
  assert.equal(report.download.available, true);
  const kokoro = report.groups.find((group) => group.engine === "kokoro");
  assert.equal(kokoro.size, "under-20k");
  assert.deepEqual(kokoro.outcomes, { waiting: 0, queued: 0, processing: 1, ready: 3, failed: 1, cancelled: 0, unknown: 0 });
  assert.deepEqual(kokoro.seconds.createdToFirstClaim, { n: 5, min: 10, p10: 10, p50: 20, p90: 40, max: 40 });
  assert.equal(kokoro.seconds.claimToFirstPublished.n, 4);
  assert.equal(kokoro.seconds.firstToLastPublished.n, 3);
  assert.deepEqual(kokoro.seconds.createdToLastPublished, { n: 3, min: 100, p10: 100, p50: 150, p90: 200, max: 200 });
  assert.deepEqual(kokoro.seconds.createdToDownloadReady, { n: 1, min: 120, p10: 120, p50: 120, p90: 120, max: 120 });
  const modal = report.groups.find((group) => group.engine === "modal-s2");
  assert.equal(modal.size, "20k-to-under-100k");
  assert.equal(modal.outcomes.ready, 2);
  assert.equal(modal.seconds.firstToLastPublished.n, 1);
  assert.equal(modal.seconds.firstToLastPublished.p50, 0);
  assert.equal(modal.seconds.createdToDownloadReady.n, 0);
  const unknownClone = report.groups.find((group) => group.engine === "clone-unknown");
  assert.equal(unknownClone.seconds.createdToFirstClaim.n, 0);
  assert.equal(unknownClone.seconds.createdToFirstClaim.p50, null);
  assert.equal(report.groups.find((group) => group.engine === "unknown").outcomes.unknown, 1);
  assert.deepEqual(readFileSync(file), before);
  const missing = run([], `file:${join(temp, "missing.db")}`);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /existing SQLite file/);
});
