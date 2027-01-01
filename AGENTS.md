# Echomancer v2 — Agent Guide

> Documents → audiobook. Shipped stock voices are **Drew** (catalog id
> `drew`, a fine-tuned Kokoro-82M on our own CPU app, the app default),
> **Esther** (Kokoro `af_heart`, American female, catalog id `heart`,
> customer name `HEART_DISPLAY_NAME`), **Arthur** (`arthur`, stock Kokoro-82M
> with a denoised British voice pack, British male, length-bucketed pack, speed 1.0), and
> **Walter** (listed name for the `sowell` Kokoro pack). **Andrew is retired**: catalog
> id `standard` (Edge `en-US-AndrewNeural`) is unlisted and still resolves,
> so a book already made with Andrew keeps playing and is not re-spoken; a
> new request or saved pick that names Andrew lands on Drew. **Echomancer
> Andrew is retired** the same way: catalog id `echomancer-andrew` (self-hosted
> Paradee) is unlisted and still resolves, so a book already made with it
> keeps playing and is not re-spoken; a new request or saved pick that names
> it lands on Drew. The Paradee adapter stays for those stored rows. Ryan is
> unlisted for the same reason and a new request that names him uses
> Arthur once that endpoint is set. Until Arthur is configured, the picker
> has no British male. **Ava and Libby stay listed until Esther is configured.** Catalog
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
> Dragon HD. **Clone creation** stores the sample and a local `omni:<cloneId>`
> id. It does not call Fish `POST /model` and does not need `FISH_API_KEY`.
> Clone synthesis uses OmniVoice when `OMNIVOICE_TTS_URL` and
> `OMNIVOICE_TOKEN` are set. A leftover Fish pin on an older book is still
> readable. Never Drama 3, and never a substitute voice. No webhooks.
> A take-home book pins its clone engine once (`jobs.provider_pin`) and keeps it.
> A stored `modal` pin is still readable. A book on that pin whose sections
> are all stored still assembles. A retry or failed section that still has
> its stored take (`rawPath` or `path`) is remastered; that section is not
> claimed for the removed engine. A book that still needs a section spoken
> fails with "This book's voice engine is no longer available. Make the
> audiobook again." Retry of that unfinished book is refused on the same
> rule. A ready book keeps its stored audio. Fish hosted model names such as
> `s2.1-pro-free` and the `FISH_S2_PERFORMANCE` tags are the Fish API, not a
> self-hosted clone engine.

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

OmniVoice (`echomancer-omnivoice`) and the Kokoro apps are the GPU and
CPU fleets this repo still runs. Never leave a GPU running. Do not
change a live cap; report what a read-only list shows.
A container count above zero is a report, not a reason to stop or scale
anything from an agent.

Do not run a Modal-touching script, or a test that invokes one, with live
credentials unless that command is explicitly read-only (`--help`,
`--dry-run`). An apply flag writes a production autoscaler. Pytest strips `MODAL_TOKEN_ID`,
`MODAL_TOKEN_SECRET`, and `MODAL_PROFILE`, points `MODAL_CONFIG_PATH` at
an empty file, and fails a socket to Modal. Vitest strips the same
variables before a test file loads. Do not put the credentials back.

## Product pricing

- **Dynamic pricing:** `src/lib/tts/pricing.ts` → `estimatePriceEur({ charCount, voice })`.
- Live listen is capped (~1 hour of audio) for cost control; take-home is a separate job.

## Generation paths

| Path | `generation_mode` | `job_kind` | Backend |
|------|-------------------|------------|---------|
| Live Stream | `stock` | `stream` | Vercel: provider stream → `GET /api/jobs/[id]/stream` |
| Full download ("Whole book") | `stock` | `takehome` | Always-on VM worker: `runTakehomeUntilSettled` → R2 |

## Ownership model — read this first

Reader sessions belong to one companion family, not a web cookie. Each
sentence uses the same pinned catalog ID and a reservation keyed by session
and sentence index. Commit measured, audible audio once before streaming it.
Do not put reader text in the library, logs or the shared book cache. The
browser holds played sentences for replay. Private Turso retry audio uses the
two-minute playback grant as its reconnect window. For multipart speech,
keep the chain recoverable while its suffix lease is active. Renewals refresh
the window; completion or interruption starts the final two minutes. A
single-part copy expires two minutes after commit. Commit audio under the
live session, family and reservation fence. Stop and replacement delete the
copy; the VM drain sweeps expired copies even without further web requests.

`/auth/companion` uses browser sign-in for consent only. Set
`COMPANION_EXTENSION_IDS` to the approved Chrome and Edge extension IDs,
comma-separated. Empty disables new extension connections. Never use a wildcard.
Android registration is separate (`COMPANION_ANDROID_ENABLED=1`), with the
exact `https://sonalit.io/auth/companion/android-return` App Link and client ID
`xyz.echomancer.app`. Do not enable it for a release until the signed build
verifies that link on-device. Companion grants never create a WebView session.
`/api/reader/*` accepts only companion access tokens and must not fall
back to a cookie. `/api/account/companions` and consent are browser-only.
Do not send the web session to an extension. Keep the companion code and
token tables separate from the Android app handoff.

Android selection/share entry points finish without editing the source or
opening the WebView upload route. The Android tab is off by default; keep tap
extraction gated on separate disclosure and accessibility permission. Never
read an accessibility event's text, persist foreground history, or access the
clipboard without a user action. URL-only shares use the bearer-only
`/api/reader/article` public fetch and do not create upload or usage rows.

The VM's `POST /reader/synthesize` is internal only (`WORKER_SECRET`, never
an extension token). Pass the pinned catalog id, not a preference lookup.
Recheck ownership and availability on each sentence. Never log the selection,
store reader audio in a job or cache, or substitute another narrator. The web
caller owns metering. Keep the provider request tied to response close.
Use `readerPieceSpans` from `src/lib/reader/pieces.ts` on the original text
in both web and extension; dispatch each source range independently. Never
run selections through book cleanup. Check decoded MP3 samples for silence
without replacing the provider's mastered bytes.

Only forward `X-Reader-Delivery: prefix` on explicit client opt-in. Commit each
`X-Reader-Source-End` range and private retry bytes before playback. Keep the
suffix held and emit `more: true` until the last admitted range. Reconnect
with the original sentence and replay committed offsets, or seek with the
relative `resumeOffset` and `resumeToken` from the last buffered prefix.
Verify the signed boundary and continuous generated ledger before skipping.
Never count pronunciation-expanded characters or charge the entire input for
the first prefix. See TECHNICAL_DESIGN.md.

