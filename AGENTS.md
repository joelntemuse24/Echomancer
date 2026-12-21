# Echomancer v2 — Agent Guide

> Documents → audiobook. Shipped stock voices are **Drew** (catalog id
> `drew`, a fine-tuned Kokoro-82M on our own CPU app, the app default),
> **Esther** (Kokoro `af_heart`, American female, catalog id `heart`,
> customer name `HEART_DISPLAY_NAME`), **George** (Kokoro `bm_george`), and **Walter**
> (listed name for the `sowell` Kokoro pack). **Andrew is retired**: catalog
> id `standard` (Edge `en-US-AndrewNeural`) is unlisted and still resolves,
> so a book already made with Andrew keeps playing and is not re-spoken; a
> new request or saved pick that names Andrew lands on Drew. **Echomancer
> Andrew is retired** the same way: catalog id `echomancer-andrew` (self-hosted
> Paradee) is unlisted and still resolves, so a book already made with it
> keeps playing and is not re-spoken; a new request or saved pick that names
> it lands on Drew. The Paradee adapter stays for those stored rows. Ryan is
> unlisted for the same reason and a new request that names him uses
> George. **Ava and Libby stay listed until Esther is configured.** Catalog
> ids `ava` (Edge `en-US-AvaNeural`) and `libby` (Edge `en-GB-LibbyNeural`)
> stay on the picker, and a new request that names either stays on Edge,
> until `HEART_ENABLED`, `HEART_URL`, and `HEART_TOKEN` are all set. After
> that they are unlisted. A book already made with either keeps playing on
> Edge and is not re-spoken. A new request or saved pick that names either
> lands on Esther only once that endpoint is set. Clara and Michelle are
> unlisted and still resolve for books already made with them (Clara on
> Fish, Michelle on Edge). Until Esther is configured, a new request that
> names Clara uses Libby and one that names Michelle stays on Edge. After
> that, a new request that names Clara or Michelle uses Esther. One that
> names Randolph or Google uses Drew. A book already
> stored as Randolph keeps its audio and is not spoken again. Do not add rejected
> Edge females (Jenny, Sonia, Aria) or Ava
> Dragon HD. **Fish voice cloning** trains on the direct Fish API
> (`FISH_API_KEY`). Clone synthesis uses the self-hosted S2-Pro container when
> `MODAL_S2_TTS_URL` is set, and otherwise direct Fish — never Drama 3, and never
> a substitute voice. No webhooks.
> A take-home book pins its clone engine once (`jobs.provider_pin`) and keeps it;
> a cold GPU pool parks the book rather than switching narrator. See
> `docs/s2-gpu-staging-runbook.md`.

## Modal access for agents

Workspace `ntemusejoel` credentials are the environment variables
`MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET`. The normal shape is
`MODAL_TOKEN_ID` holding only the `ak-` value and `MODAL_TOKEN_SECRET`
holding only the `as-` value. The Modal CLI and the Python SDK read those
two variables. Never print them.

If both variables arrive as the same combined string, a read-only command
may split it: the `ak-` field is the id and the `as-` field is the secret.
Do not write that split to disk.

Allowed without further approval (read-only):

- `modal token info` and `modal profile current`
- `modal app list`
- `modal container list`
- `modal app logs` (read)
- billing and usage reads

Forbidden unless the owner explicitly approves that command:

- `modal deploy`, `modal run`, `modal serve`
- `modal app stop`, `modal container stop`
- autoscaler changes, including `min_containers` and `max_containers`
- any call that starts a GPU, including production HTTP endpoints and
  `modal run …::cover`

The production clone app is `echomancer-s2-clone`. It stays
`min_containers` 0 and `max_containers` 1. Any change to that cap needs
explicit owner approval. Never leave a GPU running. Do not
change the live cap to enforce that; report what a read-only list shows.
`MODAL_S2_MAX_GPUS` (the worker lease count, default 20) is not permission
to set `max_containers`. Do not run `scripts/s2/set-live-autoscaler.py`
or the runbook's step 8c to raise it.
A container count above zero is a report, not a reason to stop or scale
anything from an agent.

`scripts/s2/post-deploy-cover.sh` (and `scripts/s2/cover-max1.sh`, which
execs it) unsets `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET` and forces
`MODAL_PROFILE` (default `ntemusejoel`). It runs `modal run
…::restore_check` — one container at a time, never a 3-wide fan-out —
and writes the autoscaler, so agents do not run it. `scripts/s2/set-live-autoscaler.py` and
`scripts/s2/drain-stuck-calls.py` drop those env vars only when `--profile`
is passed. The drain refuses `--restore-max` above 1 on production before
it brakes, so a refused restore cannot leave the cap at 0. Pass
`--restore-max 1`. With no profile, plain `MODAL_TOKEN_ID` / `MODAL_TOKEN_SECRET`
are what they use. Do not pass `--profile` to make a token work, and do not
run those scripts to change the fleet.

Do not run a Modal-touching script, or a test that invokes one, with live
credentials unless that command is explicitly read-only (`--help`,
`--print-max`, `--clamp-restore`, `--dry-run`, `--from-env`). An apply
flag writes the production autoscaler. Pytest strips `MODAL_TOKEN_ID`,
`MODAL_TOKEN_SECRET`, and `MODAL_PROFILE`, points `MODAL_CONFIG_PATH` at
an empty file, and fails a socket to Modal. Vitest strips the same
variables before a test file loads. Do not put the credentials back.

## Product pricing

- **Target:** ~**€4.50** per typical take-home book (a target, not a hard ceiling).
- **Dynamic pricing:** `src/lib/tts/pricing.ts` → `estimatePriceEur({ charCount, voice })`.
- Live listen is capped (~1 hour of audio) for cost control; take-home is a separate job.

## Generation paths

| Path | `generation_mode` | `job_kind` | Backend |
|------|-------------------|------------|---------|
| Live Stream | `stock` | `stream` | Vercel: provider stream → `GET /api/jobs/[id]/stream` |
| Full download ("Whole book") | `stock` | `takehome` | Always-on VM worker: `runTakehomeUntilSettled` → R2 |

## Ownership model — read this first

**Nothing is unowned.** Signed-out visitors get a signed anonymous session
(`anon_<32 hex>`) from `src/proxy.ts` via `src/lib/auth/session.ts`. Google
sign-in (Auth.js v5) upgrades the same `ec_session` cookie to a durable
`user_*` id stored in Turso `users` — never the Google `sub`.

- Routes read identity through `resolveSessionUserId()`. Whole-book jobs keep
  using `jobs.user_id` (that same id after a merge).
- On Google sign-in, this browser's `anon_*` jobs / uploads / cloned_voices
  are reassigned to the signed-in `user_*`. The same Google account on two
  browsers shares one `user_*`.
- Sign-out issues a **fresh** `anon_*` cookie so the previous library is not
  leaked.
- The anonymous cookie still holds this browser's library until sign-in, and
  signing in still moves those books. That is stated on `/privacy` only.
  Home, `/sign-in`, Library, Voices, and the emailed confirm page do not
  explain it. `POST /api/jobs` accepts that cookie, so Make audiobook does not ask
  for Google or email.
  `/` does not show Voices or Library in the bar. They are in the menu
  opened from Sign in, or from the account name once signed in. The plus
  for a new audiobook stays in the dashboard chrome and is absent from `/`.
  The Sign in control on `/sign-in`, Library, and Voices is the link itself.
  `/terms` is not a page. An unknown address gets the dark not-found screen.
  No terms text is written.
- Ownership checks live in `src/lib/auth/guard.ts`. A job owned by someone else
  is reported as **404**, never 403, so ids cannot be enumerated.
- `/api/storage/**` resolves each key back to its owning job or upload. Object
  keys are guessable, so the key is never treated as a secret.
  After that check a playback `Range` is answered here. Chrome's first
  request is `bytes=0-`; a 206 that runs to the last byte of a multi-hour
  file stays open, and the next read is another `Range` on this same URL
  (`bytes=262144-`, a closed slice, or a tail probe). That read stays here
  too, capped at 256 KiB. A 302 of a later range points at R2, which is a
  different origin, and Chrome raises a network error. The player reloads,
  the clock returns to 0:00, and the notice is "Couldn't play this part."
  `full.mp3` playback is answered after a leading ID3 tag. The tag stays on
  the stored object and on the download. Chapter titles are UTF-16 (`FF FE`),
  which a seek back to zero can parse as Layer I frames; Symphonia then
  stops. The playback byte 0 is the first audio frame.
  A request with no `Range` still 302s to a presigned URL, and that playback
  redirect is `private, no-store` with `Vary: Range` so a cached 302 cannot
  answer a later Range (Chrome would follow it to R2 and decode the ID3 tag).
  A named download is a different URL and stays `private, max-age=3600`.
  Playback 206s are `private, max-age=3600` and `Vary: Range, Cookie`.
  `no-store` on those slices makes Chrome's media element fail when the HTTP
  cache is on. The player src includes `pb=2` so an already-cached
  `?v=<updated_at>` misses.
  `.pcm`, local disk, and `STORAGE_DIRECT_R2=0` keep the proxy. A
  ready book's `download_url` (on `GET /api/jobs` and `/api/jobs/[id]`) is a
  presigned R2 attachment link. The player does not use Web Audio, because a
  cross-origin `<audio>` source would play silence through it.
- Vercel Hobby budget: job/library polls back off (player 2s→20s, library
  5s→30s, live stream 10s). A hidden tab does not poll, except the player
  while audio is playing or the next section is not ready yet. Document-extract
  polls every 2s, and `src/proxy.ts` skips static public files. A media error
  on `/api/storage` (network, decode, or unsupported source) reloads once
  with a new `r` query so a cached 206 or 302 is not played again. A
  successful seek or canplay clears a leftover notice. Ready-book `download_url` values refresh on tab return
  and every 30 minutes; a click will not use one in its last minute.
- `POST /api/jobs` rejects any `pdfStoragePath` with no `uploads` row for the
  caller.

`SESSION_SECRET` is **required in production**. Without it the app refuses to
sign sessions rather than minting a per-instance key, which would scatter
identities across serverless instances and lose people their libraries.
Google sign-in also needs `AUTH_GOOGLE_ID` + `AUTH_GOOGLE_SECRET` (and
`AUTH_SECRET` or reuse `SESSION_SECRET`). Missing Google env fails closed on
the sign-in route (503); anonymous upload / Live Listen still work.

Email sign-in is the second way in: a single-use link sent through Resend
(`RESEND_API_KEY` + `AUTH_EMAIL_FROM`; `src/lib/auth/email-login.ts`,
`/sign-in`, `/api/auth/email{,/verify}`). It lands on the same `user_*` as a
Google account with that verified address. Missing Resend env hides the option
and returns 503. See `TECHNICAL_DESIGN.md`.

## Who runs generation

**Whole book runs on an always-on VPS worker (pm2)**, not inside Vercel
isolates. Document extract,
section mastering, local Whisper, and the final concat are CPU tasks
(`cpu_tasks`). With `CPU_RUNNER` unset they still run on that VM, bounded
per host, and this process orchestrates **one book**. `CPU_RUNNER=modal`
places each task (`ownerToken` plus a placement lease) and POSTs it to
`MODAL_CPU_URL` (`modal/cpu_worker.py`, app `echomancer-cpu`,
`min_containers=0`). The HTTP accept wait is `CPU_DISPATCH_ACCEPT_MS`
(default 20s). The web handler returns 202 after `work.spawn`, so a
client abort does not cancel the child. It does not answer 429. A 202
extends the placement lease to the task budget, so a spawn waiting for a
container is not posted again when the short lease would have expired.
An older image that still answers 429 releases that placement and retries
inside `CPU_DISPATCH_BUSY_MS`. A counted failure still stops at
`CPU_TASK_MAX_ATTEMPTS`. A requeue that undoes the attempt (unreachable,
401, or that 429) can be posted again; claim still replaces `deadline_at`,
so that loop is the same one a live drain already had while the clock
was in the future. A master image that still runs
ffmpeg inside the request waits 45s unless `CPU_DISPATCH_ACCEPT_MS` is
set. The container budget is `CPU_FUNCTION_TIMEOUT_S` (900) for
a section and `CPU_CONCAT_TIMEOUT_S` (3600) for concat. A timed-out POST
keeps the placement; it does not start a second container. The 15s drain
redispatches a queued `cpu_tasks` row whose attempts are under
`CPU_TASK_MAX_ATTEMPTS`. A Modal extract that returns `accepted` is
watched on that row (`CPU_ROW_POLL_MS`) until it finishes, then the
same extract-finished wake runs, so a book parked `waiting` does not
sit until the next drain tick. The watch also wakes when the upload
is already `ready` or `failed`, so a finished read is not held until
the cpu task row is terminal, and that wake is logged. A plain-text upload (txt or markdown)
is read on the warm worker child even when `CPU_RUNNER=modal`. That
child wakes the drain when it finishes. A PDF is read there too, by the
same parser, when `pdftotext` returns more words than pages. Poppler's
own text is not used: it keeps running heads and page numbers and does
not read the outline. A PDF with no more words than pages, or a missing
or failed `pdftotext`, stays on Modal. An EPUB is read on the warm child
by the existing EPUB helpers; Modal is the fallback when that local read
fails. A thrown upload
lookup, a missing row, a missing path, or a thrown download is tried
once more before that fallback, and the reason is logged
(`[extract] <id> sent to modal: …`). The worker host
needs `poppler-utils` for that check.
Extract moved to Modal so a full host would not parse those files
beside ffmpeg; a text file does not. On the CPU container, extract
reuses one `cpu-once.ts --serve` process so a later extract does not
boot Node again. `{"warm": true}` starts that process. Master, concat,
whisper, and the reference cut still spawn `cpu-once.ts <taskId>` and
wait for it to exit. That process reuse is in the image, so it starts
when `echomancer-cpu` is redeployed. This change does not deploy it. A past `deadline_at` is the previous attempt's
clock; claim replaces it, so that row is still started. A claimed row,
or one this process is already dispatching, is not posted again. A concat for a `ready` job whose `output_path` is already that job's `audio_storage_path`, and whose object is already stored, is marked done and is not posted. A null path, or a book that is still processing, is posted even when an older `full.mp3` is stored. Concat that writes `full.mp3` for a job already `ready` with a
null path stores that path, fills `duration_seconds` when the row has
none, and closes `live.m3u8` with `#EXT-X-ENDLIST`. A completed
HTTP error, including 404 and 500, is not an accepted placement and does
not spend an execution attempt. A body that says the workspace is
disabled stops the book: usage is stopped, spoken takes stay, and the
worker does not switch engine or hammer the endpoint. That Modal app
is not deployed by a git push. With `CPU_RUNNER=modal` and
`WORKER_CONCURRENCY` unset, this process opens `ORCH_CONCURRENCY` slots
(default 8). `TAKEHOME_GLOBAL_ACTIVE` (default 16) is the cluster lease
cap. `WORKER_CONCURRENCY` above 1 is ignored while CPU is local unless
`WORKER_LOCAL_MULTIBOOK=1`. Cloudflare `workers/extract` is only the
fallback when the Node worker is unreachable or unhealthy. A full host
does not store an unmastered take on the section key; the raw object stays
under `audiobooks/<jobId>/raw/` until the master task publishes
`sections/NNNN.mp3`.

| Host | Entry | Role |
|------|-------|------|
| Always-on VM | `src/worker/takehome-server.ts` | Whole-book TTS in-process. CPU tasks run here when `CPU_RUNNER` is unset. Binds `127.0.0.1:8788`. Caddy terminates HTTPS at `worker.echomancer.xyz`. See `WORKER.md`. |
| Modal CPU | `modal/cpu_worker.py` | Extract, section master, local Whisper, and concat when `CPU_RUNNER=modal`. Separate app from the S2 GPU app. `min_containers=0`. Not deployed until the runbook smoke. |
| Cloudflare Worker | `workers/extract` | Extract fallback when the Node worker is unreachable or unhealthy. Same `runUploadExtract` pipeline. Free-plan CPU still kills a large PDF, so it is not the default. |
| Vercel | `GET /api/storage/**` | Ownership check, then 302 to presigned R2. **No audio bytes.** |
| Vercel | `POST /api/pdf/upload` | Presign only (tiny JSON). Browser PUTs to R2. **No file bytes, no extract.** |
| Vercel | `POST /api/pdf/upload/[id]` complete | HEAD + `POST $WORKER_URL/extract` for every document. Cloudflare if that POST fails, then Vercel (`inline` / `after()`), then fail. `GET` and the player job poll share `advanceStuckExtract`: one attempt counter (4) and a 20-minute cap, message "This file took too long to read. Try again." |
| Vercel | `POST /api/jobs` / `…/takehome` / retry | Enqueue + `POST $WORKER_URL/jobs` — **no Fish** |
| Vercel | `GET /api/cron/process-jobs` | Operator fallback (`CRON_SECRET`) |
| Vercel | `POST /api/jobs/[id]/process` | Operator fallback (`INTERNAL_JOB_SECRET`) |

Live Listen and Live Stream stay on Vercel.

**Delivery cadence** (`resolveDeliverySettings`) applies to Whole book **and**
Live Stream / Live Listen: pauseStyle and title cleanup. Soft crossfade is
Whole-book concat only. Fish whole-book and Live Listen send the cleaned words with no
square-bracket cues, unless `FISH_S2_PERFORMANCE` is on. That flag inserts a
validated S2 tag subset at send time and does not change Edge, Kokoro, or
Paradee. On that path a cut, unknown, or malformed bracket is deleted,
including one split across a chunk or a section, so the tag is not spoken.
The marks read starts beside packing and is not awaited. Hosted sampling
stays at the API default unless `FISH_S2_HOSTED_SAMPLING` is on. Headings sit on their own paragraph with ending
punctuation. With the flag off, a book's own `[brackets]` become parentheses before Fish
synthesis, because Fish treats `[..]` as direction. The published S2 cue
list stays so leftover tags are dropped, not spoken. Edge and Google
still insert `[break]` / `[long-break]` as silence, then map them
(Google SSML, Edge punctuation). Fish section audio uses cache variant
`fish-plain-v1` (`fish-performance-v1` while `FISH_S2_PERFORMANCE` is on;
the Modal recipe gains `-perf`) so an older take is not replayed. Picker previews
use the short one-liner (`PREVIEW_TEXT`). There is no book-level
`[conversational seminar tone]` prefix. Google maps
Fish `[break]` / `[long-break]`
to SSML `<break>` (`ssml-pauses.ts`). Edge Read Aloud rejects custom `<break>`
(1007), so the same IR becomes punctuation breaths inside the stock
speak/voice/prosody envelope. Emotion/tone square brackets are stripped for
Edge / Google so they are never spoken as words. OpenRouter / Gemini stay
untagged so they do not speak the words. Preview one-liners stay short; they
still honor `ttsOptions` when sent.

