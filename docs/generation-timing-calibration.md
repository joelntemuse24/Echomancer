# Generation timing calibration

Run from the repository root after installing the project dependencies.

```sh
node scripts/calibrate-generation-timing.mjs --help
node --test scripts/calibrate-generation-timing.test.mjs
```

The test creates a disposable synthetic SQLite fixture and exercises the CLI. To read your own existing SQLite snapshot in PowerShell:

```powershell
$env:TURSO_DATABASE_URL = 'file:C:/path/to/snapshot.db'
node scripts/calibrate-generation-timing.mjs --days 30
```

For Turso, explicitly supply `TURSO_DATABASE_URL` as a `libsql://` or `https://` database origin and `TURSO_AUTH_TOKEN` as a read-only token in the process environment. The CLI uses the app's `@libsql/client` driver. It does not load dotenv files, run migrations, or call generation services. It checks the `jobs` schema, runs one bounded-by-date `SELECT`, and enables SQLite `query_only` for local files.

## Interpreting the report

- The window defaults to 30 days and is based on job creation time. It includes non-deleted take-home jobs, including legacy rows with a null `job_kind`. Outcomes are the current statuses at read time, so recent cohorts can include unfinished jobs.
- `createdToFirstClaim` is the elapsed time from `jobs.created_at` to `generation_started_at`. That stamp is set on the first worker lease claim, which can occur while a document is still being extracted. There is no persisted timestamp for when a waiting job became runnable. A manual retry resets the generation and section stamps while retaining the original creation date and any ready sections. There is no retry-start stamp, so creation-relative timings can include time before a retry.
- `claimToFirstPublished` and `createdToFirstPublished` use `first_section_at`, the first ready section recorded in the timed attempt. The worker can finish sections out of order, so the stamp does not guarantee section zero was playable at that instant. `firstToLastPublished` and `createdToLastPublished` use `last_section_at` only for ready jobs with a positive expected section count and all sections counted as complete. All timings reflect persisted section publication, including mastering and storage.
- `createdToDownloadReady` uses `jobs.download_ready_at` on ready jobs with all sections counted as complete. It measures when a generation worker first published the assembled playable file for the attempt. Sections-only playback, ZIP fallback, and on-demand downloads or repairs are outside this metric. Older rows without an observed timestamp contribute no sample. `download.available` indicates column availability, and each group's `n` shows how many observations it contains. A retry that clears the published audio path also resets this timestamp.
- The engine is the stored clone pin when recognized, or the stored stock provider grouped by engine. The four Kokoro providers share one group. A missing or retired clone pin is `clone-unknown`. The final pin is a label for the job, and a provider fallback can mean it differs from the engine used earlier in the interval. The schema does not record engine history or the runtime used for each timing sample.
- The size comes from persisted `char_count` and uses boundaries of 20,000, 100,000, and 300,000 characters. Missing, zero, or invalid counts go in `unknown`. Every group includes outcome counts and an independent sample count `n` for each duration. The report gives nearest-rank p10, p50, and p90 plus min and max in seconds. Missing or out-of-order timestamp pairs are omitted. Zero seconds is valid at the stored clock's one-second resolution. Empty samples have null statistics.
- The output contains aggregate counts and timings only. It does not select IDs, users, document titles, storage paths, or error text. Use the per-metric sample counts when deciding whether a cohort is large enough to calibrate ETA.