For signed-in users, Account and Voices share the default reading voice
through `/api/account/reading-voice`. A browser pick is not proof of clone
ownership. Validate the clone for the current account. Import a legacy
pick only when the account still has no preference at write time. Never
replace an unavailable saved clone with a stock voice. A changed preference
applies to future reads and must not change an existing book.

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
  explain it. Uploading a book still accepts that cookie. `POST /api/jobs`,
  take-home promotion, and retry require a signed-in `user_*`. A signed-out
  Generate tap goes to `/sign-in?next=…` instead of starting a book. Each
  anonymous cookie is not a fresh 25-hour quota.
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
- Vercel Hobby budget: job/library polls back off (player 0.35s until first audio, then 2s→20s, library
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
the sign-in route (503); anonymous upload and sample preview still work.
Making an audiobook requires sign-in.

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
(default 64, not clamped). `TAKEHOME_GLOBAL_ACTIVE` is off unless set to
a positive integer. `WORKER_CONCURRENCY` above 1 is ignored while CPU is local unless
`WORKER_LOCAL_MULTIBOOK=1`. Cloudflare `workers/extract` is only the
fallback when the Node worker is unreachable or unhealthy. A full host
does not store an unmastered take on the section key; the raw object stays
under `audiobooks/<jobId>/raw/` until the master task publishes
`sections/NNNN.mp3`.

| Host | Entry | Role |
|------|-------|------|
| Always-on VM | `src/worker/takehome-server.ts` | Whole-book TTS in-process. CPU tasks run here when `CPU_RUNNER` is unset. Binds `127.0.0.1:8788`. Caddy terminates HTTPS at `worker.echomancer.xyz`. See `WORKER.md`. |
| Modal CPU | `modal/cpu_worker.py` | Extract, section master, local Whisper, and concat when `CPU_RUNNER=modal`. Separate app from the Kokoro and OmniVoice apps. `min_containers=0`. Not deployed until the runbook smoke. |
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
list stays so leftover tags are dropped, not spoken. Edge still inserts
`[break]` / `[long-break]` as silence, then maps them to punctuation breaths
inside the stock speak/voice/prosody envelope (`ssml-pauses.ts`). Fish section
audio uses cache variant `fish-plain-v1` (`fish-performance-v1` while
`FISH_S2_PERFORMANCE` is on; the Modal recipe gains `-perf`) so an older take
is not replayed. Picker previews use the short one-liner (`PREVIEW_TEXT`).
There is no book-level `[conversational seminar tone]` prefix. Emotion/tone
square brackets are stripped for Edge so they are never spoken as words.
OpenRouter / Gemini stay untagged so they do not speak the words. Preview
one-liners stay short; they still honor `ttsOptions` when sent.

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
curated Fish stock voice, leftover `fish-narrator`, or a book still pinned to
Fish. A new clone book uses OmniVoice and does not need that key. Edge stock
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
section run in parallel (`EDGE_CHUNK_CONCURRENCY`; process-wide sockets are
`TTS_EDGE_SOCKET_CONCURRENCY`, default 32, max 64), each with its own 22s inactivity clock and a 45s–240s total
cap, up to 3 attempts with ≤2s backoff; the MP3 turns are concatenated in
order and inner ID3 tags are stripped. A chunk socket that stays quiet for 22s
after it has opened, or past its cap, closes and throws `Edge TTS stalled`.
`synthesizeSection` passes
`AbortSignal.timeout` on every attempt. Fish is budgeted at about 10
characters a second plus 60s, and that clock starts after the account slot
is acquired. Edge uses its section budget (`edgeSectionBudgetMs`: chunk waves
plus `EDGE_SECTION_SLACK_MS`) with no additional multiplier. The lease heartbeat keeps renewing for a section's whole lifecycle — synth,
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
synthesize. `TAKEHOME_GLOBAL_ACTIVE` and
`TAKEHOME_MAX_INFLIGHT_PER_USER` bound leases only when set to a
positive integer; unset means no per-user or cluster ceiling.
Modal CPU containers scale to the workspace account limit.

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
`HEART_DISPLAY_NAME`, which is Esther), **Arthur** (`arthur` → stock
Kokoro-82M with a denoised British voice pack, on the shared
Modal CPU app; British phonemes `lang_code='b'`, length-bucketed pack
lookup, speed 1.0, listed only when `ARTHUR_ENABLED`, `ARTHUR_URL`, and
`ARTHUR_TOKEN` are set), and **Walter**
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
new request that names him uses Arthur once that endpoint is set, or
503 `ARTHUR_NOT_CONFIGURED` when that endpoint is unset. A request naming
Arthur with its endpoint unset is 503
`ARTHUR_NOT_CONFIGURED`. A request naming Drew with its endpoint unset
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
`SLIM_STOCK_VOICE_IDS` lists Drew, Ava, Libby, Esther, and Arthur so the
client can order whichever the server sent. The customer UI renders Esther
only when the voices response includes provider `heart`, Arthur only when it includes
provider `arthur`, Drew only when it includes provider `drew`, and a Walter card only
when it includes provider `sowell`. Walter's id is still `sowell`, so stored
books and `public/voice-previews/sowell.mp3` are unchanged. When the
response omits a card it is absent, and a saved pick of that voice does
not highlight Drew.
Picker samples for the listed stock voices are committed recordings at
`public/voice-previews/<id>.mp3` (`drew`, `heart`, `arthur`, `sowell`, and
`ava` / `libby` while those cards are listed).
`standard.mp3`, `ryan.mp3`, and `echomancer-andrew.mp3`
remain on disk. A request that names Andrew or Echomancer Andrew is served
Drew's sample. While Ava or Libby is listed, that card plays its own file.
Once Esther is configured, a preview request that names Ava or Libby is
served Esther's sample. Once Arthur is configured, a preview request that
names Ryan is served Arthur's sample.
Re-record the listed samples when `PREVIEW_TEXT` changes.
Edge stock Live Listen / Whole book do not spend Fish. A stored Clara
job still needs `FISH_API_KEY` on the account that owns her reference.

**Kokoro on the Contabo box (Modal disabled):** set `KOKORO_LOCAL=1` and point
`DREW_URL`, `SOWELL_URL`, `HEART_URL`, and `ARTHUR_URL` at
`http://127.0.0.1:8794`. `scripts/kokoro/server.py` answers the **same**
contract as the Modal class (same path, bearer header, JSON body, WAV or
mastered bundle, `x-kokoro-runtime: onnx`) from the same
`onnx_engine.OnnxEngine.speak`, so the audio and the section cache are
unchanged. It is ONNX Runtime only, models resident. Local-fleet mode
(`KOKORO_LOCAL=1`) serves `KOKORO_LOCAL_CONCURRENCY` lanes (default **5**) at
`KOKORO_ONNX_THREADS` (default **1**) each. Opener mode (`KOKORO_LOCAL` unset)
defaults to one lane and four ORT threads. The daemon reads `KOKORO_LOCAL`
from its own env or from `.env.worker`, because pm2 starts it separately from
the take-home worker. Either mode stays inside `cores - 1`; a lane that is
busy answers the same 429 `deferred` a saturated container answers. `KOKORO_LOCAL=1` is also what lets the worker
accept a loopback URL under `WORKER=1`, and it makes the `kokoro` provider-slot
cap the lane count instead of containers × streams. When Modal stays the
fleet, `KOKORO_LOCAL_OPENER_URL` may point at that same loopback daemon
without `KOKORO_LOCAL=1`. Only section 0 uses it, and only when the worker
is on `KOKORO_RUNTIME=onnx` and `/health` reports that voice. Drew never uses
the opener: Prosody G is a torch hook the ONNX daemon refuses. Arthur's
default Track 8 may use it; his optional Prosody G (`ARTHUR_PROSODY_RULES=1`)
stays on Modal because that ONNX daemon cannot apply the contour. Heart and
Walter render stock and may use it. The opener bearer is `KOKORO_TOKEN` when that is
set, because the per-voice tokens stay the Modal secrets. Sections 1+ start
on Modal immediately. A miss, 429, or busy opener falls back to Modal. The
Contabo daemon in opener mode (`KOKORO_LOCAL` unset) defaults to one lane and
four ORT threads (`KOKORO_LOCAL_CONCURRENCY=1`, `KOKORO_ONNX_THREADS=4`),
because the worker sends one section-0 request. `KOKORO_LOCAL=1` keeps five
lanes of one thread. Explicit env overrides still win. Weight files are local
(`KOKORO_ONNX_DIR`, `DREW_ONNX_DIR`, verified by SHA-256 at load);
`scripts/kokoro/setup-models.sh` downloads and verifies the pinned stock files,
and Drew's export comes from weights supplied out of band. A host without
Walter's pack or Drew's export serves the voices it has and answers a named
error for the others — never a substitute voice. See
`docs/kokoro-local-runbook.md`. Rollback is the four URLs pointing back at the
Modal hosts and `KOKORO_LOCAL` unset.

**Kokoro CPU lanes (Drew, Esther, Walter, Arthur) on Modal:** those narrators come from one
Modal app, `echomancer-sowell` (`modal/sowell_worker.py`, image
`workers/sowell/Dockerfile`). Modal scales the fleet to the workspace account
limit. There is no `max_containers` ceiling and no `SOWELL_MAX_CONTAINERS`
knob. Containers stay 2 CPU and 6 GB each, `min_containers=0`, idle
`SOWELL_SCALEDOWN_SECONDS` (default 5, clamped to Modal's 2..1200). One book
asks for `SOWELL_BOOK_LANES` lanes. Unset, a Modal book asks for this
process's host in-flight cap (`kokoroHostInFlightCap`: 25% of
`os.totalmem()` divided by a 180 s WAV × 4 copies, override
`KOKORO_WORKER_INFLIGHT`). The live width starts modest and ramps as takes
succeed, and halves on a 429. A local server (`KOKORO_LOCAL=1`) reports its lane count as
the call cap, including when `KOKORO_RUNTIME` is still `onnx`. An explicit
value is clamped to that local cap. `TTS_SECTIONS_PER_TICK` is the Edge wave
size and does not cap these lanes. `planKokoroBookLanes`
divides the host cap **exactly** among the running Kokoro books, oldest
first. Each book then uses the fewest of those lanes that keep the same wave
count (`lanesForSameWaves`): 22 sections on a quota of 16 is two waves at 11
lanes, and the containers that would have spoken once and idled are not
started. A long book that already fills every wave keeps the whole share.
Every book keeps at least one lane, so one long book cannot starve another
user. Heart and Arthur count in that census with Drew and Walter. The class
loads Kokoro inside `@modal.enter(snap=True)` with
`enable_memory_snapshot=True`. The gate lock is created on the plain enter
after restore. A snapshot's cold-start saving is not measured until the app
is redeployed. The budget is re-read before every claim (`laneBudget`), so a
book that starts mid-wave takes lanes as another book's sections finish, and
a running book shrinks to its new share. `kokoro` provider-slot rows
are the host in-flight cap. A 429 from a busy Modal container waits with
backoff across a ~30 s cold start, then yields without spending the
section's attempts. A free local slot is shared across the
jobs waiting on that provider: the job holding more than its share yields,
and a job that has not started its first two sections on that provider is
served before a job that already has a backlog. One job alone still uses the
whole local cap. The ffmpeg gate uses the same order. A Kokoro warm is held for 25 s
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