`POST /api/jobs` **enqueues only** and returns immediately. Production
`TTS_POLL_NUDGE_BUDGET_MS=0` (that is also the code default): neither poll
synthesizes. `GET /api/jobs` still releases expired leases when the library
page contains a take-home that is not `ready`. `GET /api/jobs/[id]` returns
immediately and does not sweep. Lease reclaim for a live book belongs to the
VM worker's drain loop. Missing `WORKER_URL`
on Vercel is a **503** (`TAKEHOME_NOT_CONFIGURED`) **before insert**. After
insert, a worker POST failure leaves the job `queued` for the VM drain loop
and still returns 200.
Missing Turso / R2 in the VM worker fails startup loudly rather
than stalling `queued`. `FISH_API_KEY` is required only when the job uses a
Fish clone, a curated Fish stock voice, or leftover `fish-narrator`. Edge stock
voices need no Fish key. A book already stored as Randolph plays and
downloads that audio. It is not synthesized again.

Nothing "self-chains". Continuation is the lease +
index cursor in the `jobs` row.

## Leases, not timeouts

A worker claims a job by writing a random `processing_lease_token` with
`lease_expires_at`, then **heartbeats** while it works. Every progress write is
conditioned on still holding the token, so a worker whose lease was reclaimed
cannot clobber its successor. Reclaim happens only when a lease actually expires.

A claim that loses — the token is already held, or the per-user or global
inflight cap is full — returns once. `runTakehomeUntilSettled` does not walk
`TTS_MAX_WAVES_PER_RUN` on that miss. The drain waits 400–1199ms before it
tries that job again. While a wave is in progress and a slot is free, the
drain still starts another queued book. The caps are the same SQL on the
list and on the claim. When both the orchestrator and the caps allow a
second book, the running book does not yield its slot just because the
other one is queued. Cap 1 still yields so the single slot rotates.

An Edge edge-tts whole book section is split into ~1,000–1,500-char chunks at
paragraph / sentence boundaries before synthesis: up to 4 chunk sockets per
section run in parallel (`EDGE_CHUNK_CONCURRENCY`, under a process-wide
32-socket cap), each with its own 22s inactivity clock and a 45s–240s total
cap, up to 3 attempts with ≤2s backoff; the MP3 turns are concatenated in
order and inner ID3 tags are stripped. A chunk socket that stays quiet for 22s
after it has opened, or past its cap, closes and throws `Edge TTS stalled`.
`synthesizeSection` passes
`AbortSignal.timeout` on every attempt. Fish is budgeted at about 10
characters a second plus 60s, and that clock starts after the account slot
is acquired. Edge uses its section budget (`edgeSectionBudgetMs`: chunk waves
plus `EDGE_SECTION_SLACK_MS`) with no additional multiplier. Google Cloud TTS
is not synthesized. The lease heartbeat keeps renewing for a section's whole lifecycle — synth,
retries, mastering, upload, and the `segments_json` write — up to a cap of
every attempt budget plus three minutes for mastering. A batch that started
just before the wave budget still holds its lease while ffmpeg is running.
The heartbeat pauses once that cap has passed, so a stuck step lets go. On
worker shutdown, after the 30s idle wait, this process releases the leases
it still holds back to `queued`, matched to the lease token. After each wave, if
another take-home is `queued`, or `waiting` with an upload that is already
`ready` or `failed`, the run returns and the drain takes the oldest runnable
job. Sections already stored stay put. While CPU tasks run on this
machine the process orchestrates one book, because ffmpeg is local.
`CPU_RUNNER=modal` moves that work off the machine: a book waiting on a
container releases its lease (`sched_not_before`) and another book can
synthesize. `TAKEHOME_GLOBAL_ACTIVE` (default 16) and
`TAKEHOME_MAX_INFLIGHT_PER_USER` (default 1) bound how many leases are
live across replicas. `CPU_MAX_CONTAINERS` bounds containers, not dollars.

## Empty audio

Providers sometimes answer HTTP 200 with a bare WAV header or zero-filled bytes.
`src/lib/tts/audio-guard.ts` → `isEmptyOrSilentAudio` is checked by **preview,
take-home sections, and stream windows**. Behaviour on silence: retry once
without accent direction (over-steered Gemini input is a known cause), then fail.
A stream never advances `stream_cursor` past a passage that was not narrated.

Fish clone sections do not run the squeak check unless `TTS_SQUEAK_CHECK=1`.
A labelled set had no true squeaks, so detection and the notch stay off. With the
flag, a whole section is still not re-spoken unless `TTS_SQUEAK_REGENERATE=1`.

## Stock providers (`src/lib/tts/`)

**Preferred: OpenRouter (one key, all speech models)**

| | |
|--|--|
| Env | `OPENROUTER_API_KEY` |
| Catalog | Live `GET openrouter.ai/api/v1/models?output_modalities=speech` → expand `supported_voices` |
| Synth | `POST openrouter.ai/api/v1/audio/speech` (OpenAI-compatible stream) |
| Code | `providers/openrouter.ts`, `catalog/openrouter-catalog.ts` |

Direct fallbacks (optional): gemini / grok with their own keys.
Google Cloud TTS is not used. A stored Randolph book plays its saved audio.

Catalog API: `GET /api/tts/voices` · `source: "openrouter" | "static" | "research"`

**Default slim catalog:** **Drew** (`drew` → a fine-tuned Kokoro-82M with its
own kmodel weights and voice pack, on the shared Modal CPU app; the app
default, listed only when `DREW_ENABLED`, `DREW_URL`, and `DREW_TOKEN` are set),
**Esther** (`heart` → Kokoro `af_heart` on the same Modal CPU app, stock
Kokoro-82M weights, American phonemes, listed only when `HEART_ENABLED`,
`HEART_URL`, and `HEART_TOKEN` are set; the customer name is
`HEART_DISPLAY_NAME`, which is Esther), **George** (`george` → Kokoro `bm_george` on the
same Modal CPU app, British phonemes, listed only when
`GEORGE_ENABLED`, `GEORGE_URL`, and `GEORGE_TOKEN` are set), and **Walter**
(the listed name for the `sowell` Kokoro pack, listed only when
`SOWELL_ENABLED`, `SOWELL_URL`, and `SOWELL_TOKEN` are set) plus user
clones. **Andrew is retired.** Catalog id `standard` (Edge
`en-US-AndrewNeural`) is unlisted and still resolves, so a book already
made with Andrew keeps playing and downloading that audio and is never
re-spoken; a new request or saved pick that names Andrew/`standard` is
coerced to Drew by `coercePlainCatalogVoiceId`. **Echomancer Andrew is
retired the same way.** Catalog id `echomancer-andrew` (self-hosted Paradee)
is unlisted and still resolves, so a book already made with it keeps playing
and is never re-spoken; a new request or saved pick that names it is coerced
to Drew. The Paradee adapter is not deleted. A new request that names
Randolph or a Google Cloud voice is also Drew. Ryan is not listed, and a
new request that names him uses George, or 503 `GEORGE_NOT_CONFIGURED`
when that endpoint is unset. A request naming Drew with its endpoint unset
is 503 `DREW_NOT_CONFIGURED`. A request that names no voice is Drew, and
503 `DREW_NOT_CONFIGURED` when that endpoint is unset. Ava and Libby stay
listed, and a new request that names either stays on Edge, until Esther's
endpoint is set. After that they are unlisted, a stored book still
resolves, and a new request or saved pick that names either is Esther.
An explicit `heart` request while the endpoint is unset is 503
`HEART_NOT_CONFIGURED` and inserts nothing. No Gemini / MiniMax / rejected
Edge females (Jenny, Sonia, Aria) and no Ava Dragon HD. Clara and Michelle
are not listed. Until Esther is configured, Clara uses Libby and Michelle
stays on Edge. After that, a new request that names either is Esther.
`SLIM_STOCK_VOICE_IDS` lists Drew, Ava, Libby, Esther, and George so the
client can order whichever the server sent. The customer UI renders Esther
only when the voices response includes provider `heart`, George only when it includes
provider `george`, Drew only when it includes provider `drew`, and a Walter card only
when it includes provider `sowell`. Walter's id is still `sowell`, so stored
books and `public/voice-previews/sowell.mp3` are unchanged. When the
response omits a card it is absent, and a saved pick of that voice does
not highlight Drew.
Picker samples for the listed stock voices are committed recordings at
`public/voice-previews/<id>.mp3` (`drew`, `heart`, `george`, `sowell`, and
`ava` / `libby` while those cards are listed).
`standard.mp3`, `ryan.mp3`, and `echomancer-andrew.mp3`
remain on disk. A request that names Andrew or Echomancer Andrew is served
Drew's sample. While Ava or Libby is listed, that card plays its own file.
Once Esther is configured, a preview request that names Ava or Libby is
served Esther's sample.
Re-record the listed samples when `PREVIEW_TEXT` changes.
Edge stock Live Listen / Whole book do not spend Fish. A stored Clara
job still needs `FISH_API_KEY` on the account that owns her reference.

**Kokoro on the Contabo box (Modal disabled):** set `KOKORO_LOCAL=1` and point
`DREW_URL`, `SOWELL_URL`, `GEORGE_URL`, and `HEART_URL` at
`http://127.0.0.1:8794`. `scripts/kokoro/server.py` answers the **same**
contract as the Modal class (same path, bearer header, JSON body, WAV or
mastered bundle, `x-kokoro-runtime: onnx`) from the same
`onnx_engine.OnnxEngine.speak`, so the audio and the section cache are
unchanged. It is ONNX Runtime only, models resident, `KOKORO_LOCAL_CONCURRENCY`
lanes (default **5**) at `KOKORO_ONNX_THREADS` (default **1**) each, never more
than `cores - 1`; a lane that is busy answers the same 429 `deferred` a
saturated container answers. `KOKORO_LOCAL=1` is also what lets the worker
accept a loopback URL under `WORKER=1`, and it makes the `kokoro` provider-slot
cap the lane count instead of containers × streams. When Modal stays the
fleet, `KOKORO_LOCAL_OPENER_URL` may point at that same loopback daemon
without `KOKORO_LOCAL=1`. Only section 0 uses it, and only when the worker
is on `KOKORO_RUNTIME=onnx`, `/health` reports that voice, and Drew is not
on `DREW_PROSODY_RULES`. The opener bearer is `KOKORO_TOKEN` when that is
set, because the per-voice tokens stay the Modal secrets. Sections 1+ start
on Modal immediately. A miss, 429, or busy opener falls back to Modal. Weight files are local
(`KOKORO_ONNX_DIR`, `DREW_ONNX_DIR`, verified by SHA-256 at load);
`scripts/kokoro/setup-models.sh` downloads and verifies the pinned stock files,
and Drew's export comes from weights supplied out of band. A host without
Walter's pack or Drew's export serves the voices it has and answers a named
error for the others — never a substitute voice. See
`docs/kokoro-local-runbook.md`. Rollback is the four URLs pointing back at the
Modal hosts and `KOKORO_LOCAL` unset.