The first take-home claim packs the first 8 sections and dispatches them
before the rest of the book is packed. The remaining pack uses the same
packer and is the only `sections.json` that is stored. A claimed index that
never lands, or that lands as `retry`, is claimable again in the same tick,
so a hole does not freeze the live playlist behind later sections.

The take-home tick drives those lanes with a **rolling pool**
(`src/lib/tts/kokoro-pool.ts` → `runRollingRenderPool`): a lane claims the
next section the moment it frees, and mastering runs on a detached promise so
the lane starts speaking again immediately. Kokoro sections 0 and 1 use
`playNow`: the worker encodes them locally and publishes `ready` without
waiting on a Modal CPU master. A container-encoded MP3 is published as-is,
including when local `shouldSectionMaster` is off: `KOKORO_CONTAINER_MASTER=1`
asks the Kokoro container for a fast loudness-matched MP3 encode (no two-pass
loudnorm), and `commitSectionAudio` stores that MP3 `ready` with
`durationSeconds` and no `cpu_tasks` row. A WAV take with no container MP3
is encoded on the worker the same way and is never published as
`sections/NNNN.wav`. `TTS_SECTION_MASTER=0`,
`TTS_MASTER_SKIP=1`, or a DeepFilter wet mix still keep container mastering
off. `WORKER=1` and a local ffmpeg binary are not required.
If local ffmpeg fails, a WAV take stays on the CPU master queue and is never
written to `sections/NNNN.wav`. `storeSection` updates the in-memory
`segments` list immediately, then coalesces `segments_json`, `current_section`,
and `progress` Turso writes plus `repairLivePlaylist`: a flush starts at once
when none is in flight, and sections that land during a flush share the next
single UPDATE. While the live join is on, `first_section_at` is written
only once section 0 is ready and `live.m3u8` exists. Section 0 is listed
as soon as `live/0000.mp3` lands. The rest of the unpublished contiguous
prefix is copied onto immutable `live/NNNN.mp3` keys with at most
`LIVE_SECTION_IO_CONCURRENCY` (16) copies or cold size HEADs in flight,
then the playlist is written once. A hole still stops that prefix. `live.m3u8` is
stored and served with `Cache-Control: no-store`. The first section-0
publish copies that MP3 without a dest HEAD, and a playlist this process
already wrote is not HEADed again before that stamp. The same flush waits
up to 2s for that playlist (`LIVE_PLAYLIST_WAIT_MS`) and keeps section 0
off the player-facing row until the object is stored, so the player does
not fetch a missing `live.m3u8`. A hung copy does not stall the flush. If
that wait ends first, section 0 is persisted as `mastering` with the stored
MP3 and no `rawPath`. The next tick sees that file, repairs `live.m3u8`,
and promotes section 0 to `ready`. A retry or failure
row updates that same snapshot, so an older flush cannot drop it. A landed
master is merged into the current list under the same lock: a retry or
failed row is kept, and the playlist wait and the Turso write are that
flush, never a list captured before the wait. That flush is installed
before the start-of-pass promotion, so a master that lands and then finds
the CPU workspace unavailable is stored before the book is stopped.
`next_section_index` only
moves forward within the tick, including claim-only updates. A final flush
runs before the pool exits. A playlist repair still copying waits out,
up to 2s, before the tick returns, so it does not write `live.m3u8` into
the next run; a writer stuck on a section read does not hold the tick.
A lost lease still throws. While that pool (and the
local opener) is running, a poller snapshots `segments` without waiting on
those Turso writes, adopts landed Modal CPU masters about every 1.5 s, then
merges only rows that are still `mastering` and publishes `live.m3u8`. The Edge
rolling pool does the same when `CPU_RUNNER=modal`. The live playback join is not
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
pinned revision, and `af_heart.pt`; `HF_HOME` is set before those layers.
Torch threads are `SOWELL_TORCH_THREADS` (default **4**), applied in
`@modal.enter` before the first load. 4 is about 1.5x faster than 2 at the same container cost. `modal/sowell_bench.py` re-measures it on the
same CPU-only image.

**Kokoro on an L4 (`modal/kokoro_gpu_worker.py`).** A warm 700-character
section measured **0.525 s** on an L4 (RTF 76, af_heart, fp32, torch
2.14.1+cu126) against ~18-21 s on CPU. GPU snapshot restore is a few
seconds, and `@modal.enter(snap=True)` speaks one word on each loaded
kmodel so the first request after restore does not pay CUDA kernel init.
The image is the CPU fleet's
Dockerfile with the torch `ARG` defaults rewritten to `TORCH_VERSION=2.14.1`,
`TORCH_INDEX=cu126`, and `TORCH_CUDA=1` before `from_dockerfile`. Modal 1.6.1
hashes those Dockerfile commands and ignores `build_args`, so the rewritten
file is what keeps the L4 image from colliding with the cached CPU image.
**No CUDA wheel exists for the CPU fleet's torch 2.15.0**, so the GPU image
pins 2.14.1, and the class refuses to boot when `torch.cuda.is_available()`
is false rather than falling back to the CPU graph. Every Kokoro book sends
section 0 straight to the L4. That POST restores the GPU snapshot and
returns section 0 audio. Later sections follow once this tick's first L4
reply has landed.
The local opener stays idle while the L4 is taking the book. A hard miss
restores the CPU lane budget and the local opener only when the CPU fleet
can speak the same prosody. With Arthur's optional Prosody G on
(`ARTHUR_PROSODY_RULES=1`) and `KOKORO_RUNTIME=onnx`, an Arthur hard L4 miss
does not fall back to ONNX CPU or the local opener, because that graph cannot
apply the contour. His default Track 8 does fall back. It is its own Modal app, not a class on `echomancer-sowell`,
because that app is CPU-only by construction (its image has no CUDA wheels and
`modal/test_sowell_image.py` fails if the source mentions a GPU). Same image,
same contract, same `SOWELL_TOKEN`, fp32 only — fp16 produced non-finite audio
in the L4 probe. `min_containers=0` and a 5 s `scaledown_window`, so an unused
GPU leaves nothing running. The class asks for `gpu=["L4", "A10"]`
so an empty L4 queue can place on A10. Staging renders of Drew Prosody G,
Arthur denoised (Track 8 and optional Prosody G), Heart, and Walter on A10 match L4 within
the same GPU's own run-to-run waveform spread (correlation about 0.986 to
0.995). L40S matches that spread too. List price is L4 $0.000206/s, A10
$0.000275/s, L40S $0.000553/s, so L40S stays off the list. Each GPU type
keeps its own memory snapshot; the first A10 boot may load rather than
restore.
`KOKORO_GPU_URL` + `KOKORO_GPU_TOKEN` enable it
on a torch or ONNX worker (`KOKORO_LOCAL=1` keeps every section on this
host). `KOKORO_GPU=0` is the rollback. The L4 take is accepted when
`x-kokoro-engine` is `gpu` and `x-kokoro-runtime` is `torch`, even if the
CPU fleet is ONNX. Every Kokoro book sends section 0 straight to the L4.
Page open, voice pick, and take-home create post one `{warm:true}` to
`echomancer-kokoro-gpu` as well as the CPU app. That warm stays open until
the container answers. Section 0 joins an in-flight warm, then posts the
opening text. CPU and the local opener stay idle while the L4 is taking
the book. Until this tick's first L4 reply has landed the pool holds one
lane, so a later section cannot start a second cold container or
429-starve the opener. A later tick, a retry, or a cache-hit section 0
does the same: one request restores the snapshot, then the book takes its
L4 share. An unconfirmed L4 attempt waits until the wave deadline. It is
not aborted at 150 s, because Modal keeps a queued input after the client
disconnects and a second POST renders the same section again. Node 22
`fetch` gives up after 300 s with no response headers, and a Modal web
endpoint sends none while the input is only queued. GPU warm and section
POSTs use an undici agent whose header wait is 20 minutes, past the
15 minute VM wave and past the 482 s queue on 2026-12-29. A refused
connection still fails in 10 s, and a reset socket still rejects, so a
dead request can be posted again. One in-flight POST per job section is
joined by a later tick. Cancel stops `joinKokoroGpuWarm` and the section
waiter; the warm POST and the section POST stay open. A claim is not a start: the lease write sits
between the claim and the POST. The L4 keeps `max_inputs=2`; a second
speak waits on the gate (45 s) instead of returning 429 at once, which
keeps the input slot busy and lets Modal start another L4. A 429 waits and
retries the L4. A hard miss (5xx, timeout, network, header mismatch)
keeps the rest of the tick on CPU, tries the local opener for section 0
when that daemon is configured, and restores the CPU lane budget, but only
when the CPU fleet can speak the same prosody. With Arthur's optional
Prosody G on (`ARTHUR_PROSODY_RULES=1`) and `KOKORO_RUNTIME=onnx`, that miss
does not fall back to ONNX CPU or the local opener. Arthur's default Track 8,
Heart, and Walter fall back.
Rolling master adoption loads that job's master `cpu_tasks` in one
query, publishes only `done` rows while the pool is speaking, and walks
the lowest indexes first in passes of 32. Claimed tasks are not HEADed
on that poll; the tick-end recovery pass still adopts a file written
after `started_at`.
Arthur's default forward is Track 8 (`arthur_track8_forward`, proof
`track8p`, cache suffix `-t8p`). Drew stays on Prosody G; Esther and Walter
render stock. `ARTHUR_PROSODY_RULES=1` opts Arthur into Prosody G on torch
(unset, empty, `0`, `off`, or `no` leaves him on Track 8). Modal ONNX refuses
`prosody: "G"` for non-Drew voices; the retired `prosody: "fujisaki-v1"`
value is rejected as unsupported at the HTTP contract. With
`KOKORO_RUNTIME=onnx`, a configured L4 takes every Kokoro book. An Arthur
hard L4 miss does not fall back to the ONNX CPU fleet while his optional
Prosody G is on, and a Drew miss stays on the L4 because G cannot run on ONNX.
Arthur's default Track 8 falls back to the ONNX CPU fleet.

**Drew speed:** Drew renders at Kokoro speed **0.88**. The app sends 1.0
for natural pace and the container applies 0.88 **once**
(`scripts/sowell/drew.py` → `drew_speed`, `DREW_NATIVE_KOKORO_SPEED`).
`DREW_APP_SPEED_MAX` stays 1.0 so the slowdown is not applied twice.
`initialNarrationSpeed` returns 1.0 for every Kokoro voice (Drew, Arthur,
Esther/`heart`, Walter/`sowell`), including on dense academic text, and the
per-section `calibrateNarrationSpeed` step is skipped for those providers
(the same exemption Paradee has). Arthur, Esther, and Walter stay at 1.0.
Drew's container still applies 0.88 once. An explicit `narrationSpeed` or
Studio `studioSpeed` is kept, clamped to that voice's range. Do not apply 0.88 in TypeScript as well —
`drewKokoroSpeed` exists for tests and the `x-kokoro-speed` check, not as a
second multiplier on the request. On the ONNX graph, 0.88 is only about
5–6% longer than 1.0.
The take-home cache key names the runtime, the Kokoro speed
(`-torch-speed0.880` or `-onnx-speed0.880`), and the pronunciation id
(`-g2plex1`) and the fast-encode suffix (`-fastMp3`). Drew stores a take only when `x-kokoro-speed` and
`x-kokoro-runtime` match that key. Every Kokoro voice (Drew, Esther,
Arthur, Walter) also requires `x-kokoro-pronunciation` to equal
`PRONUNCIATION_ID`. A missing header is an older image, and that audio
is not stored under the new key. Style row 300 is unchanged. The listen
speed picker (`ec-player-speed`, 0.8–2.0) is playback rate and is separate
from this generation speed.

**Arthur speed and pack:** Arthur renders at Kokoro speed **1.0**. The app
sends the requested pace and the container does **not** apply Drew's 0.88
multiply (`scripts/sowell/arthur.py` → `arthur_speed`). He speaks the same
stock Kokoro-82M graph as Heart and Walter, with the denoised pack
`/kokoro/arthur/arthur_voice_denoised.pt`. The previous pack and the unused
70/30 blend stay on the volume and are not loaded. His voice pack is
length-bucketed `(510, 1, 256)` and is indexed with `pack[phoneme_count - 1]`.
Do not pin Drew's style row 300. Phonemes are British (`lang_code='b'`) on
the PyTorch GPU path, the Modal CPU ONNX path, and Contabo. The default
Arthur forward is Track 8 on every fleet. Track 8 is a duration and F0/N
reshape, not a blend-only path; it does not depend on the old blend, keeps
the 1.06 speed scale and the 2.00 full-stop boost, and does not lengthen
commas.
`ARTHUR_SPEED` and `x-kokoro-speed: 1.0` stay unchanged. The take-home
cache key is `arthur-kokoro82m-kokoro-v1_0-denoised-` plus the runtime,
`speed1.000`, the pronunciation suffix, `-fastMp3-alight3`, and `-t8p`.
Arthur stores a take only when `x-kokoro-speed`, `x-kokoro-runtime`,
`x-kokoro-arthur-prosody: track8p`,
`x-kokoro-arthur-weights: kokoro-v1_0-denoised`, and
`x-kokoro-master: arthur-light-v3` match that key. A blend container
omits the weights header, and that WAV is not stored. The ONNX loader
refuses an export whose manifest is not stock `kokoro-v1_0.pth` plus the
denoised pack hash. Track 8 is the ONNX graph on stock weights. A missing
Track 8 header, or the previous `track8` proof, is a stale container, and
that audio is not stored under `-t8p`. A container that still returns
`fast-encode`, `arthur-light-v1`, `arthur-light-v2`, or `arthur-loudness-v1` is stale: the MP3
is dropped and this worker encodes the WAV with the light curve and low-end boost. The ONNX
graph is traced from stock `kokoro-v1_0` plus `arthur_track8_forward`, so a
production CPU fleet on `KOKORO_RUNTIME=onnx` needs `export_arthur_onnx`
again after this change. With `ARTHUR_PROSODY_RULES=1`, Arthur's optional
Prosody G uses `prosody: "G"`, the cache key ends in `-prosodyG` (without
`-t8p`), and the take is stored only when `x-kokoro-prosody: G`.
A missing Arthur voice pack answers 503 `ARTHUR_UNAVAILABLE`. The L4 snapshot loads Arthur at
boot with Drew, on the stock graph and `/kokoro/arthur/arthur_voice_denoised.pt`. Prosody G does not compose with Track 8: G captures stock
durations from `duration_proj`, and Track 8 reshapes duration after that
capture. While G is on, Arthur stays on stock infer and the cache key
omits `-t8p`.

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

**Kokoro prosody routing:** Drew always renders Prosody G. Arthur defaults
to Track 8 and renders Prosody G only when `ARTHUR_PROSODY_RULES` is set
(not `0`, `false`, `off`, or `no`). Heart and Walter render stock on every
fleet: no `prosody` field is sent for them, their cache keys carry no
`-prosodyG`, and they may use the plain ONNX CPU fleet and the local opener.
The HTTP contract rejects any `prosody` value other than missing/empty or
`"G"`; `prosody: "G"` for a non-Drew voice on ONNX returns a 400 that G
needs `KOKORO_RUNTIME=torch`. Drew's missing request is remapped to G by the
contract; `prosody: ""` forces stock. Arthur's optional G request sends `prosody: "G"`,
the cache key ends in `-prosodyG`, and the take is stored only when
`x-kokoro-prosody` is `G`. Paragraph breaks stay as `\n\n` through
`prepare_kokoro_text` and `splitSowellText`.