**Kokoro CPU lanes (Drew, Esther, Walter, George) on Modal:** all four narrators come from one
Modal app, `echomancer-sowell` (`modal/sowell_worker.py`, image
`workers/sowell/Dockerfile`). The fleet is `SOWELL_MAX_CONTAINERS` (default 16,
clamped 1..16 at deploy) containers at 2 CPU and 6 GB each,
`min_containers=0`, idle `SOWELL_SCALEDOWN_SECONDS` (default 5, clamped to
Modal's 2..1200). One book asks for `SOWELL_BOOK_LANES` lanes. Unset, torch asks for 16
and ONNX asks for the whole call cap (64 at 16×4, 48
at 12 containers). The fair quota below is what stops one book holding
every stream. A local server (`KOKORO_LOCAL=1`) reports its lane count as the call cap, including when `KOKORO_RUNTIME`
is still `onnx`. An explicit value is clamped to that cap. `TTS_SECTIONS_PER_TICK` is the
Edge wave size and does not cap these lanes. `planKokoroBookLanes` divides the fleet
**exactly** among the running Kokoro books, oldest first, then the per-book
cap binds: alone, a torch book gets all 16 and an ONNX book gets all 64; two torch books get 8+8; two ONNX books each get 32 and the
rest of the streams are free. Three torch books get 6+5+5, so
the fair shares sum to the fleet when the cap is not lower. Each book then uses the fewest of those
lanes that keep the same wave count (`lanesForSameWaves`): 22 sections on
a quota of 16 is two waves at 11 lanes, and the containers that would have
spoken once and idled are not started. A long book that already fills every
wave keeps the whole share. Every book keeps at least one lane, so one long
book cannot starve another user. Heart counts in that census with Drew,
Walter, and George. The class loads Kokoro inside `@modal.enter(snap=True)`
with `enable_memory_snapshot=True`. The gate lock is created on the plain
enter after restore. A snapshot's cold-start saving is not measured until
the app is redeployed. The budget is re-read
before every claim (`laneBudget`), so a book that starts mid-wave takes lanes
as another book's sections finish, and a running book shrinks to its new
share. The `kokoro` provider-slot rows are the hard cross-process cap. On torch
that cap is `SOWELL_MAX_CONTAINERS` (one call per container). On ONNX
(`KOKORO_RUNTIME=onnx`) each container serves 4 calls, so the cap is
containers × 4: 48 at 12 containers and 64 at 16. The `provider_slots` table
admits that full cap (`PROVIDER_SLOT_CAP_CEILING`, 64). A free slot is shared across the jobs waiting on that provider:
the job holding more than its share yields, and a job that has not
started its first two sections on that provider is served before a job
that already has a backlog. One job alone still uses the whole cap.
The ffmpeg gate uses the same order. A 429 from a busy container is retried with backoff,
never failed. The 16-lane / 5 s-idle default keeps the idle tail short. A Kokoro warm is held for 25 s
(`KOKORO_WARM_HOLD_MS`), about a 20 s boot plus the 5 s idle.
Opening `/` or the voice page with a stock Kokoro voice (Drew when nothing
is saved) posts one `{warm:true}` through `/api/capacity/kokoro-warm`. That
hold uses the same tab ids as OmniVoice: hiding one tab does not stop
another visible tab, and the pings stop when no visible tab remains. A
clone pick does not take this path. A missing Kokoro URL fails open.

Kokoro-CPU books pack at `KOKORO_CPU_SECTION_CHARS` (default **700** on torch,
**350** when `KOKORO_RUNTIME=onnx`, clamped 300..2000) with a 400-character
opening and a 550-character second section, each clamped to the target;
one section is one container call, so the smaller target shortens the tail.
The container still refuses over 2,000 characters and splits at 510 phonemes
internally. Other engines keep their own packing. `scripts/sowell/split_for_loadtest.ts`
prints the production sections for a given text, voice, and target.

The take-home tick drives those lanes with a **rolling pool**
(`src/lib/tts/kokoro-pool.ts` → `runRollingRenderPool`): a lane claims the
next section the moment it frees, and mastering runs on a detached promise so
the lane starts speaking again immediately. Kokoro sections 0 and 1 use
`playNow`: the worker masters them locally and publishes `ready` without
waiting on a Modal CPU master. A container-mastered MP3 is published as-is.
If local ffmpeg fails, a WAV take stays on the CPU master queue and is never
written to `sections/NNNN.wav`. While that pool (and the local opener) is
running, a poller snapshots `segments` under `writeLock`, adopts landed
Modal CPU masters about every 1.5 s with the lock released, then merges
only rows that are still `mastering` and publishes `live.m3u8`. Edge and
Google rolling pools do the same when `CPU_RUNNER=modal`. The live playback join is not
part of that promise: a section is ready when its audio is stored, and
`extendLiveJoin` copy-joins up to 16 ready sections per ffmpeg pass on a
background queue. The next sections render while that queue is behind. Before a tick
drops the lease it seals the rolling upload: a PUT that has started
finishes first, and one that has not started does not write `full.mp3`
after the token is gone. At the end, a rolling file that already covers
the book is the `full.mp3`. A section-parts playlist (`#ECH-PARTS:section`)
is not that file: the book is marked ready as soon as every section is
stored, and the finish does not wait on a rolling join that is not running.
A flush that does run is bounded (`LIVE_JOIN_AWAIT_MS`, default 20s).
A timeout is its own result. The tick supersedes the join and seals the
rolling upload before the streamed concat writes the file. The chapter mux
checks that same flag before it uploads `full.mp3`. A lease the reaper has already
cleared aborts that run and drops it from the worker's inflight set, so the
drain can claim the row.
Do not reintroduce fixed-pair or
fixed-batch dispatch for these voices; the batch version left a lane idle
until the slower section of its pair finished and serialised mastering behind
speech. Section order is unaffected: an index is bound before its render
starts and the join still walks `0..N-1`. Image cold start is baked: spaCy
`en_core_web_sm` 3.8.0, Kokoro's `config.json` and `kokoro-v1_0.pth` at the
pinned revision, and `bm_george.pt`; `HF_HOME` is set before those layers.
Torch threads are `SOWELL_TORCH_THREADS` (default **4**), applied in
`@modal.enter` before the first load. 4 is about 1.5x faster than 2 at the same container cost. `modal/sowell_bench.py` re-measures it on the
same CPU-only image.

**Kokoro on an L4 (`modal/kokoro_gpu_worker.py`).** A warm 700-character
section measured **0.525 s** on an L4 (RTF 76, af_heart, fp32, torch
2.14.1+cu126) against ~18-21 s on CPU, but a cold start is a median 27 s and
was 84-112 s on 4 of 10 measured starts. The image is the CPU fleet's
Dockerfile built with `TORCH_INDEX=cu126 TORCH_CUDA=1`; **no CUDA wheel exists
for the CPU fleet's torch 2.15.0**, so the GPU image pins 2.14.1, and the
class refuses to boot when `torch.cuda.is_available()` is false rather than
falling back to the CPU graph. So the L4 is **never on the first-audio
path**: section 0 and section 1 always render on the CPU fleet. A book over
5,000 words warms the L4 beside those opener sections. While that warm is
in flight the pool holds only the two opener lanes, and sections 2+ stay
unclaimed. Once the warm reports ready, later claims move to the L4. A
failed warm restores the CPU lane budget. A book whose GPU is not ready
finishes on CPU. It is its own Modal app, not a class on `echomancer-sowell`,
because that app is CPU-only by construction (its image has no CUDA wheels and
`modal/test_sowell_image.py` fails if the source mentions a GPU). Same image,
same contract, same `SOWELL_TOKEN`, fp32 only — fp16 produced non-finite audio
in the L4 probe. `min_containers=0` and a 5 s `scaledown_window`, so an unused
GPU leaves nothing running. `KOKORO_GPU_URL` + `KOKORO_GPU_TOKEN` enable it
on a torch or ONNX worker (`KOKORO_LOCAL=1` keeps every section on this
host). `KOKORO_GPU=0` is the rollback. The L4 take is accepted when
`x-kokoro-engine` is `gpu` and `x-kokoro-runtime` is `torch`, even if the
CPU fleet is ONNX. A book over 5,000 words warms the L4 beside section 0
(`probeKokoroGpu` with a 120s wait, unawaited). While that probe is in
flight `laneBudget` is the two opener lanes, and `claimNext` does not
take section 2 or later, so those sections are free for the L4. Sections
0 and 1 stay on CPU. After the L4 is ready, new claims go to the L4 and
`laneBudget` is the L4 fleet cap (default 8, fair-shared across GPU
books on this worker). A failed warm restores the CPU lane budget. A
claim that finds the fleet full waits for a slot. A 429 waits and
retries the L4. A hard miss (5xx, timeout, network, header mismatch)
keeps the rest of the tick on CPU and restores the CPU lane budget.
Rolling master adoption loads that job's master `cpu_tasks` in one
query, publishes only `done` rows while the pool is speaking, and walks
the lowest indexes first in passes of 32. Claimed tasks are not HEADed
on that poll; the tick-end recovery pass still adopts a file written
after `started_at`.
Drew `DREW_PROSODY_RULES` still needs a torch CPU fleet for the sections
that stay on CPU: Modal ONNX refuses G, and the local opener skips Drew
while G is on. The L4 can apply G.

**Drew speed:** Drew renders at Kokoro speed **0.88**. The app sends 1.0
for natural pace and the container applies 0.88 **once**
(`scripts/sowell/drew.py` → `drew_speed`, `DREW_NATIVE_KOKORO_SPEED`).
`DREW_APP_SPEED_MAX` stays 1.0 so the slowdown is not applied twice.
`initialNarrationSpeed` returns 1.0 for Drew, and the per-section
`calibrateNarrationSpeed` step is skipped for `provider: "drew"`
(the same exemption Paradee has). Do not apply 0.88 in TypeScript as well —
`drewKokoroSpeed` exists for tests and the `x-kokoro-speed` check, not as a
second multiplier on the request. On the ONNX graph, 0.88 is only about
5–6% longer than 1.0.
The take-home cache key names the runtime, the Kokoro speed
(`-torch-speed0.880` or `-onnx-speed0.880`), and the pronunciation id
(`-g2plex1`). Drew stores a take only when `x-kokoro-speed` and
`x-kokoro-runtime` match that key. Every Kokoro voice (Drew, Esther,
George, Walter) also requires `x-kokoro-pronunciation` to equal
`PRONUNCIATION_ID`. A missing header is an older image, and that audio
is not stored under the new key. Style row 300 is unchanged. The listen
speed picker (`ec-player-speed`, 0.8–1.5) is playback rate and is separate
from this generation speed.

**Kokoro pronunciation:** `scripts/sowell/pronounce.py` runs before misaki
on every Kokoro path (ONNX and torch). It folds typographic quotes
(U+2018/2019/201C/201D, and ― ‖ when they are used as quotes) so a curly
don't stays one word, splits a glued letter-number token (`CS183` → `CS 183`),
and speaks a roman outline heading at the start of a line (`I.`, `II.`, `IV.`)
as `One.`, `Two.`, `Four.`. A pronoun I in running text is unchanged.
`PRONUNCIATIONS` is checked before misaki `us_gold`. Add a lowercase key
there and bump `PRONUNCIATION_ID` together with
`KOKORO_PRONUNCIATION_ID` in `src/lib/tts/kokoro-pronunciation.ts`.

**Section joins:** `JOIN_SILENCE_KEEP_MS` is 225 ms per edge on a sentence
or mid-paragraph join, and `JOIN_PARAGRAPH_SILENCE_KEEP_MS` is 300 ms on a
paragraph or chapter join. A paragraph fade is limited to the silence on
both edges, so it does not run into the next word. The PCM concat and the
disk finalize use that keep. The mastered MP3 copy-join leaves a longer
pause in the copied body and fades only its last window; shrinking that
window clicks a clean splice.

**Drew prosody G:** sentence-type F0 rules (`scripts/sowell/prosody_rules.py`,
variant `G_rules_phrase`) are off unless `DREW_PROSODY_RULES` is set on the
take-home worker. The flag is Drew only. Walter and George ignore it. It
does not add a model pass: the same `KPipeline.infer` runs, and the rules
edit the F0 tensor that forward already produced. Constants are hardcoded
(`ACCENT_K` 0.7, `DECL_ST` 3, short exclamation +4 st, long +1.5 st, yes/no
rise +7 st). Do not read those from the environment. With the flag off the
request omits `prosody` and the cache key stays
`drew-kokoro82m-ft-stageA-step00900-style300-` plus the runtime,
`speed0.880`, and `-g2plex1`. With it on, the body is
`prosody: "G"` and the key gains `-prosodyG`. The container applies G only
when that field is present; its own env cannot rule a take cached as
unruled. Deploy the Modal app that honors the field before setting the flag.
Style row 300 is unchanged. Mr., Mrs., Ms., Dr., and etc. are not sentence
breaks: those lexicon phonemes have no period, and splitting the words
there would mark the rest of the sentence as a statement and drop a
yes/no rise or an exclamation. A curly apostrophe is the same first word
as an ASCII one, so What’s stays a yes/no question. The picker sample
stays the unruled file until it is re-recorded after the flag is on.

**Stored Andrew / Ava / Libby / Ryan / Michelle (Edge TTS) caveats:** server synthesis talks to
Microsoft Edge’s undocumented Read Aloud websocket (`speech.platform.bing.com`,
same family as `edge-tts`). No Azure Speech key. Microsoft can change,
rate-limit, or block this path; if it dies, swap `src/lib/tts/providers/edge.ts`
for Azure or another adapter. Do not show raw Microsoft voice ids in customer
copy.

**Clara (curated Fish stock, unlisted):** `src/lib/tts/curated-fish-stock.ts`
still resolves her reference for a book already stored as Clara. New picks
and new job requests that name Clara use Esther once that endpoint is set,
and Libby until then. Synthesis for a stored Clara
job uses `fishTtsProvider` **with** `reference_id`. Do not send OpenRouter
catalog UUIDs.

**Cleanup:** there is no model call anywhere on the book path. `deterministic-clean.ts`
is the only clean: it drops sequential page numbers, Gutenberg boilerplate, and
an exact running header that sits above or below a page number at least five
times, then normalizes numbers and abbreviations, leaving chapter headings as
written. A take-home script is frozen from that clean alone —
`buildAndPersistFrozenScript` calls `deterministicCleanText(rawText)` and keeps
going. A `listen-cleaned.txt` or `listen-prep.json` an older deploy stored is
no longer read, and nothing writes either name. The 24.8 s model wait that
preceded `sections.json` on `job 252d55ad` cannot come back: no pass is
scheduled, no chunk is retried, and no book is requeued for a skipped clean.
PDF running heads and page numbers are removed at extract time from pdf.js
positions (`pdf-furniture.ts`). A repeated edge line drops when it sits outside
the body block. Blank pages do not set that block, and tops that jitter by a few
points still count as one edge. A line inside the block stays, including the
extra last line of a longer page. Page numbers that share an offset drop even
when they sit one line below the text. Font size keeps a line only when it is an
outlier in its group. A bare or numbered chapter, lecture, or letter heading
stays unless that exact line repeats. Page numbers follow the page offset even
when the box is taller than the body on that page. Roman folios use the same
offset check. Edge lines only are kept for the pass. EPUB guide hrefs are full
paths compared exactly. An empty fragment is ignored, and cover/nav files are
not put back when the filter matches nothing. Nested `toc`/`loi` sections are
removed, including `imprint`. Dedication and epigraph stay.

**Randolph:** removed from the picker and from synthesis. A saved pick or a
new request that names Randolph or Google Cloud TTS uses Andrew. A book
already stored as Randolph still plays and downloads. Those files are not
rewritten and are not spoken again. Do not show `en-GB-Neural2-O` in the picker.

**Fish voice cloning:** set `FISH_API_KEY` → upload a sample on `/dashboard/voice`
→ Fish trains a private `reference_id` → clone appears in the picker (`clone:<uuid>`,
provider `fish`). Synthesis for clones uses the **direct Fish API** (not OpenRouter),
because private reference ids are account-scoped. Samples presign → PUT R2
→ `POST /api/tts/clones` `{ uploadId }` (never a fat Vercel body). See
`POST /api/tts/clones/upload`.

### Self-hosted clone (S2-Pro on Modal)

**`S2C_ENGINE` is the decode path, and it defaults to `v9`.** `v9` is the
behaviour the deployed app has today; `v10` is this branch's speedup work
(bucketed batch width, unit work-stealing, four coarse pre-warmed KV buckets,
the rewritten fast-transformer step, streamed codec/encode/R2). A plain
`modal deploy` therefore changes nothing about how a book sounds. It is read at
import, pinned into `_BUILD_ENV` and `S2C_BUILD`, and never re-read per request,
because a snapshot must be built for the kernels it will run.
`scripts/s2/staging-env.sh` sets `v10` on the staging app only.
`modal/test_s2_engine_switch.py` asserts the v9 defaults, including the 128-token
KV rounding and the upstream fast-transformer call.

**v9 is a separate loop, not a set of flags.** `_render_legacy` is PR 283's
decode loop transcribed: lane `r` owns `slots[r]` for the whole call, units run
in index order, nothing is work-stolen, and `_prefill` runs the fast transformer
at `width=BATCH` exactly as the deployed code does. All of that decides the
audio — the sampler draws from one batched RNG stream, so a lane assignment or a
prefill width that differs consumes different random numbers. `modal/test_s2_legacy_identity.py`
imports PR 283's module **out of git** and compares the first frame's tokens and
the RNG position after a prefill, not source text.

**Tests that need the pinned upstream source fail rather than skip under
`S2B_REQUIRE_FISH_SOURCE=1`.** `scripts/s2/fetch-fish-source.sh` puts it at
`.fish-speech-src`, `scripts/s2/check-test-prereqs.py` reports what can run, and
`.github/workflows/modal-tests.yml` runs the suite CPU-only with enforcement.

One frozen Modal app, `min_containers=0`, up to `S2C_MAX_CONTAINERS`
independent **one-GPU** containers. Four lanes = four containers; multi-GPU in
one container is not used because Modal documents GPU memory snapshots as
generally incompatible with it. The code default is `S2C_MAX_CONTAINERS=1`, so a plain `modal deploy` does
not open a fleet. **Production is pinned to one container in code**:
`container_limits` ignores `S2C_MAX_CONTAINERS` (and forces
`buffer_containers` 0) when the resolved app is `echomancer-s2-clone`,
unless `S2_ALLOW_PROD_CAP_ABOVE_1=1`. A staging env file copied onto a
production deploy therefore cannot open a second H100, which is how the
2026-11-22 incident got one requested while the first container was still
compiling. Production `echomancer-s2-clone` stays
`min_containers` 0 and `max_containers` 1. Raising that cap needs explicit
owner approval. `scripts/s2/set-live-autoscaler.py` refuses to apply a
cap unless `--max-containers` is passed (`--brake` sets 0). On production
that flag is 1. When `--print-max` cannot read the live autoscaler for
`echomancer-s2-clone`, it prints 1 and does not use `MODAL_S2_MAX_GPUS`.
Staging still uses that lease count. `scripts/s2/post-deploy-cover.sh`
restores at most 1 on production unless `S2_ALLOW_PROD_CAP_ABOVE_1=1`.
The script does not deploy and does not wipe snapshots, and it
is still not an agent command.
`/ready` still reports the deploy-time value, so the printed settings are
the check. `min_containers` stays 0. `@modal.concurrent(max_inputs=2)`
lets one `render_batch` and one light input (status, cover, prewarm, or a
stray short web POST) share that GPU. A second render waits on the GPU
thread. It does not open a second container. A web handler still answers
429 immediately, so it does not hold the device. With
`MODAL_S2_CONTROL_URL` set the worker never POSTs the GPU web endpoints:
every render is `s2_control` → `render_batch.spawn`. A 429 `lane_busy`
body stays a
busy-not-cold backstop.

- **A warm container is not a free container.** `/ready` reporting
  `warm_containers > 0` means some container finished restoring. Spare
  warmth is `warm_containers` above the other live `modal_gpu_leases`
  rows: a container that finished and is not held by another book. The
  next book's first call uses that spare instead of paying a restore,
  including a book that has not heard a container of its own. A container
  already counted in the leases is busy, and that call stays on the
  restore budget so it does not arm the 400s warm wait against a new
  restore. A book's first call with no spare uses the restore budget
  (150s, or 75s for first audio). The same spare check keeps a busy
  container off the 400s wait. A miss sets the 30s
  backoff on that book only. A backoff that posted no rows waits out
  the rest of that 30s, so pressing go while prewarm restores still gets
  first audio in about 68s. A first-light timeout waits out the rest of
  the restore budget plus the opening section (~106s), so the retry finds
  the container still warm. A later warm call waits the warm HTTP budget
  (400s), so the next POST does not overlap a handler that is still
  rendering. That wait also starts `clone_wait_started_at` (an existing
  value is kept). Once `MODAL_S2_DEFER_MS` is spent the book fails with "The voice engine didn't start. Try again." It does not switch to Fish. A published section clears the stored clock and the
  in-memory copy, so a later timeout in the same tick does not switch a
  book that already published. The process-wide backoff is only when the
  probe sees zero warm containers and no other call in flight (or the
  call has no job id). A client timeout does not re-POST those sections
  in the same dispatch: the sync handler keeps rendering, and this
  process does not cancel it. A missing ready URL stays "not proven
  warm" for a book that has not heard its own container.

- **One narrator per book.** OmniVoice is the default clone engine when
  `OMNIVOICE_TTS_URL` and `OMNIVOICE_TOKEN` are set (GPU serverless, L4 or
  A10G, `min_containers` 0, idle `scaledown_window` default 10s and clamped
  to at most 10, `max_containers` default 2). The image bakes the weights
  and the FlashInfer kernels, and the class memory-snapshots that load
  (GPU snapshot unless `OMNIVOICE_GPU_SNAPSHOT=0`). Opening the create
  page or the voice page with a saved clone posts one `{warm:true}` only
  when that person is signed in. That page-open hold is 60s after the
  container is ready. A release stops the hold only when no visible tab
  remains. A tab that is visible again, or an action warm, clears the stop.
  Selecting a clone, uploading, or Make lengthens it to the
  2.5 minute hold, and that hold stops the same way. A stock or Kokoro
  pick does not post. A reload, a re-selection, or another tab joins that
  warm instead of starting another container. A status probe that does
  not answer keeps the 3-minute claim. The new-book click still warms
  CPU. The container still scales down 10s after the last ping, and
  `min_containers` stays 0.
  The opening dispatches are one row each: a call that renders one of the
  first `OMNIVOICE_OPENING_SOLO_SECTIONS` (2) sections the listener is
  waiting on always goes alone, whatever its index. It is not "section 0":
  when section 0 is already stored, the next tick's opening call is
  section 1, and batching it with 2–6 stalled playback right after the
  ~7.8 s opening on `job 252d55ad` (a batch returns only when every row
  finishes). Every later dispatch sends `OMNIVOICE_BATCH_SIZE` sections
  (default 6, max 8, the container's `BATCH_MAX`) in one `generate`, which
  upstream decodes as one batch across rows — the parallel path that a
  per-section POST loop was paying for one at a time (85 s across five
  sections on that job). The count is of sections **delivered**, not GPU
  calls posted: the follow-up is posted as soon as the previous body is
  read, which is before that body has been paused, cached and mastered, so
  a counter of posts called the second call a head while nothing was
  playable yet. The next POST starts only after
  that body is read, so a second container is not opened and `max_inputs`
  stays 1. Each of the first `OMNIVOICE_OPENING_SOLO_SECTIONS` MP3s is stored
  for playback without waiting on the Modal CPU master; later sections
  still master, and each mastered section is adopted the moment its own
  file lands rather than at the end of the
  page, so playback is never held behind the slowest row of a batch.
  The reference download
  starts beside the GPU warm, and a warm whose tab hid is still joined if
  that restore is in flight. A hold that already ended starts one
  `{warm:true}` at the beginning of the book, overlapping the reference,
  and the head section is the next input on that container.
  A long row is split by this worker, not by upstream, at **sentence**
  boundaries into pieces of `PIECE_TARGET_S` (15 s) and never past
  `PIECE_MAX_S` (25 s), using the model's own duration estimate so the
  window follows the reference's pace. Upstream's long-form path is not
  used because both halves of it are wrong for a book:
  `chunk_text_punctuation` treats `.,;:!?` — commas included — as split
  points, and `cross_fade_chunks` ramps each piece's tail to **zero**,
  inserts 0.1 s of digital zeros (`silence/3` of its 0.3 s default), then
  ramps back in. That is the 0.09–0.12 s / −180 dB dip heard 11–14 times
  per section on `job 252d55ad`. Rendering the row as one pass instead is
  worse: the same payload and seed that measured **0.981** Whisper
  similarity with upstream's chunking measured **0.013** as a single 172 s
  pass. Pieces go out as rows of the same `generate` (in pages of
  `BATCH_MAX` when a section splits wider than that), and `join_pieces`
  joins them with an equal-power `cos`/`sin` crossfade over the same 0.1 s
  window, so the boundary sums instead of dipping. Per-piece
  `fade_duration`/`pad_duration` are passed as 0 so a piece arrives at full
  level; one fade covers the joined row's outer edges. Upstream's own gate
  (`audio_chunk_threshold`) is derived per call from the longest piece,
  because its estimate is relative to the reference and a fixed value could
  let a piece reach its comma splitter. The piece recipe is
   `omnivoiceCacheVariant`'s `-p15-25j0.1-t`, so a take from the stitched or
   single-pass recipes is not replayed. The `-t` is the trailing-tail trim:
   before the join, every non-final piece loses the breath after its last
   word (`trim_trailing_tail` in the worker). That breath is 0.3–0.45 s at
   4–8 dB under speech. The gate is 4 dB, so a shallower ending stays. The
   walk follows the breath's own level and stops at a frame quieter than
   that breath, which is a final consonant, then keeps one 0.1 s crossfade
   of the breath. Speech level is the 90th-percentile frame RMS and the
   tail is the median of the last 0.5 s. The final piece is never trimmed.
  Each OmniVoice section shortens a silence longer than 0.65s to 0.65s (0.5s
  when the pause style is sparse) and trims the ends. That keep length
  is part of the section cache text, so a sparse take is not replayed
  as a normal one. Each clone stores one OmniVoice reference. It runs from the first
  transcribed word to the last sentence end (. ? or !, with any closing quote)
  that finishes within 20 s, plus the speaker's own pause up to the next
  word, so the model never hears a sentence cut off. A sample with no
  sentence end in that window ends on its last word that fits and that
  word's pause, and the log says which (ends_on=sentence|word). A sample
  that ends inside the cap is used up to its last sentence end; if all of
  it is used, the clip is the whole file. The transcript is exactly the
  words inside the cut. Nothing in the rule depends on the sample being 20 s
  long. The model preprocesses the prompt (preprocess_prompt=True, the
  upstream default). The pace is measured once per clone, at reference
  build, by one worker call (measure_pace): the model's own duration
  estimator on the clip against the same estimator on the whole sample,
  both preprocessed the same way, with the whole transcript and the real
  token counts. The ratio does not depend on the book's text. It is stored
  on the row (omnivoice_pace) and is the request speed, clamped to 0.75-1.0
  by the existing request range. A cut that is the whole sample has pace 1
  and calls nothing. If the call cannot be made, the book renders at 1.0
  and the next use measures again. A row without a pace rebuilds, including
  by the backfill (OMNIVOICE_REFERENCE_VERSION 6). The book does no pace work.
  Alignment waits 120s and retries once. If it still has no words, the
  book uses the proportional silence trim and logs a warning. The sample
  is decoded to WAV before transcription, so an m4a file is seekable. The
  reference is transcribed by Cohere Transcribe 2 Nano (verbatim, word
  timestamps) in `scripts/cohere-nano/cohere-reference.py`; section QA stays
  on Whisper base. The stored 0.85
  clone default is not applied. A different stored speed is a choice
  and can only slow that pace. The speed is part of
  the section cache variant (`-trim-ref6-pe-...-spd`). The wave and the per-section
  publish read build that key with one function, so a stored 0.85 or 1.0
  does not miss the take the wave just wrote, and an explicit speed is
  the same number on both sides. The text sent to OmniVoice is
  the frozen section after `normalizeNumbersAndAbbreviations`. Fish
  performance tags are not sent, and
  the section cache key is that same string. Starting at section index 2,
  transcript QA runs after the section is stored, on a worker queue of at most two local Whisper jobs
  (`OMNIVOICE_QA_CONCURRENCY`, otherwise one or two sized to the CPU).
  A full queue skips that section. The tick does not wait for it before
  the next GPU call or before first audio. `TTS_SECTION_QA_ENABLED`
  does not turn it off. `OMNIVOICE_SECTION_QA=0` does. A skip or repeat
  of six or more words, or word error over 15%, re-renders that section
  once in the background. The lease is read before that POST and again
  before the upload. The upload and the `segments_json` duration write
  both require the same lease token. A lost lease drops the render and
  does not replace the file. A 429 waits (`OMNIVOICE_QA_BUSY_BACKOFF_MS`,
  default 30s, three times) and does not spend that retry. Silence, or a
  duration more than 25% short of the calibrated rate, is not stored. A
  long take is kept. The swap is refused when the rolling or finished
  `full.mp3` already contains that section. Otherwise the new duration
  is written on the section and the file is replaced when playback has
  not reached it. Cancel and drain abort that book's
  in-flight OmniVoice fetches, and a follow-up that finds the lease gone
  stops only that job. A take that is still
  long after that is kept. A take that is far too short, silent, or
  truncated is spoken again. `jobs.provider_pin` (`omnivoice` / `modal` /
  `fish`) is written once and wins over `CLONE_TTS_PROVIDER`. A book already
  pinned `modal` stays on S2. An OmniVoice failure fails the book with
  "The voice engine didn't start. Try again." The pin stays `omnivoice`.
  It does not move to Fish or S2. A client
  timeout does not: the container keeps rendering until its 600s cap, and
  the book stays on OmniVoice until that cap has passed (a second POST
  would be a second GPU). After `MODAL_S2_DEFER_MS` of those timeouts the
  book fails the same way. Fish being configured does not change that. A pinned
  book passes `allowFallback: false`, so a section call does not quietly
  change voice; the tick does the rewrite. `drama3` is still *read* so a
  book stored under it keeps working, but it is resolved to `modal` or
  `fish` and never synthesized. Explicit `CLONE_TTS_PROVIDER=modal` forces
  new books onto S2.
- **There is no substitute voice.** S2-Pro speaks a book pinned to S2, and
  direct Fish speaks a book pinned to Fish or requested with
  `CLONE_TTS_PROVIDER=fish`. Neither is a fallback for the other. Once the
  existing defer is spent the book fails; it is never handed to a different voice. `src/lib/tts/providers/openrouter-clone.ts`
  is deleted, and `takehomeCacheVariant` has no `drama-3` branch.
- **A user book never pays for a snapshot build, and never waits through one.**
  `assertModalCloneReady` refuses to place a GPU for a book when `/ready`
  **proved** the pool cold (`ready: false` plus `warm_containers: 0`), and
  that refusal is a placement miss (`scope: "snapshot-build"`): the book parks,
  the defer clock starts, and it reaches the documented Fish fallback instead
  of buying minutes of H100 time. `MODAL_S2_ALLOW_SNAPSHOT_BUILD=1` restores
  the old behaviour deliberately. A probe that cannot answer (no URL, 404 from
  a pre-`/ready` build, `warm_containers` absent) is *not* proof, so those
  builds keep the old "let the call decide" path. The off-path warm
  (`MODAL_S2_WARM_HOOK`) owns builds, and `first-light` no longer extends its
  HTTP wait to the proxy ceiling for a started placement: it extends only to
  `MODAL_S2_PLACEMENT_BUDGET_MS`, so a started build cannot hold a book for the
  full 542 s.
  This is the corrected 2026-11-22 cause. `ta-01M80H03GZTB0KX9RYYN37XGSR`
  started at 02:22:39 with "Creating GPU memory snapshot", loaded weights at
  02:23:47, then spent ~7.5 min capturing ~72 GB of GPU memory. It **never
  restored and never served the book**, and billed 9.70 GPU-minutes; a second
  container restored from that snapshot at 02:31:32 and was cancelled. The
  containers answering `POST /` every ~3 s were the tiny web-front containers
  (0.125 CPU / 256 MB) answering worker health probes, not an idle GPU. A
  restore is ~57 s; a build is 9–10 min to first audio and about $0.70.
- **A placed container that produces no audio is bounded.** The first-audio
  watchdog (`src/lib/tts/providers/modal-clone-watchdog.ts`,
  `MODAL_S2_FIRST_AUDIO_MS`, default 240 s, floor 90 s, `0` disables) trips
  when the clock is spent **and a GPU container was placed** — restoring *or*
  building. It must not require "restored": a build publishes no heartbeat, so
  a restored-only rule would wait forever on exactly the incident above. On a
  trip the worker cancels the stored Modal call (that releases the H100),
  `haltBook`s the job, and fails it with a message that says whether the engine
  was still starting up. A pool with nothing placed does **not** trip: that is
  a capacity queue, which parks and falls back.
- **`/ready` reports `starting_containers`.** `_running_count()` minus the warm
  count, so "nothing placed" is distinguishable from "an H100 is building a
  snapshot". `status()` also reports `rendering_since`, `snapshot_trim` and the
  selftest's `vram_reserved_gb`.
- **The worker's `/health` is front-door only.** It now says so (`scope:
  "front-door"`, `engine: "see the Modal app's /ready…"`). Treating it as
  engine health is what made a build look like a healthy idle GPU.
- **Cold is not failure.** `/ready` reads container heartbeats of the current
  `S2C_BUILD` and reports "a container finished restoring", not "a runner
  exists". A cold pool throws `ModalCloneColdError`; the tick releases the
  lease, sets `clone_wait_started_at`, and parks the book. Sections keep their
  attempts. Only after `MODAL_S2_DEFER_MS` (default 25 min) does the book fail. `MODAL_S2_DEFER_MS=0` fails it on that tick.
- **Cold is not a 500.** A bare HTTP 5xx is `ModalCloneProviderError`, not a
  cold placement: it gets one extra take and then the container's own message
  is surfaced. It parks on the same defer clock and then fails the book, so a broken deploy never fails a book with "Modal clone already
  retried".
- **Reference decode never uses PyAV.** `torchaudio.load` is PyAV-backed on
  this image. `s2_contract.decode_reference_samples`
  reads WAV with the standard library and everything else through ffmpeg
  (already in the image for section MP3s), and `reference_float_samples`
  resamples for the codec and for Whisper. `modal/test_s2_reference_decode.py`
  decodes real fixtures for every container and fails if either library
  reappears there.
- **A book never builds a snapshot.** One placement may wait the restore
  budget (`MODAL_S2_COLD_WAIT_MS`, default 150 s, hard ceiling 180 s — under
  an 8 min compile and under the proxy's ~542 s kill). Past that the HTTP
  wait is dropped (`ModalCloneColdError` `scope: "placement"`). A gateway
  miss is retried once. Production stays at `max_containers` 1, so that
  retry queues on the same GPU and does not open a second one. A client
  timeout does not: the handler is still rendering. A warm-budget timeout
  parks for that HTTP wait (400s). A first-light timeout parks for the
  rest of the restore plus the opening section (~106s). A backoff that
  posted nothing parks for the remaining 30s. The same wait starts
  `clone_wait_started_at` when it is unset. A published section clears that
  clock, including the copy this tick is holding. Repeated timeouts still
  fail the book once `MODAL_S2_DEFER_MS` is spent. Fish is not that path. A real cold probe does too. A positive hold leaves the
  row `processing` with a lease token nobody holds and `lease_expires_at`
  at the same instant as `sched_not_before`. The VM claim waits for an
  unexpired lease. A claim that selects `queued` rows and `processing`
  rows whose lease has already expired, and does not read
  `sched_not_before`, skips that sealed lease. A zero-hold park stays
  `queued` so the VM drain can reclaim it.
  A probe
  that says the pool is empty is `scope: "pool"` and is not retried into more
  waits. `boot=` is not this rule: it cannot say `compiled`, and a restore
  often reports `unknown` (pid 2 both before and after). Wall time is.
- **One H100 per book.** `min_containers` stays 0. A book does not keep a
  GPU waiting, and it does not open a second one for itself.
  `planModalCloneBookWave` sends one call at a time. Another book, from
  any user or the same user, queues on that same GPU and never opens a
  second one. `echomancer-s2-clone` stays `max_containers` 1 until the
  owner approves a change. `MODAL_S2_MAX_GPUS` (default 20) and `MODAL_S2_MAX_GPUS_PER_USER`
  (default 5) are worker lease counters. They do not raise the Modal
  autoscaler. Those counts
  are rows in `modal_gpu_leases`, renewed by the take-home heartbeat and
  deleted when the tick ends or the worker shuts down. A dead worker stops
  heartbeating and the row expires, so the GPU is not stuck. Past either
  ceiling the oldest waiter shares the oldest holder's GPU (that user's
  oldest holder, when only the per-user ceiling is full) through
  `chooseCloneGpuTurn`. Younger waiters queue. The first call of a book is section 0, cold-sized
  (`modalLaneCharCap`, 8,000 characters, restore budget). A batch returns
  every row together, so the time until the next audio is the whole call.
  After first light a short book is one call. A long book takes a 1–2
  minute page, then a 5–6 minute page, then even pages that fit the warm
  character cap, the transport's body limit, and the 400s wait, with a
  minute of margin. It is not sized so playback at 1.5× stays ahead. `cloneGenerationMs` uses that shape: `MODAL_S2_NARROW_FPS`
  (default 60, about 2.8× and ~44 chars/s) for one row, `MODAL_S2_WIDE_FPS`
  (default 190, about 8.8×) at four rows, then the 24-row smoke (528
  chars/s, about 33×) at 24 rows. Two and three rows interpolate between
  one and four, and five through 23 interpolate between four and 24. A
  call is never planned faster than its largest row at the narrow rate.
  Transfer is 12s per 43,907
  characters. Each call stays under the ~542s proxy kill
  (`MODAL_S2_BATCH_SIZE`, default 24, max 32, is the row ceiling). Cold
  first light stays one small section. Clone section 0 is about 1,500
  characters. At the narrow rate the cold wall is about 75s including
  restore and transfer. The abort grows with that work, so the call still
  fits. A second section of about 700 characters still fits in that opening call;
  a longer second section waits so first audio stays the opening. Later
  sections come from the book's length, inside 2,500–6,000 characters.
  The listen buffer is still reported. It does not choose the page.
  A listener at 1.5× can catch the playhead on a wide call. That is
  accepted. A gap longer than the scaledown hold
  (`MODAL_S2_WARM_HOLD_MS`, default 10s, under the 15s autoscaler target)
  is one cold-sized call again, then the even pages resume.
  Warmth is in-process memory: a worker restart costs one cold call.
  Production `echomancer-s2-clone` stays `min_containers` 0 and
  `max_containers` 1. A second book queues on that same GPU and does not
  open another container. `MODAL_S2_MAX_GPUS` (default 20) and
  `MODAL_S2_MAX_GPUS_PER_USER` (default 5) count worker leases. They do
  not raise the container cap. Raising `max_containers` needs explicit
  owner approval. One `synthesize_batch` still has one reference and one
  seed, so rows from two books cannot share a call until the container
  reads a reference per item. That is a Modal redeploy.
  `MODAL_S2_MIXED_BOOK_BATCH` defaults off and the tick does not send
  per-item references. The overflow partner's first call is still one
  section, even on a warm pool.
- **Rows per call, not lanes, is the throughput knob — but a call must also
  finish.** A container decodes every row of a call in one batch. The HTTP wait is
  **400s** (`MODAL_S2_WARM_WAIT_MS`), under the proxy's ~542s kill.
  Section width comes from the book's length (`planCloneSectionChars`),
  inside 2,500–6,000 characters, and the packer still closes on a
  sentence. Section 0 stays about 1,500 characters and goes alone. A book of 20,000
  characters or less (the hitch line) puts the remainder in one call.
  A longer book takes a 1–2 minute page, then a 5–6 minute page, then
  even pages as close as the transport allows to 24 rows and about 3.5
  minutes. Call widths of that steady stretch differ by at most one row.
  The warm character cap is one batch of the widest section (24 × 6,000),
  then the wait and the body. 24 rows of a 3.5 minute page are about
  98 MiB of 128 kbps MP3 and about 130 MiB of base64, past the 80 MiB
  JSON ceiling. The bitrate stays 128 kbps: the app loudnorms and
  re-encodes from this file, and 64 kbps is the rate that dulls speech.
  The container uploads each MP3 to R2 and returns `storage_key`. The
  JSON is then a few kilobytes. Until `/ready`
  reports `audio_transport: r2` the worker stays inside the 80 MiB body. That deploy is required for the 24-row page and
  wipes GPU snapshots; it is not part of a worker restart. A container
  with no R2 env keeps returning `audio_b64`, and the worker still
  accepts that field. Do not set `MODAL_S2_AUDIO_TRANSPORT=r2` on the
  worker before the deploy: the old container would be asked for a
  body it cannot return. VRAM is the same at either section length: the
  container's cache is batch 32 by sequence 4,096, and a row holds one
  unit. `MODAL_S2_WARM_LANE_MAX_CHARS` can only lower the cap.
- **A staged take is not rendered again.** The batch is 24 sections and the
  publish window is 8. `S2 lane staged` is
  written only after a row comes back, so a repeated line is another
  synthesis (the stored duration can change), not a cache read. The tick
  renders only indexes that miss `takehomeSectionCacheKey` and masters the
  already-staged prefix while that render is in flight. A tick that starts
  with an empty cache still publishes one window of 8 after the GPU returns.
  Playback order is unchanged: publishing stops at the first index that is
  not cached yet. Retry rows are not reused. Modal does not receive
  `narrationSpeed`, and a clone tick does not calibrate it, because that
  moved the cache key off the take that was just staged.
- **A cold call is capped by the wait it can be granted, not by a made-up rate.**
  `modalLaneCharCap` is the generation budget (`MODAL_S2_COLD_WAIT_MS` minus a
  70s restore+prep margin) times 100 chars/s, and it lands on **8,000
  characters** at production defaults. That cap is the first call and any call
  after the container has scaled away. It is not the cap for a call whose
  container has already answered — that one uses `modalWarmLaneCharLimit`.
  `modalLaneCharCeiling` bounds even `MODAL_S2_LANE_MAX_CHARS`, so an override
  can only lower a cold lane. A warm call waits the full 400s.
- **A row must fit too, so later sections stay inside 2,500–6,000 characters.**
  No packer or retry can rescue a row
  larger than a call. `planCloneSectionChars` chooses the width from the
  book's length. Section 0 stays about 1,500 characters. A single cold row still fits 6,000
  characters inside the 180s abort and rejects 6,400, so 6,000 is the top
  of the range. `MODAL_S2_SECTION_CHARS` (default 4,000) is the width a
  caller uses when it has no total. Warm calls add rows. The inline body
  ceiling, not a fixed page of fourteen, decides how many of those rows
  fit. A clone book frozen wider
  than the cold-safe cap is **re-packed once, only while nothing has been published**;
  an outline already inside 6,000 is kept. An outline with
  a ready section is kept so published timestamps never move.
- **A 32-row page is gated on `/ready`, not on the deploy.** The worker only
  widens a steady page past 24 rows when `/ready` reports **both**
  `audio_transport: "r2"` and `max_batch_items >= 32`
  (`modalCloneBatchRowsForTransport`). Against the live v9 container it plans
  ≤ 24 inline rows, so a worker deployed before the Modal app cannot collect
  `422 batch_too_large`. A cold pool reports neither and the last note stands,
  so a book does not re-plan at half width every time it parks. Within the
  worker, an `r2` page's object reads are bounded-concurrent (`mapPool`, 8) and
  the per-object delete is not awaited: an awaited DELETE is a round trip of
  idle GPU time, and an orphan is swept by the bucket's `s2-takes/` lifecycle
  rule while a thrown delete would fail a section that is already rendered.
- **The 33x baseline is still what the planner assumes.** Engine work that has
  not been measured on a GPU cannot move `MODAL_CLONE_FULL_BATCH_CHARS_PER_SECOND`
  (528). A v10 page is therefore *over*-estimated in wall time, which is the safe
  direction. Calibrate
  from a staged A/B (`docs/s2-gpu-staging-runbook.md` §9a) with a ~15% margin.
- **A multi-section call that misses its budget is split, not resent.** A pack that did not
  fit is a rate miss, not a restore: dispatch retries **one section** and
  leaves the rest for the next tick, and never kicks a snapshot compile for
  it. A warm miss also forgets the warmth bit, so the retry is cold-sized.
  Only a **single-section** placement that never came back on a cold wait is
  a compile. `::cover` waits while an S2 flight that already has a
  function-call id is `running` or `still_live`, because that id is the input
  still compiling. A flight with no id yet does not block cover for other books.
- **Section 0 goes first, alone.** Nothing is playable until section 0 is, and
  a container answers a whole batch of rows together — so a fan-out that
  batches section 0 beside a neighbour holds the first audio back until that
  neighbour is done too. The first tick that can deliver it renders section 0
  on one lane, publishes it (master, upload, `segments_json`,
  `first_section_at`), and only then starts the ramp on that same GPU.
  If section 0 cannot be placed, the ramp is skipped. A pool that just
  missed one restore will miss a wider call too. `MODAL_S2_FIRST_LIGHT=0`
  skips the dedicated section-0 call. The tick is then one cold-sized call,
  or the same buffer ramp if the pool has already answered. It does not
  open four containers. Section 0's take is cached under
  `takehomeSectionCacheKey(index, attempt)`, which owns the section-0
  `balanced` latency and the per-engine variant; the lane prefetch and the
  per-section read must both use it, or a prefetched take is stored where
  nothing looks for it.
- **Section 0 gets a shorter pack abort, and a longer placement wait.**
  `MODAL_S2_FIRST_LIGHT_WAIT_MS` (default 75s, clamped to and never above
  `MODAL_S2_COLD_WAIT_MS`) is still the pack cap. A 7,700-character opening
  does not fit it. The HTTP wait on that first call is separate:
  `MODAL_S2_PLACEMENT_BUDGET_MS` (default 360_000, six minutes), floored at
  the 75s pack abort and capped at the proxy ceiling (542s minus 60s,
  482s). The fetch stays on
  that same call. If the probe says the container has started, the fetch
  is not aborted and is not cancelled; the timer extends toward the proxy
  ceiling. A call that is still pending when the budget ends is cancelled
  only if it never started (`mayCancelAbandonedModalCall`), and the job is
  sealed for another placement budget so the retry does not POST a second
  GPU. A confirmed gone call may POST again. An in-flight render for the
  same job reattaches to the open promise. The park after a miss is the
  rest of the cold wait plus opening generation at the narrow rate, about
  98s, not a second placement. The player and library say "Starting voice
  engine" while a clone book is processing with no section yet.
- **An S2 book does not transcribe.** No Whisper process and no whisper CPU
  task on any section, including section 0. Silence, a duration more than 25%
  off the calibrated rate, and a truncated take retry once before the section
  is published. A book pinned to Fish still transcribes. Loudnorm
  still runs on the app: `MODAL_S2_MASTERING` is −19 LUFS / −3 dBTP, not the
  stock −16 / −1.5 pass. The container's spectral chain is not that loudnorm.
- **The reference download overlaps packing.** `loadCloneReference` starts as
  soon as the voice id is known, beside `buildAndPersistFrozenScript`, so a
  warm GPU does not wait on the sample. A book already pinned to Fish does not
  download it. (A legacy `drama3` row is re-pinned before this point, so it
  follows whichever real engine that resolves to.)
- **The OmniVoice reference is built when the clone is saved and again when a take-home book is created.**
  `completeStoredClone` and `POST /api/jobs` call `prepareCloneReferenceForUse`.
  The worker builds it inline (`prepareOwnedOmniVoiceReference`). A serverless
  caller waits until `POST /clone-reference-prep` is accepted (202); the worker
  then cuts in the background. The caller does not need `OMNIVOICE_TTS_URL` —
  that lives on the worker — and it does not fire the POST without waiting,
  because a frozen isolate drops the handoff and the cut then runs at text
  split, in front of section 0. The cut, the Cohere transcript and the measured
  pace are about a minute of CPU work on a cold sample. Best-effort: a failure
  leaves the clone saved and the first use builds the reference again, and
  `isCurrent` rebuilds it after an `OMNIVOICE_REFERENCE_VERSION` bump with no
  book-side work.
- **The book's render is one container.** With `MODAL_S2_CONTROL_URL` set,
  every render (batch, single section, preview) is `s2_control` →
  `render_batch.spawn`. The worker does not POST `synthesize` or
  `synthesize_batch` on the GPU class, and a protocol mismatch does not
  fall through to those hosts. `status()` from cover, restore_check, and
  prewarm is a light input. `@modal.concurrent(max_inputs=2)` lets it share
  the container with `render_batch`, so it does not open a second H100.
  A prewarm that times out cancels with `terminate_containers=False`, so
  it does not kill the book's GPU. Extract, the voice list, and the tick
  do not call `prewarmModalCloneSnapshot`.
  `POST /clone-prewarm` still answers and starts nothing. A stock-only
  account never starts a GPU. Concat, saved-raw mastering, a fish pin, and a
  tick whose sections are cached do not either. The first call pays the cold
  figure, about **68s** (57s restore + 14s synth + ~2s loudnorm). Later calls
  stay on that same container while the worker posts them back to back.
  `min_containers` stays 0. A placement that already missed its restore
  budget does not kick `::cover` for that book while its flight is `running`
  or `still_live`. Once the flight has a function-call id, that call also
  blocks cover for every other book.   The book path is submit-then-poll on
  the CPU endpoint `s2_control` (`MODAL_S2_CONTROL_URL`): it spawns the H100
  with `S2CloneWorker().render_batch.spawn` (the class is instantiated
  first; a method read on the Cls raises), returns the FunctionCall id
  before any waiting, and Stop
  cancels that id on the same CPU host. Brake, restore, and the container
  count are the same endpoint and the same bearer, scoped to the app that
  function was deployed as. The worker does not run the Modal CLI. Poll and
  cancel never enter the GPU
  class. A batch body uses that host whenever the URL is set. A cold start
  retries the same idempotency key until the control deadline. A timeout
  with no HTTP status that ends with no id is `submit_unconfirmed`: the
  attempt does not move, the next tick posts that same key, and
  `{lookup:true}` reads the Dict without spawning. That case fails only
  after three empty lookups or 135s, and that failure looks the key up
  once more so a late id is stored for cancel. A completed HTTP 5xx is
  the function answering, so the spawn did not happen. Those retries stay
  inside the 45s deadline, then the section and the book fail with
  "The voice engine didn't start. Try again." The book does not stay on
  "Starting the clone voice…". NotFound stays on that key. After the render wait plus 30s
  it settles like `expired` and cover is free. The synchronous GPU post is
  used only when the control URL is unset. A control body that names a
  different protocol is an error. It is not posted to the GPU web
  endpoint. A `{text}` body is rejected while control is set; the caller
  sends a one-row batch. Deploying
  this app rebuilds the H100 snapshots, because `render_batch` is on
  `S2CloneWorker`. Run `scripts/s2/post-deploy-cover.sh` (`::restore_check`,
  one cold restore at `max_containers` 1) after that deploy, then restart
  the worker. The compile-cache volume (`echomancer-compile-cache`) keeps
  Inductor, Triton, and the torch mega-cache across that rebuild, keyed by
  torch version, GPU name, compute capability, `S2C_ENGINE`, and a stamp of
  `s2_batch.py` plus the codegen flags. A run is readable only after
  `finish` writes `current.json` (after self-test). A partial or corrupt
  tree is not deleted. A corrupt mega-cache is left in place and is
  passed to torch as bytes, never as a path. torch 2.15 returns None for a
  bad payload instead of raising; that None is a failed load. The cache
  directory is set on the process environment before the load, because
  `cache_dir()` reads `TORCHINDUCTOR_CACHE_DIR` on every call and
  `populate_cache` writes there. A lock or a temp file is not an artifact.
  Inductor and Triton files already in that published run are still used.
  A new run is created only when those directories have no artifact. Two compilers
  write distinct run directories. `Volume.commit()` runs inside `@modal.enter(snap=True)`;
  `reload()` is not called. A stamp that cannot be read does not share a
  key. `S2C_COMPILE_CACHE=0` skips the volume. An empty cache compiles the
  ordinary way and `finish()` logs `compile_cache hit=miss`. A restore
  reprints that report as `compiled=no compile_s=na` with
  `snapshot_compile_s` holding the build's number, so a healthy container
  is not logged as a fresh compile.
  **`hit` means the mega-cache was installed, nothing else.** A published
  run whose loader failed (the 2026-11-22 `TypeError: a bytes-like object
  is required, not 'str'`, book `f452bc31`) logs `hit=miss
  fallback=mega-corrupt reuse=yes`: the Inductor/Triton tree beside the bad
  file is still read, and the line says the load failed. A published tree
  with no mega-cache file is `fallback=mega-absent`, also `hit=miss`. Do
  not fold `reuse` back into `hit`; that is what made a failed load look
  like a warm cache while the container compiled for eight minutes.
- **Finish the compile off the book path.** When a placement misses the
  restore budget, the worker kicks `modal run modal/s2_clone_warm.py::cover`
  unless that book's flight is still `running` or `still_live`, or any S2
  flight already holds a function-call id. That kick is one RPC
  `status()`, with no proxy limit, if `MODAL_TOKEN_ID` or
  `MODAL_S2_WARM_CMD` is set. `MODAL_S2_WARM_HOOK=0` disables the kick. That
  process may sit through a compile so the variant gets a sticky
  snapshot; the book does not. After a deploy, run
  `scripts/s2/post-deploy-cover.sh` (`::restore_check`): one placement,
  and if that placement compiled, one cold restore after scale-to-zero.
  Judge it by wall time (`placement_kind`) and `graphs=ok(N)` /
  `graphs=recaptured(N)` with N greater than 0, not by `boot=restored`. A different H100 worker
  variant still builds its own memory snapshot; the volume cache is what
  keeps that from repeating the full Inductor compile. Scale-to-zero
  does not invalidate a snapshot; a redeploy does. HTTP still cannot
  finish a snapshot.
- **One GPU thread owns the CUDA context.** A restored snapshot is pinned to the
  thread that owned it when it was taken. Modal serves a sync
  `@modal.fastapi_endpoint` on a fresh worker thread per request, and a
  `cublasCreate` there fails with `CUBLAS_STATUS_ALLOC_FAILED` while `.remote()`
  keeps working. `@modal.enter(snap=True)` starts a `GpuExecutor`
  (`s2_contract.py`), does all CUDA there, and every handler submits through
  `_run_on_gpu`. Never call `self.engine.*` from a request handler, and never
  call `_resolve_reference` off that thread. A container that still answers
  429 is `ModalCloneLaneBusyError` (busy, not cold). The deployed class does
  not send a second input to a busy container. `engine.selftest()` runs at boot so the
  allocator paths are proven on both the compile and the restore path.
- **`boot` says what a container can prove, not what it assumes.** There is no
  `compiled` value. Do not infer a compile from `compiled_at` or the process id: Modal runs the app as pid 2 before and after a restore. `boot` is `restored` only when the host monotonic clock
  went **backwards**, which proves the image resumed on a different, younger
  worker; otherwise it is `unknown`. Modal's own log line
  (`Restoring Function from memory snapshot`) is the authoritative record, and a
  container can never measure its own restore duration — time the first cold
  HTTP call from outside. `snapshot_age_s` is reported only for a proved restore.
- **`/ready` counts live containers only.** A container refreshes its heartbeat
  on a timer (not only when it serves a call), so `S2C_HEARTBEAT_TTL` can be
  short (90 s) without dropping a warm idle container, and `@modal.exit()`
  removes the entry as soon as it stops. An ungraceful kill is bounded by the
  TTL. `warm_containers` can still exceed `max_containers` for a moment during a
  replace — that is genuinely two live containers, and it is documented in the
  runbook rather than hidden.
- **Each Modal endpoint is its own hostname.** `@modal.fastapi_endpoint` serves
  at the root of `https://<workspace>--<app>-<fn>.modal.run`, so there is no base
  to append paths to. Configure `MODAL_S2_TTS_URL` (batch, the GPU render),
  `MODAL_S2_CONTROL_URL` (CPU submit/poll/cancel, optional until the app
  that serves `s2_control` is deployed), `MODAL_S2_SYNTHESIZE_URL` (single,
  optional), and `MODAL_S2_READY_URL` (probe, optional). A URL with a path
  is rejected by both the client and `scripts/s2/staging-smoke.mjs`; `ready`
  and `s2_control` are never derived from the batch URL.
- **History re-anchors to the row's first take, not the previous one.**
  `history_anchor(…)` in
  `s2_contract.py` returns **only the row's first turn** for every later
  unit. `HISTORY_TURNS` stays 1 and the prompt shape is
  unchanged (reference + one turn + new text). `HISTORY_ANCHOR_FIRST=False`
  restores the upstream last-turn behaviour. Do not trim a take to a short
  audio tail; a mismatched prompt produces degenerate output.
- **Pauses are a ladder, but the unit *count* is what a listener hears.** Silence is inserted at **unit boundaries only**, and the model's own
  gap is stripped by `_trim_silence` first, so the inserted value **is** the gap
  a listener hears. There is one width authority, `UNIT_MAX_CHARS = 560`, and no
  packing target. A paragraph under the ceiling is **one generation**; a longer
  paragraph is cut into the fewest, most even sentence-aligned takes the ceiling
  allows. The pause ladder is `CLAUSE_PAUSE_S` 0.22 s for a forced mid-sentence
  break, `SPLIT_PAUSE_S` 0.40 s after `. ! ?`, and `PARAGRAPH_PAUSE_S` 0.96 s
  at a paragraph end. An unknown kind gets the clause gap.
- **The ceiling is set by the model's frame cap, not by taste.**
  `UNIT_MAX_CHARS` and `MAX_NEW_FRAMES` (1,024 in `s2_batch.py`) are a pair: the
  codec emits `44100 / 2048` ≈ 21.5 frames/s, so a take that runs past
  **~47.6 s** hits the cap, is reported `truncated`, and the section is retried
  and then fails. At a deliberately pessimistic 13 chars/s (slower than any
  narration this pipeline produces) 560 chars is 43.1 s ≈ 928 frames. A test
  reads `MAX_NEW_FRAMES` out of source and fails if the ceiling stops fitting.
  Raising the cap needs a measured GPU run plus a snapshot rebuild, so it is not
  bundled with a quality change.
- **A row's last take gets no inserted pause.** The section is crossfaded into
  its neighbour by the app, and the take already ends where the model stopped
  speaking, so a trailing paragraph-length block of digital silence was up to
  0.96 s of nothing in front of every join.
- **The cache identity is the narration recipe, not a hand-bumped version.**
  `takehomeCacheVariant` returns
  `s2-pro-modal-${cloneNarrationRecipeId()}` — `u560-m260-p220-400-960-a1`:
  the unit ceiling, paragraph-merge width, pause ladder and history anchor, and
  nothing else.
  Do **not** put a deploy id or git SHA in it: those change on releases that
  cannot alter a sample, and would throw away thousands of sections of paid GPU
  time. `clone-narration-recipe.test.ts` parses `modal/s2_contract.py` and fails
  if the TypeScript mirror drifts, so a recipe change cannot ship without moving
  the key with it.
- **There is no generation allowance on the clone path.** There is no character cap. `MODAL_S2_USER_DAILY_CHARS` and `MODAL_S2_GLOBAL_DAILY_CHARS` are inert. Do not reintroduce a cap. `usage_logs` still records `modal_s2_clone`, and a failed insert is ignored. Real provider auth, quota and billing errors
  remain real errors and surface with the provider's own message.
- **`ready` means the whole book.** Assembly requires every index; a book with
  holes is published `failed` with `"N of M sections could not be narrated… not
  a complete audiobook"`, `progress < 100`, and its audio files intact.
  Download of those files is still allowed. The player does not play a
  failed book, including the parts list.
- **The section cache is ON in production and was OFF in tests.** The harness
  disables it unless `TTS_SECTION_CACHE=1`, so the clone **lane staging** path
  (render a section into the cache, then let the per-section path publish it)
  had no test at all. `src/lib/tts/process-job-completeness.test.ts` and the
  acceptance test set it to `1`. Do the same for anything touching clone
  staging or cache identity.
- **The unit splitter is total, and lives in `s2_contract.py`**, so it is
  testable without a GPU (`s2_batch.py` imports `modal`, and the repo's
  `modal/` directory shadows the package on a laptop). `split_long_text`
  escalates paragraph → sentence → clause → word → raw slice, always returning
  units at or under `UNIT_MAX_CHARS`. The clause pattern is a zero-width lookbehind over `, : ;` and the Unicode
  dash family, so it splits with or without a following space. Tests cover
  `dynamic—something`, every dash variant, no-space punctuation, a 1,000-char
  token, and punctuation-only input.
- **The container's 422 is now a slice, not a raise.** `_section_units` still
  checks for an over-long unit as a guard against a splitter regression, but it
  now hard-slices and logs instead of raising: raising answers 422 for the whole
  section, and the worker drops it from the book. A missing section is a hole a
  listener hears.
- **A finished book skips an unavailable section.** `nextPlayableIndex(…,
  { skipUnavailable: job.status === "ready" })`. While the
  book is still generating the flag stays false, so a section that is merely
  still rendering is never skipped and order is preserved.
- `S2C_BUILD` includes the anchor, pause, unit-ceiling and paragraph-merge values
  and `S2C_VERSION` is 9, so a stale container cannot be mistaken for one running
  this behaviour. `GET /ready` and `status()` also return the whole `recipe`, so
  a book's `x-s2-build` can be mapped back to the unit width it was made with
  without reading the image.
- **Snapshot contents.** `@modal.enter(snap=True)` warms text-only **and**
  referenced forward passes with a deterministic in-process clip, then
  `reset_state()` clears the KV cache and last audio. No customer speech ends
  up in a snapshot. At most one `snap=True` plus one plain `@modal.enter()`.
- **Retries are idempotent.** The seed is derived from `(job, section keys,
  retry epoch)` on the client and again from the call identity in the
  container, so a retry renders a different take while a re-render of the same
  section is reproducible. Section audio is content-addressed in
  `tts-cache/`, and every progress write is lease-conditioned.
- **Batch contract.** `POST /synthesize_batch` rows are
  `{ key, audio_b64, duration_s, units, truncated_units }`,
  `{ key, storage_key, audio_bytes, duration_s, units, truncated_units }`,
  or `{ key, error, error_code }`, plus `build` / `container_id` / `seed` /
  `performance`. The client reads `audio_b64` (still accepts `audio_base64`)
  and a `storage_key` under `s2-takes/<job>/<call>/<item>.mp3`. It fails
  the call if a row has neither audio nor an error. `/ready` adds
  `audio_transport` (`inline` or `r2`). A build that omits the field is
  inline.
- **`modal/s2_contract.py` is stdlib-only** so its rules (empty or silent
  reference, empty transcript, sampling, lane planning, seeding) are testable
  with `python3 -m pytest modal -q`. Keep it dependency-free.
- Staging: `S2C_APP_NAME=echomancer-s2-clone-staging` and
  `S2C_HEARTBEAT_DICT=…-staging` keep it a separate app with separate
  snapshots. `deploy_identity` bakes the app name, the opt-in, the heartbeat
  Dict, and the control Dict into every function env (GPU class, `s2_control`,
  `ready`). A function env replaces the process environment, so a missing key
  made control log the staging app and open the staging Dict.
  `scripts/s2/staging-smoke.mjs` is the HTTP acceptance check; use
  synthetic text and a generated clip only, never a real book.

**Voice from YouTube:** on the Clone screen, paste a link or type a search.
Results stay on the page. An official IFrame player plus a 10–40s range
previews the stretch. The default range is 20 seconds. The two handles sit on a
scrolling timeline, so a long video does not stack them on one point. Dragging
a handle moves only that edge and stops at 10 or 40 seconds. Dragging the span
moves the window and keeps the length. On a source of 30 minutes or more, Fine
tune stays under that timeline. On a shorter source it appears at the first
touch of the timeline and then stays for the rest of that screen. One step
moves the start or the end by one second, and it stops at 10 seconds, 40
seconds, and the ends of the video. A held step stops when that edge cannot
move. The label is one line, the clock span
and "40s max". The label, the clip request, and the worker all use those whole
seconds, and they stop at 40. A new clone is named from the video title (a leading name such
as "Henry Kissinger") or from the uploaded file name, and the list shows
that name without an accent. Accent stays on the stored row and defaults
to American; there is no accent picker. "Use this clip" is
the same on mobile and desktop: it queues the server clip. There is no tab
share and no microphone step. The button says "Fetching the clip", then
"Preparing the voice", with a thin bar that stays short of full until the
clone is ready. Fish `enhance_audio_quality` stays on. A YouTube clip also
sends a nova-3 transcript when that call returns within 3 seconds. An email
in `YT_SERVER_CLIPS_EMAILS` can queue `POST /api/clips`. The queue-time
`videos.list` call also stores the source length on the row
(`youtube_clips.video_seconds`), and the worker picks the Apify actor from
it (`APIFY_TOKEN` on the worker only, never logged). Sources of 30 minutes
or more (`CLIP_SEGMENT_SOURCE_SEC`) go to the segment actor
`entertained_rattlesnake/youtube-audio-segment-downloader` first
(`{ videos: [url], format: "wav", startTime, endTime, transcribe: false }`);
shorter ones go to `utils/youtube-link`
(`{ videos: [{ url, timeframe, audioQuality: "best" }] }`, original
container). The start request does not send `maxTotalChargeUsd`. A classified failure — bot check,
sabr-gapped, timeout, empty or invalid file, wrong duration, or a file past
the 16 MiB cap — falls back to the other actor once; a 402 budget stop does
not. Each attempt has its own wall clock (90s; 180s for the link actor on a
long source), aborts its run on timeout, and logs actor, reason, and
timings. The segment actor reports SUCCEEDED even when the video failed:
its audio and `FAILED_<videoId>.json` live in the run's key-value store, not
the dataset, and a 40 s WAV is ~7.7 MB. An empty dataset with no status
message is classified from the run log. Age, sign-in, bot-check, and
"no usable connections" are restricted and are not retried.
`audio-download-failed` and `sabr-gapped` are transient and retry once.
Clip length is the downloaded file (ffprobe), because the dataset
`duration` is the whole video. Once the run succeeds, the audio download
starts without waiting for the charge; `usageTotalUsd` is read beside it
(or the charge events: `AUDIO_DOWNLOADED` $0.015 plus `AUDIO_LONG_EXTRA`
$0.004 per 10-minute block; `video-started` $0.05 plus
`audio-minute-processed` $0.04 per started minute). A successful download
records at least the floor ($0.015 link, $0.09 segment) when the charge has
not settled. A missing or blocked video fails at no charge. Someone who
cannot use the server clip uploads a file instead. `GET /api/clips` for an anonymous session is `{ enabled: false, reason: "sign-in" }`; the picker says to sign in. A signed-in account that is not allowlisted is `reason: "unavailable"`. The voice page is the one upload control. Search uses YouTube Data API v3 (`YOUTUBE_API_KEY`)
and requires a signed-in `user_*`. An anonymous session is rejected, so a
cookieless request cannot spend quota. `search.list` (`part=snippet`, 100
units) supplies the title, channel, and thumbnail. `videos.list` asks only
for `contentDetails` (1 unit) to read the duration. The same query is cached
for 10 minutes in `youtube_search_cache`. The route still allows 8 searches
per 10 minutes. A pasted link still opens the player when the person is
signed out or the key is missing. YouTube clones store the URL, range, and
consent time, stay private, and are not shareable.

**Fish live preview:** `GET/POST /api/tts/live` proxies Fish’s **HTTP chunked**
TTS (`latency=balanced`) so previews progressive-play without buffering the whole
clip. With `FISH_API_KEY`, Fish catalog voices also resolve to the direct Fish
adapter for listen streams. A saved clone's preview is a **stored MP3** of `PREVIEW_TEXT` spoken by that
clone's Fish reference. `GET /api/tts/clones/[id]/preview` replays a stored
take and never synthesizes. A remembered `preview_storage_path` is streamed only when it is this clone's
fish v2, legacy engine-free, or older s2-pro key. A 16-hex `v` token names
one of those keys. The opening bytes must look like audio: a zero-filled or
non-audio object is refused, and the walk still refuses a silent file. A
token whose object is missing or refused still tries the remembered key
before that walk. The picker does not play this cookie route. `previewUrl`
is `/api/tts/clone-preview/<payload>~<hmac>`. The HMAC key is
`getSessionSecret()` (`SESSION_SECRET`, else `INTERNAL_JOB_SECRET`); no new
env var. The prefix keeps it distinct from a session cookie. Comparison is
`timingSafeEqual`. The path must match
`previews/clones/<id>/<hash>.mp3`. The signature has no expiry. A full read
(`bytes=0-` or no Range) is `public, max-age=31536000, immutable` with
`Vary: Range` and no `Vary: Cookie`. Any other range is `206` with
`Cache-Control: private, max-age=3600`, CDN `no-store`, and `Vary: Range`,
so a Safari `bytes=0-1` probe cannot become the cached object. Rotating the
secret fails a new fetch; a full 200 already in a browser or the CDN can
remain for that year. Bump the media prefix to cut new signatures the same
way. The proxy does not set a session cookie on that path. The authenticated
route stays `private, max-age=31536000, immutable` for a full read, with
`Vary: Range, Cookie` and CDN `no-store`. `202` and `409` stay
`private, no-store`. `GET /api/tts/voices`
returns that signed `previewUrl` when a key is already known, and does not
ask the worker to prewarm S2. The picker preloads the selected clip as
metadata. On 4G it may fully preload that clip and metadata-preload up to
8. Save-data, 2G, 3G, and a browser with no network hint (mobile Safari)
do not preload the list. Selecting a clone does not POST `/api/capacity/warm`.
The first list for an unknown clone stats storage (at most three keys, four
clones at a time) and remembers the hit, or a miss for ten minutes. Later
lists do not stat. The list does not bake. The picker says "Preparing preview…"
only after a 202. A miss enqueues one Fish bake on the worker
(`cloneProviderPin: "fish"`, `allowFallback: false`) and stores it only under
the fish v2 key. The S2 pool is not consulted, so a cold pool cannot block
the preview and the bake does not start a GPU. Creating a clone enqueues that
same bake. An older clone with nothing stored bakes on the first Play, one
at a time. A failure is terminal until Retry, which waits out a backoff.
`GET /api/tts/live` for the same one-liner replays storage or answers
`202` and does not render. Both routes derive the text and speed from
`tts/clone-preview.ts`, so the key always matches, and a clone's fixed
one-liner ignores delivery preferences for the same reason.
Legacy
`fish-narrator` jobs still resolve and use
Fish’s default S2.1 Pro Free voice — **never** send the OpenRouter catalog UUID
(`00a1b221-…`) as native `reference_id`. Clones (`clone:<uuid>`) send the real
account reference. Live errors before audio starts return JSON (not HTML `/500`).
WebSocket `/v1/tts/live` is not used (LLM token streaming only).

A model whose name contains `minimax`, `speech-01`, or `speech-02`, or a voice tagged `hd`, is refused at job create, preview, live, and take-home spawn. There is no enable flag.

## Job flow (take-home)

1. `POST /api/jobs` `{ mode: "stock", jobKind: "takehome", catalogVoiceId, pdfStoragePath }` → `queued` when the text is ready, or `waiting` while the upload is still `uploaded` or `extracting`. The path is owner-checked with `getOwnedUploadByPath` (`pending` and streams stay `TEXT_NOT_READY`). A second tap for the same book and voice returns that live job, including one parked `waiting`. The reservation is `takehome_create_keys` (one statement). Historical duplicate rows are kept. The oldest live row is the one returned. A failed or cancelled book can be created again. Make audiobook opens the player, which shows "Reading your book" and calls `advanceStuckExtract` while it waits. The worker claims `waiting`, returns `deferred` on the first tick (the TTS slot is released, the drain cadence picks it up again), and adopts the upload's failure message if the read failed. `waiting` is not `queued` or `processing`, so a claim that only matches those two statuses does not pick it up. When a read finishes — the VM extract hook, Vercel `extractUploadedDocument`, a stall fail, and the Cloudflare Worker — that upload's `waiting` take-homes become `queued`, or `failed` with the upload's message, and the drain is woken. On the worker the extract child wakes it directly; on Vercel and Cloudflare the same hook now POSTs the worker's `POST /drain` (a body with no `jobId` drains, rather than targeting one book) after it queues the book, so a book does not wait out the 15s poll with its text already stored. The wake is best-effort: a missing or failed worker call leaves the book to the poll. A `waiting` job whose file is already `ready` or `failed` also counts as runnable, so a book created while its file was still being read gets a turn at the next wave even if that handoff was missed. The drain already claims `waiting`.
2. Worker claims the lease and synthesizes a batch per tick, many ticks per invocation. Edge and Google pack toward `ceil(chars / 8)` per section (floor 1,500, cap the voice max — 4,000 for Standard), breaking on a paragraph or sentence. The first section is about 1,500 characters for every provider except Kokoro, including Fish, and it ends on a sentence. Kokoro keeps its shorter opening because a Kokoro section is already under that. A longer opening was past the clone first-light wall. A heading does not close a section until it holds about 1,500 characters; a shorter chapter stays a marker inside the section, and finalize times it from that text offset. Edge and Google run a rolling pool: the tick claims the next claimable index whenever a lane frees instead of waiting on the slowest claim in one batch (`TTS_EDGE_GOOGLE_SECTION_CONCURRENCY`, default 8, up to 16; with a tick deadline the pool keeps claiming until that deadline, and with no deadline a no-deadline tick keeps the fan-out-sized claim budget). Claims are in-memory and every finished section writes `segments_json`, so a restarted worker re-claims only unfinished sections. Fish and clones stay on the account cap (4, or 5 when nothing live is in flight) even when the tick is 8. A Fish book whose pack leaves a short tail after a multiple of 5 folds that tail into the previous section when it is the same chapter and still under the hard max. A 429 or 503 from Edge or Google halves how many of those sections stay in flight; the section still retries with `TTS_RETRY_BACKOFF_MS`. Each finished section is checked while the rest of the wave continues. Transcription is **self-hosted Whisper by default** (`TTS_QA_PROVIDER=local`, `scripts/whisper-qa.py`, `faster-whisper` `base` int8 on CPU): no API key, no per-minute bill, about 5% WER at RTF ~0.02. Kokoro CPU books and S2 clone books do not transcribe: no Whisper process, no whisper CPU task, and no transcript retry. They still retry one take on silence, on a duration more than 25% short of the calibrated characters-per-second rate (a long take is kept), and (clones) on a truncated take. Whisper keeps up with full-book generation and checks whole-book sections from index 2 onward. Indexes 0 and 1 still get duration and silence checks. Hosted Nova-3 QA still covers the opening sections when enabled. `TTS_QA_PROVIDER=deepgram` selects the older hosted `deepgram/nova-3` path through `OPENROUTER_API_KEY` (5s wall cap, worker thread), and `TTS_QA_PROVIDER=off` or `TTS_SECTION_QA_ENABLED=0` skips the check. An unrecognised provider value falls back to `local`, never to the paid endpoint. Local transcription is capped at `audioSeconds x 0.4` wall (10s floor, 180s ceiling) via `TTS_QA_WHISPER_BUDGET_MS`. Duration is read from the MP3 or WAV bytes in process. A repeated or missing run of 6+ words, word error over 15%, or duration more than 25% off the calibrated characters-per-second rate regenerates that section once, then splits at the nearest sentence and keeps the lower-error take. A transcript error, or a wait past the cap, keeps the audio and does not stop the book. When no transcriber can run, the worker logs the reason once (`qa skipped: whisper sidecar missing` or `qa skipped: deepgram needs OPENROUTER_API_KEY`) and finishes the book. One log line per checked section.
3. Progress lands in `segments_json` / `next_section_index`; the job returns to `queued` between waves
4. Each section is mastered as soon as it is synthesized. Ready sections of one book master together, up to that book's fair share of the CPU fleet (default 4, the same fair-slot rule as provider slots). A section is published when its master finishes, and playback stays in index order. Stock, Kokoro (Drew, Heart, Walter, George), Fish, and Paradee use the podcast chain: high-pass, low-mid cut, presence, light de-ess, loudnorm −16 LUFS / −1.5 dBTP, 44.1 kHz mono 128 kbps. A Modal clone section uses the S2 spectral chain (already applied in the container) and loudnorm −19 LUFS / −3 dBTP (`MODAL_S2_MASTERING`). Both graphs insert the shared voice curve (`src/lib/tts/voice-eq.ts`, `TTS_VOICE_EQ=0` turns it off) immediately before loudnorm, in that same ffmpeg pass. Loudnorm is measured, then applied. ffmpeg and ffprobe for that pass are asynchronous, and ffmpeg in flight is capped at the CPU count, so one section's master does not freeze the other sections' QA. True peak at −1.5 keeps a short, peaky take a little under −16; it is not run through loudnorm again. Finish downloads the mastered sections together and packet-copies them. The splice search stops once a frame is comfortably quiet. The mix slice starts on a frame run the indexer accepted: a two-header coincidence inside the first frame is not a cut, and ffmpeg 8 rejects that file (exit 183, invalid data). A candidate that still fails to decode is skipped. When the rolling `full.mp3` already covers every section, finish does not place the Modal concat (and does not wait out `CPU_DISPATCH_ACCEPT_MS`). Those short ffmpeg calls are not held behind the section-master CPU cap. The crossfade is a short re-encode of the join window (under about two seconds), not a second pass over the book. The splice is kept when its sample step matches the audio beside it. A consonant in the window is not a click. A bad frame is skipped. A section that skipped the pass, or a mix with older unmastered sections, still uses the full-book encode. If every section was already mastered and the join still fails, finish crossfades and encodes without running loudnorm again. Frame positions come from the MP3 headers, so a long book does not start one ffprobe per section. A section under four seconds is re-encoded with the same crossfade into its neighbor (the rest of that neighbor stays a packet copy), so one heading does not send the book through the full encode. The fallback encode is limited to the decoded audio, and an upload that already landed is not marked failed when the lease has moved on. DeepFilter opt-in stays on the full encode (`TTS_SECTION_MASTER=0` forces it).
5. Frontend polls and can play ready sections early. When the last section is
   mastered, the job is marked `ready` with `audio_storage_path` still null
   and the lease kept, then `materializeFullAudiobook` runs in that same
   tick. The player already plays section files while `full.mp3` is absent.
   The download route concatenates on demand if the file is missing. The
   join is not detached: dropping the lease would let another worker claim
   the row, and `releaseLease` cannot clear a ready row. If the join throws,
   the book stays ready and the warning is "The full download is still being
   prepared."

## Player shell, speed, and mobile background playback

One `<audio>` element lives in the root layout
(`src/components/playback-provider.tsx`), not on the player page. A route
change must not unmount it. The page calls `setSource(src, jobId)` and
`reportSession({...})`, and on unmount only `detachSession()`: the element,
its `src`, the Media Session metadata, and the action handlers all stay.
`src` is released by exactly three things — the mini player's Close, a
different book's source, and a book that may no longer play. Never on
`pause`, `visibilitychange`, or `pagehide`.

- Media Session: `MediaMetadata` (title, chapter as artist, voice as album,
  `icon-512.png` artwork), `play`/`pause`/`seekbackward`/`seekforward`/
  `seekto`/`previoustrack`/`nexttrack`, plus `playbackState` and
  `setPositionState`. Installed once in the shell
  (`src/lib/player/media-session.ts`), so it outlives the page. The published
  `playbackRate` comes from a ref, because the element listeners attach once.
- A lock-screen Play after the platform freed the buffer re-assigns the same
  `src` to the same element, waits for metadata, seeks to the saved
  position, then plays (`shouldReacquireSource` / `reacquire`). Same
  element, so the session survives. It re-assigns the URL the element
  actually holds, so a `?r=n` cache-bust is kept.
- The playhead keeps saving after the player page unmounts:
  `src/lib/player/shell-resume.ts` writes the same `ec-resume:<jobId>` row on
  the book clock every 5s while the element plays, and on `pagehide` /
  a hidden tab. Exactly one writer at a time — the shell stands down while a
  page report is mounted. Without it, closing the tab from the mini player
  reopened the book at the moment of navigation.
- The element is not routed through Web Audio. Any AudioContext the app
  opens is tracked by `src/lib/player/audio-graph.ts` and resumed before a
  shell Play. Do not add an EQ or gain graph on the media element.
- **Play/pause comes from the shared element, never page state.** The page
  renders `usePlayback().playing`, which the shell derives from the element's
  own events (`elementIsPlaying`). The page report carries the book clock and the transport but **not** `playing`.
  The tap, and every seek or skip, re-reads the element at call time, so a
  handler installed while the book was playing does not start it again after
  a pause. `ended` or a decode `error` is not playing. Re-entry adopts the
  live element (same file ignoring `?r=` and an absolute origin, its part via
  `partIndexForSrc`, playhead, duration). A playhead that is playing, past the
  start, or on a later part is not moved to a stored or server row, and the
  page must never re-point `src` or reload. Paused at the start of that same
  file still takes the stored resume, on the element's own URL.
- The mini player appears only after playback has actually started
  (`started`) and the route no longer matches the book. It is a labelled
  `<section>` with its own measured height as a spacer, above the mobile tab
  bar (whose `[data-tab-bar]` height is also measured, not assumed). It
  reads the playhead from the element, not from a 4 Hz provider state.
- Close pauses first, then drops `src` and sets `playbackState = "none"`, so
  the platform drops the notification instead of leaving a paused session.
  The publishers ignore events once the source is released.
- Listen-time speed is one `localStorage` key (`SPEED_PREF_KEY`,
  `ec-player-speed`) for every book: `src/hooks/use-playback-speed.ts` via
  `readSpeedPref`. A stored value that is not a 0.8–1.5 preset is
  snapped to the nearest one by `normalizePlaybackSpeed`.
- What each browser allows, and the limits that cannot be fixed in a mobile
  browser, are in `docs/mobile-background-playback.md`.

## Job flow (stream)

1. `POST /api/jobs` `{ mode: "stock", jobKind: "stream", catalogVoiceId, ... }`
2. Player opens `GET /api/jobs/[id]/stream` — pipes provider audio, one reader at a time. Live Stream does not drop a leading copyright page, so `stream_cursor` stays an offset into the unstripped text
3. Capped by `STREAM_MAX_AUDIO_SECONDS` / character budget
4. Optional `POST /api/jobs/[id]/takehome` for a full offline copy

## Chapters

**Trust each source's own structure first.** A structured extractor (EPUB,
HTML, PDF, DOCX) returns an ordered **block list** plus chapter markers that
point at **block indexes** (`src/lib/blocks.ts`, `src/lib/block-chapters.ts`).
Character offsets are derived once, in `src/lib/block-projection.ts`, so nothing
searches the prose for a title. `content.txt` is unchanged — the projection uses
the same `normalizeSourceText` + `toSpeakableText` pass. Plain text has no
blocks and keeps the regexes.

- EPUB reads the nav/NCX TOC first and maps each entry to the block its
  `href#fragment` id names. Cover, title page, contents, copyright, licence, and
  colophon entries are filtered.
- HTML uses `@mozilla/readability` for region choice and keeps `h1`–`h6` as
  heading blocks, so a Wikipedia article or a Gutenberg HTML book gets chapters.
- PDF uses the embedded `getOutline()` first, each destination resolved to the
  block on its page whose heading matches. No PyMuPDF.
- Plain text strips the Gutenberg header/footer, keeps the body's headings, and
  a printed contents page may only CONFIRM them. A book with no markers at all
  (Ulysses) gets labelled length parts (`source: "sections"`), never invented
  titles.
- `CHAPTER_CLASSIFIER=1` adds a local zero-shot model
  (`MoritzLaurer/deberta-v3-xsmall-zeroshot-v1.1-all-33`, MIT) for borderline
  heading lines. It is a veto by default; promotion is a separate opt-in. See
  `docs/chapter-corpus-results.md` for the measured numbers.

`scripts/chapter-corpus.ts` reports the corpus; add `--classifier` to measure
the model's effect.

**A valid outline is never sent to the model.** `hasValidChapterStructure`
accepts `epub-spine`, `pdf-outline`, `printed-toc`, `ai`, `docx-heading`,
`html-heading`, `heading-lines` **and `sections`**, so a book the deterministic
detector chapters correctly is not passed to the model. Pass `forceAi` to override (the rechapter script
does). A book with fewer than two detected chapters has no valid structure, so
AI chaptering still runs for genuinely unmarked prose. Printed-contents
lookup is O(entries + paragraphs): `chaptersFromPrintedToc` cleans and
heading-normalises each paragraph once and reuses the arrays.

**There is no model in the chapter path.** A book with no markers gets
labelled length parts (`source: "sections"`). The optional local classifier
(`CHAPTER_CLASSIFIER=1`) is the only model, it runs on the CPU, and it only
vetoes markers the rules already accepted.

**The top level of the outline is the chapter list.** `src/lib/chapter-levels.ts`
decides, from the source's own evidence: its nesting, else sub-section numbering
(`2.1` under `2`), else heading depth (`h1`/`h2` chapters, `h3`+ children), else
Book/Part/Article containers. Sub-headings hang under the chapter as `children`.

`pdfs/<uploadId>/chapters.json` is the one source of truth, written at
extraction (and by text / pasted-link uploads). Alongside it,
`pdfs/<uploadId>/outline.json` stores the extractor's own `ChapterHint` —
PDF outline titles with page indexes, the exact per-page offsets, EPUB
anchors, and printed-TOC lines. It is advisory: `chapters.json` is what the
player reads, and a missing or unparsable `outline.json` falls back to the
old behaviour. Persisting it means a later re-align (freeze,
`rechapter-takehome`) does not have to re-parse the source file.

PDF page offsets are measured exactly while unwrapping
(`unwrapPdfPagesDetailed`) and then *relocated* into the rewritten string by
`src/lib/page-offsets.ts`, which matches whitespace-insensitively and
searches outward from the measured offset. A blank PDF page keeps its slot in
`bodyTextByPage`, because dropping it shifted every later page index and put
outline destinations on the wrong page. Do not replace the relocation with a
probe `indexOf`: the probe keeps the unwrapped spacing, the rewritten text has
paragraph breaks there, and every later page then collapses onto one offset. EPUB reads the NCX / nav TOC
(label = display title, target's first paragraph or `#fragment` text =
alignment anchor, so class-based headings still get their real names); PDF
reads the outline; DOCX reads heading styles, Title/Subtitle, or a run of
short bold lines; everything else falls back to rule-based heading lines.
A printed contents page near the front is the next source when the outline
or nav matches under half its entries: part labels become the display title
(`Part One`), the quoted title and era are an optional `subtitle`, and topic
lines are `children` (`level: 2`) only when a printed page number maps
through the part offset, or the topic title occurs once verbatim in that
part (quotes, dashes, and case folded). A word cluster is not a placement.
A quoted contents line is a topic. Anything else is dropped.
Outline destinations count only when the title text sits on that page and
outside the contents page. A heading paragraph counts, and so does the
same title anywhere in the page after whitespace is folded, including
when a citation sits in front of it. Otherwise the title is searched in
the body and dropped when it is not found. A short numbered line stays
when it is an all-caps section (`3 BERT`) or a decimal heading
(`4.2 SQuAD v1.1`, commas and version tokens included). `5 White` stays
dropped. Appendix lines (`A.2`, `B`, `B.1`) stay their own paragraphs.
Numbered subsections the outline omits are taken from those body headings
and nested under the outline entry they extend. A repeat is skipped only inside the
contents span, or when the same short line repeats at page cadence. Styled
DOCX, EPUB, and outline headings bypass the shape filters. Outline, EPUB nav, and DOCX levels nest the same way
(chapters under parts). Heading-line books stay a flat list. Printed-toc
children are display positions and are not TTS section breaks. Detection
runs before title-casing; ALL-CAPS titles title-case with Roman
numerals kept; titles cap at 120 chars; a label repeated under different
Books / Parts is prefixed (`Book One · Chapter I`); a dense Contents run of
5+ bare labels with no text between is dropped whole. A line that is only
Roman numerals is a contents row. A book-matter word may end with a period
(`Preface.`). An outline matching
under half its entries yields to the printed contents page, then to the
body's own heading lines. Abstract, Acknowledgements, and References stay
when the outline omits them and the body has that heading. One giant title is ignored. A low-confidence
`scripts/rechapter-takehome.ts` re-runs detection and rewrites
`playback-chapters.json`, `section-starts.json`, and the upload
`chapters.json` for a finished job and does not resynthesize. Section
durations are MP3 frame counts (Xing/LAME when the header has one, otherwise
each frame; ffprobe on a local file). They are scaled so the last section
ends on the measured `full.mp3`. A stored `section-starts.json` is kept when
its total is already within 3 seconds of that file. A heading inside a
section uses the speakable text up to that heading (cues and stripped
markup left out, heading pauses and soft-tone cues counted as silence). A
heading within 40 characters of its paragraph start snaps to that start; a
topic phrase deeper in a paragraph keeps its own offset. Section offsets
are relocated into the speakable text first (`relocateSections`), because
packed `charStart`/`charEnd` omit the paragraph breaks between sections. `--asr-snap` is off unless passed, and only runs when
`faster-whisper` or `whisper` is on PATH. It asks for word timestamps, treats a spoken number and its digits as the same heading (`part four` and `part 4`), and places the mark 0.5 s before that word. `--dry-run <jobId>`
reads storage and writes nothing. A real run copies those files to a
timestamped sibling first. On a local disk the ID3 CHAP frames are rewritten
in place when the new tag fits the existing padding. Object storage is left
unchanged, because patching the header would re-upload the book. If the printed-toc path throws, resolution falls
back to exact-key alignment. The deterministic clean never drops a chapter
heading line. At freeze the outline's `match` lines are the chapter markers when
at least half align, and the stored display titles replace the source lines.
`sections.json` is stored before the first synthesis call. The anchored
playback tree is built after that, one chapter per event-loop turn, and
the fold of the speakable text yields before it starts. A later tick, and
finalize, start that walk again when `playback-chapters.json` is missing
and this process has none in flight. Finalize waits for the file before
it times the chapters.
A heading closes the open section only once that section holds about 1,500
characters. Title-page scraps, ISBN, edition, copyright, Library of Congress,
and publisher lines, and one- or two-word or mid-phrase fragments, are not
chapters. A leading copyright page is skipped unless `TTS_SKIP_FRONT_MATTER=0`.
Finalize measures the assembled audio and writes `playback-chapters.json`
with real `startSeconds` / `endSeconds` and `section-starts.json` from that
same join (the job route prefers the playback file; if it is missing and
`section-starts.json` is present, the outline is timed from those starts;
the old char-fraction path is the fallback) and muxes the chapters into the download
as ID3v2.3 CHAP frames via ffmetadata (`-c copy`, no extra encode). A book
with no real chapters keeps the numbered Section list — names are never
invented.

## Book titles

A title the person did not type is the uploaded file's name, so it arrives
written for a filesystem: `the_hobbit_-_tolkien.pdf`. `src/lib/book-title.ts`
is the one place that turns it into `The Hobbit - Tolkien` — no extension, no
underscores, no lowercase slug, title-cased when the name had no capitals at
all. A title a person typed (paste, page title, rename) keeps its own casing;
only a name with an underscore or a document extension is treated as a file
name. `bookTitleFromFileName` runs at `POST /api/jobs`, the rename `PATCH`,
the upload view, and the voice step, and `normalizeStoredBookTitle` runs in
`serializeJob`, so an older row heals on read in the library, player,
download, and Media Session without a write. Do not re-add a per-screen
`replace(/[_]/g, " ")`; call the shared helper.

The player's `h1` and the library row must fit a phone. The heading size steps
down with the title's length (`bookTitleHeadingClass`: `text-4xl` down to
`text-xl`) and wraps with `wrap-break-word`, and the library row clamps to
three lines on a phone with `wrap-anywhere`. A fixed `text-4xl md:text-5xl`
pushed the transport off a 320 px screen for a 150-character title.