**Drew prosody G:** sentence-type F0 rules (`scripts/sowell/prosody_rules.py`,
variant `G_rules_phrase`) are Drew's contour. The request always sends
`prosody: "G"`, the cache key gains `-prosodyG`, and the take is stored
only when `x-kokoro-prosody` is `G`. A non-G Drew take is not replayed.
Arthur uses the same recipe only when `ARTHUR_PROSODY_RULES` is set.
Unset, empty, and `0` leave him on Track 8.
Walter and Heart ignore it. Arthur's G path stays on stock `KPipeline.infer`
because Track 8 reshapes duration after G captures it. It
does not add a model pass: the same `KPipeline.infer` runs, and the rules
edit the F0 tensor that forward already produced. Constants are hardcoded
(60 ms pitch smoothing, `ACCENT_K` 0.7, `DECL_ST` 3, short exclamation +4 st
if the sentence is at most 40 characters, long +1.5 st, 1.15x wider range,
yes/no rise +7 st over the last 0.55 s, max ±18 st). Do not read those from
the environment. Style row 300 is unchanged. Mr., Mrs., Ms., Dr., and etc.
are not sentence breaks: those lexicon phonemes have no period, and
splitting the words there would mark the rest of the sentence as a
statement and drop a yes/no rise or an exclamation. A curly apostrophe is
the same first word as an ASCII one, so What’s stays a yes/no question.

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
PDF ligatures are recovered at extract time. pdf.js ignores `/ActualText`
and maps some ligature glyphs to U+0000; `pdf-actual-text.ts` reads those
replacement strings from the page content before pdf.js takes the buffer,
and the span keeps any spaces and line breaks that sat on empty or
whitespace-only items inside it. A painted image XObject is skipped
without decoding its stream, so a JPEG figure does not drop ActualText
for the rest of the document. Presentation-form
ligatures U+FB00–U+FB06 are expanded to letters in the shared text passes.
PDF running heads and page numbers are removed at extract time from pdf.js
positions (`pdf-furniture.ts`). A repeated edge line drops when it sits outside
the body block. A running footer or header stays one line with a page number
on the same baseline, including `2 / 13` or `PAGE 14` on the right, so that
pair is still stripped on a single-column page and on a page read in column
order. Furniture still takes the visually highest and lowest lines, so a
page number that column order moves off the end of the page is dropped too.
Blank pages do not set that block, and tops that jitter by a few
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

**Voice cloning:** upload a sample on `/dashboard/voice`. `completeStoredClone`
saves `cloned_voices` with `fish_voice_id` = `omni:<cloneId>` and model
`omnivoice`. It does not call Fish and does not need `FISH_API_KEY`. Older
rows keep their Fish `reference_id`; OmniVoice still loads those rows by that
stored id. The clone appears in the picker as `clone:<uuid>`. Samples presign
→ PUT R2 → `POST /api/tts/clones` `{ uploadId }` (never a fat Vercel body).
See `POST /api/tts/clones/upload`. `FISH_API_KEY` remains for leftover Fish
books, Clara, and `fish-narrator`.

### Clone synthesis

A new clone saves `omni:<cloneId>` and speaks only on OmniVoice. It is never
pinned to Fish, and `omni:` is never sent as a Fish `reference_id`. If
OmniVoice is unset, that book fails instead of moving to Fish. A leftover
Fish-id clone still uses OmniVoice when `OMNIVOICE_TTS_URL` and
`OMNIVOICE_TOKEN` are set. Otherwise the direct Fish API speaks that leftover
clone. `CLONE_TTS_PROVIDER=fish` or the leftover `openrouter` value stays on
Fish only for a leftover Fish-id clone. A new book is never pinned to `modal`.
The pin helpers live in `src/lib/tts/clone-provider-pin.ts`. Shared sample
loading lives in `src/lib/tts/clone-reference.ts`.

- **One narrator per book.** OmniVoice is the default clone engine when
  `OMNIVOICE_TTS_URL` and `OMNIVOICE_TOKEN` are set (GPU serverless, L4 or
  A10G, `min_containers` 0, idle `scaledown_window` default 10s and clamped
  to at most 10). Modal scales the GPU fleet to the workspace account limit.
  The image bakes the weights, the FlashInfer kernels, and the activation,
  rotary, and liger-kernels revisions named by the installed transformers
  mapping, and the class
  memory-snapshots that load
  (GPU snapshot unless `OMNIVOICE_GPU_SNAPSHOT=0`). `load()` also imports
  the prompt-preprocess and delivery modules, and `open_after_restore()`
  generates the same `"Hello."` warmup phrase twice and delivers that take
  at the model sample rate so section 0 does not page those modules in.
  The CPU-snapshot rollback skips that restore pass because moving the
  model to the GPU already warmed it. `{warm:true}` still returns immediately. The pace
  call stores the clip prompt in the container LRU under the same key
  section 0 reads. Opening the create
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
  stays 1. The container pause-caps the raw take (`silenceremove`, 0.65 s
  keep, 0.5 s when sparse) and fast-encodes one delivery MP3 (single-pass
  BS.1770 lift, `alimiter` at −1.5 dBTP, 44.1 kHz mono 128 kbps), then
  returns `premastered` and `pauses_capped` with the post-cap duration.
  The take-home worker skips Contabo `capOmniVoicePauses` and the podcast
  loudnorm chain when those flags are set, and publishes the MP3 straight
  to R2. A response without the flags still pause-caps and masters, so a
  rolling deploy stays compatible. The cache variant gains `-fastMp3`, and
  a sidecar `tts-cache/<key>.premastered` marks a cached take that can
  skip mastering. Batch cache writes run together. The container also
  keeps a small LRU of `create_voice_clone_prompt` results keyed by the
  reference bytes and transcript. Section 0 packs at
  `OMNIVOICE_OPENING_SECTION_CHARS` (300), about one 15 s piece. Section 1
  still renders alone, so it ramps at `OMNIVOICE_SECOND_SECTION_CHARS`
  (700) and finishes inside section 0's playback window. Sections 2+ pack
  at `omnivoiceSectionChars`.
  The reference download starts beside any browser GPU warm, and a warm
  whose tab hid is still joined if that restore is in flight. Prepared
  reference bytes stay in a small in-process cache, and the reference log
  times `ref_ms` and `warm_ms` separately. Dispatch waits on the reference.
  An in-flight warm is joined immediately before the section POST. When no
  browser prewarm is active, the book does not post a separate
  `{warm:true}`: section 0 itself restores the GPU.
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
  level; one 8 ms de-click fade covers the joined row's outer edges. Upstream's own gate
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
  when the pause style is sparse). Internal gaps stay gated at −40 dB RMS.
  The edges use −55 dB RMS and keep 50 ms before the first sound and 200 ms
  after the last decay, so a soft /h/ and a sentence-end release are not cut
  flush. That keep length is part of the section cache text, so a sparse
  take is not replayed as a normal one. The cache variant also ends in
  `-edge55`, so a take whose edges were cut at −40 dB is not replayed.
  The container recipe is `omnivoice-fp16-step16-trim-p15-25j0.1-t-edge55`
  and the response also names `edge_trim: "edge55"`. A pause-capped take
  whose recipe and edge-trim marker both miss that name is refused, and
  the audio is not stored. A take this worker pause-caps itself may be
  stored, because that pass is the new graph. Deploy
  `echomancer-omnivoice` before merging the worker that writes the new
  key; a git push does not deploy it. Each clone stores one OmniVoice reference. It runs from the first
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
  pinned `modal` whose sections are all stored still assembles. A retry or
  failed section that still has its stored take is remastered. A book on
  that pin that still needs a section spoken is failed rather than spoken
  on another engine. An OmniVoice
  failure fails the book with
  "The voice engine didn't start. Try again." The pin stays `omnivoice`.
  It does not move to Fish. A client
  timeout does not: the container keeps rendering until its 600s cap, and
  the book stays on OmniVoice until that cap has passed (a second POST
  would be a second GPU). After that deferral the
  book fails the same way. Fish being configured does not change that. A pinned
  book passes `allowFallback: false`, so a section call does not quietly
  change voice; the tick does the rewrite. `drama3` is still *read* so a
  book stored under it keeps working, but it is resolved to Fish and never
  synthesized. Explicit `CLONE_TTS_PROVIDER=modal` does not select a removed
  engine.
- **There is no substitute voice.** OmniVoice speaks a book pinned to
  OmniVoice, including every new `omni:` clone. Direct Fish speaks a leftover
  Fish-id book pinned to Fish or requested with `CLONE_TTS_PROVIDER=fish`.
  Neither is a fallback for the other. An `omni:` id is never a Fish
  `reference_id`. A stored
  `modal` pin remasters a retry or failed section that still has its stored
  take, and fails a book that still needs a section spoken. A book whose
  sections are all stored still assembles. It is never handed to a different
  voice. `src/lib/tts/providers/openrouter-clone.ts` is deleted, and
  `takehomeCacheVariant` has no `drama-3` branch.
- **The OmniVoice reference is built when the clone is saved and again when a take-home book is created.**
  `completeStoredClone` and `POST /api/jobs` call `prepareCloneReferenceForUse`.
  The worker builds it inline (`prepareOwnedOmniVoiceReference`). A YouTube
  clip marks the clone ready once Fish has saved it and keeps that inline
  cut running in the worker process. A serverless caller waits until
  `POST /clone-reference-prep` is accepted (202); the worker then cuts in
  the background. The caller does not need `OMNIVOICE_TTS_URL` —
  that lives on the worker — and it does not fire the POST without waiting,
  because a frozen isolate drops the handoff and the cut then runs at text
  split, in front of section 0. The cut, the Cohere transcript and the measured
  pace are about a minute of CPU work on a cold sample. Best-effort: a failure
  leaves the clone saved and the first use builds the reference again, and
  `isCurrent` rebuilds it after an `OMNIVOICE_REFERENCE_VERSION` bump with no
  book-side work.
- **There is no generation allowance on the clone path.** There is no
  character cap. Do not reintroduce a cap. Real provider auth, quota and
  billing errors remain real errors and surface with the provider's own
  message.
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
move. Typing a clock such as `1:07:50` into Start while End is still
`1:05` keeps that start and moves End so the current 10–40s span stays,
clamped to the video. Unparseable text and a time past the video stay
errors. The label is one line, the clock span
and "40s max". The label, the clip request, and the worker all use those whole
seconds, and they stop at 40. A new clone is named from the video title (a leading name such
as "Henry Kissinger") or from the uploaded file name, and the list shows
that name without an accent. Accent stays on the stored row and defaults
to American; there is no accent picker. "Use this clip" is
the same on mobile and desktop: it queues the server clip. There is no tab
share and no microphone step. The button says "Fetching", then "Trying backup source" if one
actor fails while the other is still running, then "Preparing", with a thin bar that stays short of
full until the clone is ready. Fish `enhance_audio_quality` stays on. A YouTube clip also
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
container). The start request does not send `maxTotalChargeUsd`. When the
daily budget allows both actors, `segment` and `link` start together. The
first valid clip wins; the loser is aborted and both runs' spend is summed.
If the first actor to finish fails, the other keeps running. A tight daily
budget runs only the primary actor. Racing starts omit `waitForFinish` so
each run id is known quickly; the loser is aborted after that id arrives,
even if the winner finished while the start POST was still open. A 402 on
either racer aborts the other and fails the clip as a budget stop. Each attempt has its own wall clock (90s; 180s for the link actor on a
long source), aborts its run on timeout, and logs actor, reason, and
timings. The segment actor reports SUCCEEDED even when the video failed:
its audio and `FAILED_<videoId>.json` live in the run's key-value store, not
the dataset, and a 40 s WAV is ~7.7 MB. The link actor can also store the
clip in the key-value store and return a Console page as `downloadUrl`
(`storedVia: "kv"`). That page is not the audio: the worker lists the run
key-value store keys, prefers `item.filename`, and otherwise takes the first
audio extension, then downloads `/key-value-stores/<id>/records/<key>`.
The Apify bearer is sent only to `api.apify.com`. An HTML or JSON body is
`transient`. When the actors are racing, the other run is already in flight.
It is not a bad range.
An empty dataset with no status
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
clone's Fish reference when a bake exists. A new clone has a local `omni:`
id and no Fish bake: Play serves `sample_storage_path` immediately.
`GET /api/tts/clones/[id]/preview` replays a stored take or that sample and
never synthesizes. A remembered `preview_storage_path` is streamed only when it is this clone's
fish v2, legacy engine-free, or older s2-pro key. A 16-hex `v` token names
one of those keys. The opening bytes must look like audio: a zero-filled or
non-audio object is refused, and the walk still refuses a silent file. A
token whose object is missing or refused still tries the remembered key
before that walk. The picker does not play this cookie route. `previewUrl`
is `/api/tts/clone-preview/<payload>~<hmac>`. The HMAC key is
`getSessionSecret()` (`SESSION_SECRET`, else `INTERNAL_JOB_SECRET`); no new
env var. The prefix keeps it distinct from a session cookie. Comparison is
`timingSafeEqual`. The path must match
`previews/clones/<id>/<hash>.mp3`. The signature has no expiry, but it is
not the grant: the bytes route also requires the caller's session and
checks that the session owns the clone and the clone is not deleted, on
every fetch. Responses are `private, no-store` with CDN `no-store` and
`Vary: Range, Cookie`, for full reads and ranges alike, so nothing is
kept by a shared cache. Bump the media prefix to cut outstanding
signatures. The proxy does not set a session cookie on that path, and
same-origin picker requests send the existing one. The authenticated
route stays `private, max-age=31536000, immutable` for a full read, with
`Vary: Range, Cookie` and CDN `no-store`. `202` and `409` stay
`private, no-store`. `GET /api/tts/voices`
returns that signed `previewUrl` when a key is already known, and does not
ask the worker to prewarm a clone GPU. The picker preloads the selected clip as
metadata. On 4G it may fully preload that clip and metadata-preload up to
8. Save-data, 2G, 3G, and a browser with no network hint (mobile Safari)
do not preload the list. Selecting a clone does not POST `/api/capacity/warm`.
The first list for an unknown clone stats storage (at most three keys, four
clones at a time) and remembers the hit, or a miss for ten minutes. Later
lists do not stat. The list does not bake. The picker says "Preparing preview…"
only after a 202. A leftover Fish-id clone with no stored take still enqueues
one Fish bake on the worker and stores it only under the fish v2 key. A new
clone with a local `omni:` id does not enqueue a bake. Play serves the stored
sample. Lookup still serves a leftover Fish, legacy, or s2-pro take.
Creating a clone does not enqueue a preview bake. An older Fish-id clone
with nothing stored bakes on the first Play, one at a time. A failure is
terminal until Retry, which waits out a backoff.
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
2. Worker claims the lease and synthesizes a batch per tick, many ticks per invocation. Edge packs toward `ceil(chars / 8)` per section (floor 1,500, cap the voice max — 4,000 for Standard), breaking on a paragraph or sentence. The first section is about 1,500 characters for every provider except Kokoro and OmniVoice, including Fish, and it ends on a sentence. Kokoro keeps its shorter opening because a Kokoro section is already under that. OmniVoice packs section 0 at 300 characters so the opening is one 15 s piece. A heading does not close a section until it holds about 1,500 characters; a shorter chapter stays a marker inside the section, and finalize times it from that text offset. Edge runs a rolling pool: the tick claims the next claimable index whenever a lane frees instead of waiting on the slowest claim in one batch (`TTS_EDGE_GOOGLE_SECTION_CONCURRENCY`, default 8, clamp 1–16; with a tick deadline the pool keeps claiming until that deadline, and with no deadline a no-deadline tick keeps the fan-out-sized claim budget). Claims are in-memory and every finished section writes `segments_json`, so a restarted worker re-claims only unfinished sections. Fish and clones stay on the account cap (4, or 5 when nothing live is in flight) even when the tick is 8. A Fish book whose pack leaves a short tail after a multiple of 5 folds that tail into the previous section when it is the same chapter and still under the hard max. A 429 or 503 from Edge halves how many of those sections stay in flight; the section still retries with `TTS_RETRY_BACKOFF_MS`. Each finished section is checked while the rest of the wave continues. Transcription is **self-hosted Whisper by default** (`TTS_QA_PROVIDER=local`, `scripts/whisper-qa.py`, `faster-whisper` `base` int8 on CPU): no API key, no per-minute bill, about 5% WER at RTF ~0.02. Kokoro CPU books and OmniVoice clone books do not transcribe: no Whisper process, no whisper CPU task, and no transcript retry. They still retry one take on silence, on a duration more than 25% short of the calibrated characters-per-second rate (a long take is kept), and (clones) on a truncated take. Whisper keeps up with full-book generation and checks whole-book sections from index 2 onward. Indexes 0 and 1 still get duration and silence checks. Hosted Nova-3 QA still covers the opening sections when enabled. `TTS_QA_PROVIDER=deepgram` selects the older hosted `deepgram/nova-3` path through `OPENROUTER_API_KEY` (5s wall cap, worker thread), and `TTS_QA_PROVIDER=off` or `TTS_SECTION_QA_ENABLED=0` skips the check. An unrecognised provider value falls back to `local`, never to the paid endpoint. Local transcription is capped at `audioSeconds x 0.4` wall (10s floor, 180s ceiling) via `TTS_QA_WHISPER_BUDGET_MS`. Duration is read from the MP3 or WAV bytes in process. A repeated or missing run of 6+ words, word error over 15%, or duration more than 25% off the calibrated characters-per-second rate regenerates that section once, then splits at the nearest sentence and keeps the lower-error take. A transcript error, or a wait past the cap, keeps the audio and does not stop the book. When no transcriber can run, the worker logs the reason once (`qa skipped: whisper sidecar missing` or `qa skipped: deepgram needs OPENROUTER_API_KEY`) and finishes the book. One log line per checked section.
3. Progress lands in `segments_json` / `next_section_index`; the job returns to `queued` between waves
4. Each section is mastered as soon as it is synthesized. Ready sections of one book master together, up to the host core count (`CPU_MASTER_CONCURRENCY` overrides). A section is published when its master finishes, and playback stays in index order. Stock (Edge), Fish, and Paradee use the podcast chain: high-pass, low-mid cut, presence, light de-ess, loudnorm −16 LUFS / −1.5 dBTP, 44.1 kHz mono 128 kbps. An OmniVoice take that arrives without `premastered` still uses that podcast chain. A take the container already fast-encoded is published as-is. The graph inserts the shared voice curve (`src/lib/tts/voice-eq.ts`, `TTS_VOICE_EQ=0` turns it off) immediately before loudnorm, in that same ffmpeg pass. Kokoro sections (Drew, Esther, Walter, and Arthur) skip that loudnorm chain: the container, the local opener, the L4, and the take-home worker measure gated loudness, apply one gain toward about −16.7 LUFS (clamped to ±12 dB), and limit true peak to −1.5 dBTP in the same single-pass 44.1 kHz mono 128 kbps MP3 encode. Drew, Esther, and Walter measure the raw WAV. Arthur runs the light curve first (`equalizer` 120 Hz +2, 260 Hz −2.5, 3 kHz +1.5, `highshelf` 7.5 kHz −2, `acompressor` makeup 1), then the measured gain and limiter, then the approved low-end boost (`lowshelf` 180 Hz +3, `alimiter=limit=0.82`), and measures loudness after the curve, because the compressor drops the take several LU. The recipe carries `chain: "arthur"` only for Arthur, and the container returns `x-kokoro-master: arthur-light-v3`. Loudnorm is measured, then applied, on the non-Kokoro chains. ffmpeg and ffprobe for that pass are asynchronous, and ffmpeg in flight is capped at the CPU count, so one section's master does not freeze the other sections' QA. True peak at −1.5 keeps a short, peaky take a little under −16. It is not run through loudnorm again. Finish downloads the mastered sections together and packet-copies them. The splice search stops once a frame is comfortably quiet. The mix slice starts on a frame run the indexer accepted: a two-header coincidence inside the first frame is not a cut, and ffmpeg 8 rejects that file (exit 183, invalid data). A candidate that still fails to decode is skipped. When the rolling `full.mp3` already covers every section, finish does not place the Modal concat (and does not wait out `CPU_DISPATCH_ACCEPT_MS`). Those short ffmpeg calls are not held behind the section-master CPU cap. The crossfade is a short re-encode of the join window (under about two seconds), not a second pass over the book. The splice is kept when its sample step matches the audio beside it. A consonant in the window is not a click. A bad frame is skipped. A section that skipped the pass, or a mix with older unmastered sections, still uses the full-book encode. If every section was already mastered and the join still fails, finish crossfades and encodes without running loudnorm again. Frame positions come from the MP3 headers, so a long book does not start one ffprobe per section. A section under four seconds is re-encoded with the same crossfade into its neighbor (the rest of that neighbor stays a packet copy), so one heading does not send the book through the full encode. The fallback encode is limited to the decoded audio, and an upload that already landed is not marked failed when the lease has moved on. DeepFilter opt-in stays on the full encode (`TTS_SECTION_MASTER=0` forces it).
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
  Its transport includes the same ±10s skip as the player page. After the
  player page unmounts, a live book skips against the current published
  length, not the length frozen when the page left. A skip or seek
  re-reads the mini-player clock immediately, so the timestamp does not
  wait for the next `timeupdate`.