## Deleting a job

`DELETE /api/jobs/[id]` soft-deletes first (`deleted_at`, lease cleared,
take-home create key released, queued CPU tasks cancelled) so the book
leaves the library even when storage cleanup is still running or fails. A
running book is set to `cancelled`. A second DELETE from the owner returns
success and purges again. Another session, including on an already-deleted
row, is 404. `GET` and `PATCH` (retry, rename) stay on the non-deleted
lookup, and the retry update itself requires `deleted_at IS NULL`. Storage
cleanup re-reads the row and deletes nothing unless that user still has
`deleted_at` set. It lists `audiobooks/<jobId>/` — the id is a token and the
prefix ends in `/` — and removes those keys with batched R2 `DeleteObjects`
(up to 1,000 keys per call, every batch sent, partial errors thrown once
without the key) after the response, inside the route's 60s `maxDuration`.
A list page is 1,000 keys; a repeated continuation token stops the list.
It does not walk `segments_json`. A key outside that prefix is not deleted.
The `pdfs/<uploadId>/` folder is **shared** — a chapter preview and a full
book are separate jobs over one upload. It is removed only when no
non-deleted job still uses that folder, and only when the uploads row is
this user's or empty. The uploads row goes with it. Playback of a
soft-deleted book is 404, including `/api/storage`. A worker does not claim,
heartbeat, or requeue a deleted row, and a tick that finds `deleted_at` set
removes `audiobooks/<jobId>/` again so an upload already in flight does not
survive the purge. That check is in the worker process: a Vercel deploy
updates the route, and the VM worker has to be restarted before the
in-process stop applies. The Modal CPU image is not part of that deploy.

## Key paths

```
src/proxy.ts # Issues the session cookie
src/lib/auth/{session,guard,google,authjs,identity,actions,sign-out}.ts # Identity + Google + ownership
src/lib/jobs/{serialize,worker-auth,takehome-dispatch,takehome-worker-client,worker-secrets}.ts
src/lib/turso/{jobs,uploads,cloned-voices,clone-uploads}.ts
src/lib/rate-limit.ts # Fail-open vs fail-closed limiters
src/lib/document-formats.ts # Accepted types + upload ceiling (client-safe)
src/lib/clone-sample-formats.ts # Clone sample types + 32 MB ceiling (client-safe)
src/lib/uploads/{extract,http,rate-limit,chapters-store}.ts
src/lib/blocks.ts, html-blocks.ts, block-projection.ts, block-chapters.ts # the block model
src/lib/epub-blocks.ts, pdf-blocks.ts, length-parts.ts, chapter-classifier.ts
src/lib/book-chapters.ts # chapters.json: detection, alignment, display titles
src/lib/source-text.ts # The one paragraph pass for paste, URL, and upload text
src/lib/upload-client.ts # Book + clone-sample presign → PUT storage
src/lib/preview-audio.ts # One preview <audio>; a self-caused pause is not an error
src/lib/tts/
 types.ts, pricing.ts, premium.ts, split-text.ts, speakable-text.ts, normalize-speakable.ts, delivery-settings.ts, narration-script.ts, fish-s2-cues.ts, deterministic-clean.ts, ssml-pauses.ts, narration-pace.ts, eta.ts, section-size.ts
 audio-guard.ts, accent-prompt.ts, preview-text.ts, voice-persona.ts, pcm-wav.ts, crossfade-audio.ts
 standard-voice.ts, curated-fish-stock.ts, browser-speech.ts, edge-tts.ts
 clone-sample-audio.ts, clone-sample-quality.ts, clone-sample-quality-metrics.ts, clone-sample-quality-analyze.ts, fish-clone.ts, reference-quality/{config,dsp,score,models,check,client,remaster}.ts, catalog/{allowlist,openrouter-catalog,voices.json,index}.ts
 providers/{openrouter,fish,edge,grok,gemini,paradee,modal-clone}.ts # no google.ts: Google Cloud TTS is retired; no openrouter-clone.ts: Drama 3 is gone
 process-job.ts, stream-session.ts, concat-audio.ts, stream-finalize.ts, job-scratch.ts, mastering.ts, voice-eq.ts, mastering-worker.ts, schema-migrate.ts
 section-index.ts, section-cache.ts, fish-slots.ts, id3-chapters.ts
src/lib/async-pool.ts # Bounded-concurrency map shared by every worker loop
src/lib/paragraph-spans.ts # Blank-line paragraph offsets, one copy
src/lib/source-text.ts # The one paragraph pass for paste, URL, and upload text
src/lib/player/playback-chapters.ts # Player chapter list + measured timestamps
src/lib/player/playback-speed.ts # Listen-time 0.8–1.5 in 0.05 steps, remembered per browser (not Fish speed)
src/lib/player/player-prefs.ts # The one localStorage preference store (read-along, precise seek, speed)
src/lib/player/media-session.ts # Media Session metadata, action install, position state, source re-acquire rule
src/lib/player/audio-graph.ts # Tracked AudioContexts, resumed before a shell Play
src/components/playback-provider.tsx # Root-layout: the one <audio>, Media Session, mini player
src/lib/player/shell-resume.ts # The shell's own 5s playhead save while no player page is mounted
src/lib/player/seek.ts # ±10s skip (main player and focus) + fine-tune window/grid (not Fish speed)
src/components/player-seek-group.tsx # Seek bar + permanent Fine tune slider
src/components/player-speed-control.tsx # Cycle label + chevron rate list
src/worker/takehome-server.ts # Always-on Whole-book HTTP + drain loop + POST /extract
scripts/oracle/ # VPS worker bootstrap (install-oracle.sh, pm2, smoke)
src/lib/jobs/dispatch-extract.ts # Worker / Vercel extract dispatch (not the VM)
workers/extract/ # Cloudflare Worker extract host
workers/takehome/Dockerfile # VM image (ffmpeg + deep-filter)
docker-compose.yml # Optional Docker path (pm2 is primary)
WORKER.md # VPS + pm2 + Caddy (`worker.echomancer.xyz`) runbook
src/app/api/pdf/upload/          # JSON presign
src/app/api/pdf/upload/[id]/     # complete + poll
src/app/api/pdf/upload/[id]/object/ # local PUT (dev/tests only)
src/app/api/text/upload/ # Paste text or a public URL (same content.txt ownership shape)
src/app/api/auth/[...nextauth]/ # Auth.js Google OAuth + CSRF
src/app/api/auth/logout/ # Sign out → fresh anon cookie
src/app/api/tts/{voices,preview,live,clones,clones/upload}/
src/app/api/tts/clones/[id]/preview/ # Stored clone clip; never synthesizes
src/app/api/jobs/[id]/{stream,process,takehome,download,cancel,markup}/
src/app/api/cron/process-jobs/
src/app/dashboard/{voice,queue,player/[id]}/
src/test/{setup-env,harness}.ts # In-memory libSQL + temp storage
TECHNICAL_DESIGN.md # Update on relevant changes
```