- Close pauses first, then drops `src` and sets `playbackState = "none"`, so
  the platform drops the notification instead of leaving a paused session.
  The publishers ignore events once the source is released.
- Listen-time speed is one `localStorage` key (`SPEED_PREF_KEY`,
  `ec-player-speed`) for every book: `src/hooks/use-playback-speed.ts` via
  `readSpeedPref`. A stored value that is not a 0.8–2.0 preset is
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
  block on its page whose heading matches. No PyMuPDF. A flat outline that
  prints `Volume Two` then `Part One` nests the Part under the Volume.
  Bookmarkless PDFs fall back to layout headings (`pdf-layout`): a line taller
  than the document body, or centered and set apart, after furniture, CIP, and
  printed-TOC lines are excluded.
- Kindle (`MOBI`/`AZW`/`AZW3`/`KF8`) is parsed natively from the vendored
  foliate-js `mobi.js` (MIT). MOBI6 `a[filepos]` TOCs and KF8 NCX trees become
  `mobi-toc` block markers. A resolved Kindle TOC is kept even when heading
  blocks also include the title page. KF8 `kindle:pos` offsets and MOBI6
  `filepos` anchors land on the target block inside that spine, because
  Calibre reuses ids such as `calibre_pb_1`. A nested NCX whose only top-level
  node is the book title keeps its letters and chapters. The hint is
  `mobi-toc` only when that TOC produced the outline. DRM-encrypted
  files fail with a clear error.
- Plain text strips the Gutenberg header/footer, keeps the body's headings, and
  a printed contents page may only CONFIRM them. Copyright/CIP lines and a
  dense printed contents region are masked before heading detection. A
  heuristic outline that bunches catalog lines in the first 0.5% of the book,
  or lets one chapter swallow more than 75% while later markers are back
  matter, degrades to labelled length parts. Real chapter headings stay. A
  book with no markers at all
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
`html-heading`, `mobi-toc`, `pdf-layout`, `heading-lines` **and `sections`**, so a book the deterministic
detector chapters correctly is not passed to the model. Pass `forceAi` to override (the rechapter script
does). A book with fewer than two detected chapters has no valid structure, so
AI chaptering still runs for genuinely unmarked prose. Printed-contents
lookup is O(entries + paragraphs): `chaptersFromPrintedToc` cleans and
heading-normalises each paragraph once and reuses the arrays.

**The authoritative chapter path has no model.** A book with no markers gets
labelled length parts (`source: "sections"`). The optional local classifier
(`CHAPTER_CLASSIFIER=1`) is the only model there, it runs on the CPU, and it
only vetoes markers the rules already accepted. A separate non-destructive
derived overlay (`chapter-overlay.json`, `source: "openrouter"`,
`src/lib/tts/chapter-anchors.ts`) may run after finalize when
`OPENROUTER_API_KEY` is set: the model returns anchors (`title`,
`sectionIndex`, `matchQuote`, `kind`) only, timestamps are computed
deterministically from measured section audio and crossfade math, and
`chapters.json` / `playback-chapters.json` / `section-starts.json` / ID3 tags
stay untouched and remain the fallback when the key is unset or the request
fails. The overlay runs on the always-on worker after concat returns, not
inside the Modal concat container, and packet batches run together. A ready
book is served timed `startSeconds` only. An overlay replaces the stored list
only when it has at least two chapters and keeps the stored headings,
including a chapter prefix. Bare roman headings (`II.`, `III.`) stay when
prose follows them. When a titled chapter heading is present, a bare numeral
inside that chapter stays under it and does not replace the titled list.
An outline-less PDF reorders columns only on a page whose line starts form
two columns, keeps a full-width line at its own vertical position, and keeps
numbered or lettered section headings.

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
searches outward from the measured offset. If that near search misses, it
searches again from the previous page. Column splitting changes PDF block
order, so `locateBlockStarts` finds a PDF block on its own page, and
`placeOutlineTitles` puts the outline marker on the printed heading. That
heading may carry a section number, wrap onto the next line, or sit behind
an appendix label. A contents row, a `References:` field label, and a
control-summary row are not the heading. A section heading that shares a
line with later citations stays the heading. When the page search misses
the printed title, the marker is placed on the heading after the same
narration rewrite, so a dropped phrase still starts the chapter. A blank PDF page keeps its slot in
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
 providers/{openrouter,fish,edge,grok,gemini,paradee,omnivoice}.ts # no google.ts: Google Cloud TTS is retired; no openrouter-clone.ts: Drama 3 is gone
 process-job.ts, stream-session.ts, concat-audio.ts, stream-finalize.ts, job-scratch.ts, mastering.ts, voice-eq.ts, mastering-worker.ts, schema-migrate.ts
 section-index.ts, section-cache.ts, fish-slots.ts, id3-chapters.ts