## Env

```bash
# ── Identity (REQUIRED in production) ──────────────────
SESSION_SECRET=... # Signs session cookies; falls back to INTERNAL_JOB_SECRET
AUTH_SECRET=... # Optional; Auth.js reuses SESSION_SECRET when unset
AUTH_GOOGLE_ID=... # Google OAuth client id
AUTH_GOOGLE_SECRET=... # Google OAuth client secret
AUTH_URL=https://echomancer.xyz # Canonical origin for Auth.js callbacks and emailed sign-in links
RESEND_API_KEY=... # Optional: email sign-in links. Needs AUTH_EMAIL_FROM too.
AUTH_EMAIL_FROM=... # e.g. Echomancer <login@echomancer.xyz> (domain verified in Resend)

# ── TTS Providers ──────────────────────────────────────
OPENROUTER_API_KEY=... # Leftover catalog and section transcript QA (same key on the VM)
FISH_API_KEY=... # Required for Fish voice cloning + cloned-voice synthesis
# FISH_API_BASE_URL=https://api.fish.audio # optional override
# YOUTUBE_API_KEY=... # Data API v3 search on the Clone screen (Vercel). Signed-in users only. search.list is 100 quota units; videos.list is durations only. Not used to download audio.
# YT_SERVER_CLIPS_EMAILS=you@gmail.com # Allowlist for server-side YouTube sections. APIFY_TOKEN stays on the worker only.
# FISH_S2_PERFORMANCE=1 # Off unless set. Fish sections get validated S2 tags from lexical cues in the text. No model call, and nothing to read first. Hosted sampling stays at the API default.
# FISH_S2_HOSTED_SAMPLING=1 # Separate from the tags. Sends MODAL_S2_SAMPLING (default 0.9,0.9) on the hosted Fish body. Off, because 0.9 adds clone variance on untagged sentences and was not measured as safer than the API 0.7/0.7. The self-hosted container already uses 0.9.
# CHAPTER_CLASSIFIER=1 # optional local zero-shot model for borderline plain-text heading lines. CPU, ~13 ms/line. Vetoes only.
# CHAPTER_CLASSIFIER_VETO_BELOW=0.22 # heading score below which an accepted marker is dropped
# CHAPTER_CLASSIFIER_PROMOTE_ABOVE=0.72 # score above which a rejected line is added (needs CHAPTER_CLASSIFIER_PROMOTE=1)
# ECHO_OPERATOR_TOOLS=1 # production master switch for Fish markup. Off until set.
# ECHO_OPERATOR_USER_IDS=user_... # preferred. Durable ids (not the Google subject). Operator can read any job.
# ECHO_OPERATOR_EMAILS=you@gmail.com # only a verified Google email on users.email. Empty allowlist denies.
GEMINI_API_KEY=... # Optional direct fallback (Gemini TTS)
GEMINI_TTS_MODEL=gemini-2.5-flash-tts
XAI_API_KEY=... # Optional direct fallback (Grok TTS)
XAI_TTS_URL=https://api.x.ai/v1/tts

# ── Clone generation: no allowance ─────────────────────
# There is no character cap. MODAL_S2_USER_DAILY_CHARS and
# MODAL_S2_GLOBAL_DAILY_CHARS are inert. Do not reintroduce a cap.
# usage_logs still records modal_s2_clone, and a failed insert is ignored.
# Real provider auth, quota, and billing errors still surface as errors.
# MODAL_S2_PLACEMENT_BUDGET_MS=360000 # First-light HTTP wait. Floor is the 75s pack abort. Ceiling is 482s (542s proxy minus 60s).
# MODAL_S2_NARROW_FPS=60 # 1-wide codec fps (~2.8×, ~44 chars/s). Wide batches interpolate up to MODAL_S2_WIDE_FPS.
# MODAL_S2_WIDE_FPS=190 # 4-row codec fps (~8.8×). A 24-row call uses the 528 chars/s smoke, not this fps.
# MODAL_S2_BATCH_SIZE= # Explicit rows per call, 1–32. Unset: 32 only after /ready reports r2 AND max_batch_items >= 32, else 24.
# OMNIVOICE_BATCH_SIZE=6 # Sections per OmniVoice GPU call after the head section (1–8). The head (lowest missing index) always goes alone.

# ── Clone engine on the Modal app (deploy-time; baked into S2C_BUILD) ──────
# S2C_ENGINE=v9 # v9 (default) is the deployed behaviour. v10 is the staged speedup path.
# S2B_BUCKET= # 0 restores stepping S2B_BATCH rows per call
# S2B_WORK_STEAL= # 0 restores one unit at a time per section
# S2B_PIPELINE_CODEC= # 0 restores serial codec → encode → upload
# S2B_CODEC_TUNING= # 0 keeps weight_norm and rebuilds the codec's causal mask
# S2B_FAST_DECODE= # 0 calls upstream's fast-transformer step and sampler
# S2B_BATCHED_PREFILL= # 0 prefills one lane at a time
# S2B_EOS_CHECK_EVERY= # host sync interval; v9 used 8, v10 uses 16
# S2B_DAC_MICRO_BATCH= # codec micro-batch; v9 used 8, v10 uses 16
# S2B_KV_BUCKET=128 # v9's graph rounding. v10 uses (512, 1024, 2048, 4096)
# S2B_SDPA_DECODE=1 # OPT-IN folded-GQA SDPA decode attention (measure it)
# S2B_TOPK_FAST_SAMPLE=1 # OPT-IN top-k-block sampling (same distribution, different rounding)
# S2C_CPU=8 # worker CPU threads for the encode/upload pools; 4 extra cores < 5% of the H100
# S2C_APP_NAME=echomancer-s2-clone-staging # a SEPARATE app; a bare deploy lands here now
# S2C_ALLOW_PRODUCTION=1 # required to target PRODUCTION, even with S2C_APP_NAME set;
                         # a deploy wipes every GPU snapshot of the app it targets.
                         # s2_contract.resolve_app_name is the one rule the service,
                         # modal/s2_clone_warm.py and scripts/s2/check-input-queue.py use.
# S2B_REQUIRE_FISH_SOURCE=1 # make the upstream numeric comparisons FAIL rather than skip
# S2B_FISH_DIR=/path # the pinned fish-speech checkout (scripts/s2/fetch-fish-source.sh)
# S2C_HEARTBEAT_DICT=echomancer-s2-clone-heartbeats-staging # its own registry
# S2B_BATCHED_PREFILL= # 0 prefills one lane at a time

# ── Workers ────────────────────────────────────────────
INTERNAL_JOB_SECRET=... # Required — protects /api/jobs/[id]/process
CRON_SECRET=... # Required — protects /api/cron/process-jobs
TTS_SECTIONS_PER_TICK=8 # Edge/Google claim budget. Kokoro lanes ignore it. Fish stays at 5.
TTS_EDGE_GOOGLE_SECTION_CONCURRENCY=8 # Edge/Google sections in flight. 1–16. Fish ignores this.
# TTS_QA_PROVIDER=local # local (self-hosted Whisper, default) | deepgram (Nova-3 via OPENROUTER_API_KEY) | off
# TTS_QA_WHISPER_MODEL=base # base | small. int8 CPU. ~5% WER at RTF 0.02
# TTS_SECTION_QA_ENABLED=0 # skips section transcript QA entirely (`qa skipped: disabled`)
# TTS_SKIP_FRONT_MATTER=0 # Read a leading copyright / ISBN / Library of Congress page. Unset: those notice lines are left out of narration.
# REFERENCE_QUALITY_GATE=0 # Vercel kill switch. Unset: worker POST /reference-quality scores the clone sample. 0 skips the gate (cloning proceeds).
TTS_WORKER_WAVE_BUDGET_MS=240000 # Vercel fallback wave clock
TTS_VM_WAVE_BUDGET_MS=900000 # Always-on VM wave clock
TTS_TAKEHOME_FANOUT= # Optional pin; default 4 if live Fish is in flight, else 5
TTS_CRON_JOBS_PER_RUN=3 # Fallback cron batch size
TTS_LEASE_TTL_SECONDS=90 # Lease lifetime between heartbeats
# MODAL_S2_FIRST_AUDIO_MS=240000 # No-first-audio watchdog, measured from this tick's first call.
 # Trips once a GPU container was PLACED (restoring or building a snapshot):
 # a build publishes no heartbeat, so "restored" cannot be the condition.
 # Floor 90s (above MODAL_S2_FIRST_LIGHT_WAIT_MS), ceiling 1h. 0 disables the trip.
 # On expiry: cancel the stored Modal call (releases the H100), then fail the book
 # with a message that says whether the engine was still starting up.
# MODAL_S2_ALLOW_SNAPSHOT_BUILD=0 # Off: a user book is never the call that builds a GPU
 # snapshot. A provably cold pool parks the book and the off-path warm owns the
 # build. Set 1 only to restore the old behaviour deliberately.
# S2B_SNAPSHOT_TRIM=1 # Return allocator-cached blocks to the driver before the
 # snapshot is captured (inside @modal.enter(snap=True)). 0 is the size A/B.
TTS_POLL_NUDGE_BUDGET_MS=0 # Production: polls are read-only. Do not synthesize on GET /api/jobs
TTS_MAX_TICKS_PER_WAVE=40
TTS_RETRY_BACKOFF_MS=1000
WORKER_URL=https://worker.echomancer.xyz # Vercel → Caddy on the VPS
WORKER_SECRET=... # Shared with the VM (falls back to INTERNAL_JOB_SECRET)
EXTRACT_WORKER_URL=https://echomancer-extract.<account>.workers.dev # Fallback only, when WORKER_URL is down
EXTRACT_WORKER_SECRET=... # Bearer shared with the Worker; falls back to INTERNAL_JOB_SECRET
# EXTRACT_NODE_CONCURRENCY=1 # Warm extract children on the VM. Separate from WORKER_CONCURRENCY. 1–4.
# EXTRACT_NODE_HANDOFF_SECONDS=75 # Cloudflare fallback with no content → Node if it has not already had two attempts, else Vercel
# EXTRACT_CF_RESEND_SECONDS=45 # One Cloudflare re-send before that handoff
# EXTRACT_NODE_HEARTBEAT_STALE_SECONDS=180 # No Node heartbeat → retry once, then Cloudflare, then Vercel
# EXTRACT_NODE_HARD_CAP_SECONDS=1200 # Wall clock from the first accept
# EXTRACT_MAX_ATTEMPTS=4 # One counter across Node, Cloudflare, and Vercel
# EXTRACT_CHILD_MEMORY_MB= # Optional V8 old-space cap for the extract child. Parent heap flags are always kept.
# EXTRACT_CHILD_RECYCLE_MB=1024 # Replace a warm child after a read that leaves the heap this high
# EXTRACT_CHILD_TIMEOUT_MS=600000 # Kill a warm child that has not finished one extract. The upload then follows the stall path.
# TTS_MASTER_SKIP=1 # disable the second-pass remaster (the delivery encode still runs)
# TTS_SECTION_MASTER=0 # finish the book with the full loudnorm encode (rollback)
# TTS_VOICE_EQ=0 # omit the shared 9-band voice curve from section mastering. Unset: on. TTS_MASTER_SKIP=1 is loudnorm only and also leaves the curve off.
# TTS_MASTER_FULL_BOOK=1 # local opt-in (never on Vercel)
# TTS_MASTER_DFN=1 # opt-in DeepFilterNet3 (wet 0.4 unless TTS_MASTER_DFN_WET is set)
# TTS_MASTER_DFN_WET=0.4 # DFN wet mix; default 0 = ffmpeg-only remaster
# DEEP_FILTER_BIN=/usr/local/bin/deep-filter # set by install-oracle.sh / pm2
# FFMPEG_PATH=/usr/bin/ffmpeg # Ubuntu apt on the VM
# TTS_CONCAT_CROSSFADE_MS=120 # equal-power joins (80–150; 0 = hard concat, no edge trim)
# ECHOMANCER_SCRATCH_DIR= # default os.tmpdir()/echomancer; one dir per job, removed after upload
# ECHOMANCER_SCRATCH_MAX_AGE_HOURS=24 # startup + periodic sweep of stale scratch
# ECHOMANCER_SCRATCH_SWEEP_MS=900000 # sweep interval (minimum 60000)
# TTS_FINALIZE_TIMEOUT_MS=21600000 # stuck ffmpeg kill (default 6h)

# ── Uploads ────────────────────────────────────────────
MAX_UPLOAD_MB=512 # Server ceiling (R2 PUT; not the Vercel body cap)
NEXT_PUBLIC_MAX_UPLOAD_MB=512 # Same value, so the UI can state it

# ── Stream limits ──────────────────────────────────────
STREAM_MAX_AUDIO_SECONDS=3600
STREAM_CHARS_PER_MINUTE=900

# ── Pricing ────────────────────────────────────────────
TTS_PRICE_MARKUP=2.0
TTS_PRICE_FIXED_EUR=0.5
TTS_USD_TO_EUR=0.92
TTS_MIN_PRICE_EUR=1.99

# ── Turso (database) ───────────────────────────────────
TURSO_DATABASE_URL=... # Required
TURSO_AUTH_TOKEN=... # Required

# ── Cloudflare R2 (storage) ────────────────────────────
R2_ACCOUNT_ID=... # Required in production
R2_ACCESS_KEY_ID=... # Required in production
R2_SECRET_ACCESS_KEY=... # Required in production
R2_BUCKET_NAME=echomancer-audio
R2_PUBLIC_URL=... # Optional

# ── App ────────────────────────────────────────────────
NEXT_PUBLIC_APP_URL=https://your-domain.com
STORAGE_PATH=./data/storage # Dev only — ignored when R2 is configured
```

## Schema

`src/lib/tts/schema-migrate.ts` → `ensureTtsJobColumns()` runs on request paths
and is **additive only** (`CREATE TABLE IF NOT EXISTS`, `ALTER TABLE ADD COLUMN`).
It owns `jobs`, `uploads`, `usage_logs`, `cloned_voices`, `clone_uploads`, `fish_inflight`, `modal_gpu_leases`, `bookmarks`, `playback_positions`. `migrate-turso.sql` is
the same schema for a fresh database and is also non-destructive — add new
columns to the `JOB_COLUMNS` list in `schema-migrate.ts`, not to the SQL file.

## Tests

`npm run test:run` — route handlers run for real against an in-memory libSQL
database and a temp storage directory; only the speech provider is faked
(`src/test/harness.ts`). Before finishing work, `npm run lint`,
`npm run typecheck`, `npm run test:run` and `npm run build` must all pass.

## Docs

- `TECHNICAL_DESIGN.md` — **code-level walkthrough** of every important module
  (update whenever architecture or product behavior changes)
- `FISH_VOICE_CLONING.md` — Fish Audio clone upload → private narrator flow
- `README.md` — overview
- `TURSO_R2_SETUP.md` — infra
- `DEPLOYMENT.md` — Vercel

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