src/lib/async-pool.ts # Bounded-concurrency map shared by every worker loop
src/lib/paragraph-spans.ts # Blank-line paragraph offsets, one copy
src/lib/source-text.ts # The one paragraph pass for paste, URL, and upload text
src/lib/player/playback-chapters.ts # Player chapter list + measured timestamps
src/lib/player/playback-speed.ts # Listen-time 0.8–2.0 in 0.05 steps, remembered per browser (not Fish speed)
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
FISH_API_KEY=... # Leftover Fish books, Clara, and fish-narrator. Not used to create a clone.
# FISH_API_BASE_URL=https://api.fish.audio # optional override
# YOUTUBE_API_KEY=... # Data API v3 search on the Clone screen (Vercel). Signed-in users only. search.list is 100 quota units; videos.list is durations only. Not used to download audio.
# YT_SERVER_CLIPS_EMAILS=you@gmail.com # Allowlist for server-side YouTube sections. APIFY_TOKEN stays on the worker only.
# FISH_S2_PERFORMANCE=1 # Off unless set. Fish sections get validated S2 tags from lexical cues in the text. No model call, and nothing to read first. Hosted sampling stays at the API default.
# FISH_S2_HOSTED_SAMPLING=1 # Separate from the tags. Sends 0.9,0.9 on the hosted Fish body. Off, because 0.9 adds clone variance on untagged sentences and was not measured as safer than the API 0.7/0.7.
# CHAPTER_CLASSIFIER=1 # optional local zero-shot model for borderline plain-text heading lines. CPU, ~13 ms/line. Vetoes only.
# CHAPTER_CLASSIFIER_VETO_BELOW=0.22 # heading score below which an accepted marker is dropped
# CHAPTER_CLASSIFIER_PROMOTE_ABOVE=0.72 # score above which a rejected line is added (needs CHAPTER_CLASSIFIER_PROMOTE=1)
# Derived chapter overlay (chapter-overlay.json) after finalize. Uses the same
# OPENROUTER_API_KEY; unset/disabled means the stored chapters are the only source.
# CHAPTER_ANCHOR_ENABLED=0 # opt out of the overlay even with OPENROUTER_API_KEY set
# CHAPTER_ANCHOR_MODEL=qwen/qwen4-35b-a3b # OpenRouter model for anchor detection
# CHAPTER_ANCHOR_TIMEOUT_MS=30000 # per-request timeout, 500–120000
# CHAPTER_ANCHOR_RETRY_MS=1500 # delay before the one retry, 0–30000
# CHAPTER_ANCHOR_PACKET_CHARS=18000 # packet budget per model request, 1000–80000
# OPENROUTER_BASE_URL=https://openrouter.ai/api/v1 # same override as transcript QA
# Overlay runs on the always-on worker after concat, and the drain retries a ready book that still has none.
# ECHO_OPERATOR_TOOLS=1 # production master switch for Fish markup. Off until set.
# ECHO_OPERATOR_USER_IDS=user_... # preferred. Durable ids (not the Google subject). Operator can read any job.
# ECHO_OPERATOR_EMAILS=you@gmail.com # only a verified Google email on users.email. Empty allowlist denies.
GEMINI_API_KEY=... # Optional direct fallback (Gemini TTS)
GEMINI_TTS_MODEL=gemini-2.5-flash-tts
XAI_API_KEY=... # Optional direct fallback (Grok TTS)
XAI_TTS_URL=https://api.x.ai/v1/tts

# ── Clone generation: no allowance ─────────────────────
# There is no character cap. Do not reintroduce a cap.
# Real provider auth, quota, and billing errors still surface as errors.
# OMNIVOICE_BATCH_SIZE=6 # Sections per OmniVoice GPU call after the head section (1–8). The head (lowest missing index) always goes alone.

# ── Workers ────────────────────────────────────────────
INTERNAL_JOB_SECRET=... # Required — protects /api/jobs/[id]/process
CRON_SECRET=... # Required — protects /api/cron/process-jobs
# TTS_SECTIONS_PER_TICK=8 # Edge claim budget. Kokoro lanes ignore it. Fish stays at 5.
# TTS_EDGE_GOOGLE_SECTION_CONCURRENCY=8 # Edge sections in flight. Clamp 1–16. A 429 or 503 halves this. Fish ignores this.
# KOKORO_WORKER_INFLIGHT= # Unset: Contabo RAM / WAV budget. Caps in-flight Kokoro calls in this process.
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
TTS_POLL_NUDGE_BUDGET_MS=0 # Production: polls are read-only. Do not synthesize on GET /api/jobs
TTS_MAX_TICKS_PER_WAVE=40
TTS_RETRY_BACKOFF_MS=1000
WORKER_URL=https://worker.echomancer.xyz # Vercel → Caddy on the VPS
WORKER_SECRET=... # Shared with the VM (falls back to INTERNAL_JOB_SECRET)
EXTRACT_WORKER_URL=https://echomancer-extract.<account>.workers.dev # Fallback only, when WORKER_URL is down
EXTRACT_WORKER_SECRET=... # Bearer shared with the Worker; falls back to INTERNAL_JOB_SECRET
# EXTRACT_NODE_CONCURRENCY=1 # Warm extract children on the VM. Separate from WORKER_CONCURRENCY. Default 1.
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
# TURSO_REQUEST_TIMEOUT_MS=30000 # Per-request timeout for the shared libSQL fetch (default 30s). Node/Vercel and the VM worker only; the Cloudflare extract worker and standalone calibration CLI build their own clients. First-pass schema DDL also uses it.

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

## Reader usage

`src/lib/billing/reader-usage.ts` reserves one server-sized chunk at a time.
Only `reserved` starts synthesis. Renew a slow call before its TTS lease
expires. Commit valid audio with its measured seconds before delivery;
release in `finally`, including on silence, failure or cancellation. Never
synthesize again for `generated` or `pending`. Stable session/chunk IDs
must identify immutable ranges, never page text or URLs. `monthlyUsage.hours`
counts completed books and generated chunks. Active holds reduce admission
capacity only. Propagate usage errors; never substitute zero.

The web quota check is provisional. Before rendering frozen book text, call
`reserveBookUsage` with the live job lease. Its write batch competes with
reader holds, excluding the same job's previous reservation. Job triggers
renew on heartbeat, release on terminal failure, cancellation or deletion,
and convert to completion in the ready write. A new wave rechecks the UTC
month; uninterrupted work settles in its admission month. Do not add a
second post-ready charge or rescan book history on every reader sentence.

## Schema

`src/lib/tts/schema-migrate.ts` → `ensureTtsJobColumns()` runs on request paths
and is **additive only** (`CREATE TABLE IF NOT EXISTS`, `ALTER TABLE ADD COLUMN`).
It owns `jobs`, `uploads`, `usage_logs`, `cloned_voices`, `clone_uploads`, `fish_inflight`, `bookmarks`, `playback_positions`. `migrate-turso.sql` is
the same schema for a fresh database and is also non-destructive — add new
columns to the `JOB_COLUMNS` list in `schema-migrate.ts`, not to the SQL file.

## Tests

`npm run test:run` — route handlers run for real against an in-memory libSQL
database and a temp storage directory; only the speech provider is faked
(`src/test/harness.ts`). Before finishing work, `npm run lint`,
`npm run typecheck`, `npm run test:run` and `npm run build` must all pass.

## Browser HTML reader

`extension/src/extract-html.ts` is an inert content-script library. Only call
`extractHtml(document)` on an explicit read action, before focus changes.
Keep ranges local, pass only the returned text for speech, and call `dispose()`
on stop or replacement. Run `npm run test:clip-slider -- browser-extraction`
with Chrome or set `PLAYWRIGHT_CHANNEL=msedge` for Edge.

## Browser PDF reader

Only iterate `extractPdf` in a trusted extension document on an explicit
read. Use the active tab URL, never a page-supplied URL. Package
`extension/src/pdf-worker.ts` as `/pdf-worker.js` (see TECHNICAL_DESIGN).
Run `npm run test:clip-slider -- browser-pdf` with Chrome or set
`PLAYWRIGHT_CHANNEL=msedge` for Edge.

Build the unpacked MV3 reader with `npm run build:extension` before
`npm run test:extension`. This includes PDF fixtures and the toolbar-to-audio
path. The browser checks use mock speech, not production timing data.
Keep credentials in trusted
extension contexts and do not add page reads on load. See `extension/README.md`.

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
