# Echomancer v2 — Technical Design (Code Walkthrough)

**Audience:** someone who will open the repo and follow along. This document is
organized as a **map of the code**. Every important module is named, major
exports are explained, and end-to-end flows are traced through concrete files
and functions.

**Live app:** [echomancer.xyz](https://echomancer.xyz) (operator-reported;
the package name and the README host are `echomancer-v2`). **Refreshed against
`main` at `d790899a` (#520) on 2026-12-28.** Between the 2026-12-04 refresh
(`6d7ffc2`, #381) and #463, the repo removed coins and per-plan clone limits in
favor of paid subscriptions (Standard / Go / Premium, #410, #416), deleted
listen-prep (#404, #419), the Fish hybrid opening (#418), and the per-book
quarter-fleet Kokoro cap (#402), added single-stream live playback for
generating books (#408, #433, #436, #437, #441), moved OmniVoice clone reference
cutting to Modal CPU with Cohere Transcribe 2 Nano (#424, #426), added
fast-speaker speech-rate calibration and local mastering of `playNow` openers
(#454), added the local ONNX Kokoro Section 0 opener (#450), Modal Kokoro CPU
New Book warm (#449), and L4 GPU handoff (`echomancer-kokoro-gpu`, #440, #452,
#453), added `pdftotext` worker extraction for text-layer PDFs (#439), Library folders
(#394, #428, #447), GitHub Actions auto-deploy to Contabo (`deploy-contabo.yml`,
#455), `remote_calls` partial-index close and 14-day retention (#456), and
Echomancer Studio (#457–#461), which is currently gated off in production behind
`NEXT_PUBLIC_STUDIO_ENABLED` (default `false`, #462). #463 refreshed this file
against `2525b204`; this pass corrects claims that refresh left stale.

**Since #463 (`d790899a`, #520, 2026-12-28):** George is retired and **Arthur**
is the British male Kokoro narrator (stock Kokoro-82M with a denoised
voice pack; #473, #475, #477, #479, #489, #493, #495, #502). Arthur's default
forward is Track 8 with optional `ARTHUR_PROSODY_RULES=1` Prosody G (Drew stays
on G, Heart and Walter render stock), and every Kokoro book sends section 0
straight to the L4 (#483, #484). Artificial Modal fleet ceilings were
removed (#469, #472) and the Modal S2 clone engine was deleted (#471).
Kokoro first-audio work added rolling master publication, `playNow` sections
0–1, fast container/worker MP3 encode, the faster opener daemon, and coalesced
segment writes (#465–#468, #481, #482, #501). OmniVoice TTFA work added
container fast-encode and `premastered` takes, kernel baking, restore warmup,
restore-page caching, and `-edge55` soft-onset trimming (#485–#488, #491–#492,
#508). Clone creation no longer calls Fish: new clones store a local `omni:`
id and preview from the stored sample (#500). Android gained a Capacitor app
with a native lock-screen media session, 10-second skip, and PKCE Google
sign-in handoff (#503–#507, #512), plus TWA asset links and a maskable icon
(#499). The mini player gained 10-second skip and an immediate post-skip
clock (#510, #511); listen speed reaches 2.0×. Transcript follow-along is now
anchored to narrated audio with on-demand Whisper word timestamps (#518), and
the transcript chrome was simplified and tightened (#519, #520). Finalize writes a non-destructive
OpenRouter chapter overlay (`chapter-overlay.json`) anchored by Qwen4 (#516,
#517). #516 also shortened the first-audio path (section-0 QA skip, extract
drain wake, TTFA markers).

**Companion docs:** `AGENTS.md` (agent/ops cheat sheet), `WORKER.md`
(VM + pm2 + Caddy), `DEPLOYMENT.md`, `TURSO_R2_SETUP.md`, `README.md`.
Procedures live in the runbooks, which this file does not duplicate:
[`docs/cpu-modal-runbook.md`](docs/cpu-modal-runbook.md) (Modal CPU tasks),
[`docs/sowell-voice-runbook.md`](docs/sowell-voice-runbook.md),
[`docs/drew-walter-voice-runbook.md`](docs/drew-walter-voice-runbook.md),
[`docs/heart-voice-runbook.md`](docs/heart-voice-runbook.md) (Kokoro voices),
[`docs/kokoro-local-runbook.md`](docs/kokoro-local-runbook.md) (local ONNX
daemon and section-0 opener), and
[`docs/kokoro-onnx-runbook.md`](docs/kokoro-onnx-runbook.md) (ONNX CPU fleet).
Playback/clip recovery is in
[`docs/playback-clipping-reliability.md`](docs/playback-clipping-reliability.md),
and background playback in
[`docs/mobile-background-playback.md`](docs/mobile-background-playback.md).

## How to read claims

This file is the code walkthrough. It is not a release note, and a sentence
here is not a live-host probe. Read each claim as one of these:

| Class | What it means |
|-------|----------------|
| **Implemented** | What current source does. The path is named. |
| **Code default** | The value when the env var is unset. |
| **Deploy override** | A live setting that is not the code default. `/ready` and `status()` do not show a Modal autoscaler override. |
| **Measured** | A number from a named job, a fixture, or an offline calculation. Not a promise for the next book. |
| **Goal** | A product target the code does not enforce. |
| **Operator-reported** | Stated by the operator or written only in an env example or runbook. This checkout cannot confirm it. |
| **Not verified** | This repository does not prove it. Do not treat a blank runbook checklist as a completed proof. |

**Verification scope:**

- This refresh did not render a book, run tests or lint, or call a live
  endpoint. Refreshed claims are taken from source at `d790899a` (#520). The
  dead-path cleanup removed test-only and Google/S2-era code; the other
  verification limits below are carried forward from earlier audits.
- Which Modal image versions are deployed, and which `*_ENABLED` voice
  flags are set on Vercel and the VM. Source defaults are stated; live
  values are not.
- Snapshot coverage per GPU type. The runbook's rule is 2–3 snapshots per GPU
  type, judged by wall-clock restore, not by `boot=restored`.
- Job `75944dc9` (2026-11-06) was not regenerated. The code stops a *new*
  book from being assembled that way; it does not repair that file.

**Operator-reported state (carried from the 2026-11-07 audit; not re-checked):**

- The take-home worker runs on an always-on VM reported as Contabo. The
  worker code does not name a cloud vendor (`src/worker/takehome-server.ts`);
  "Contabo" is that report, not a string the process checks.
- The default clone app when configured is `echomancer-omnivoice`; its live
  autoscaler settings are not verified here.

**GPU guard rails that are Implemented in source:**

- Default clone app when configured is `echomancer-omnivoice`
  (`modal/omnivoice_worker.py`, `modal/omnivoice_contract.py`): L4 by default,
  A10G allowed, `min_containers=0`, scaledown default 10s with
  `OMNIVOICE_SCALEDOWN_SECONDS` clamped to at most 10.
- A stored `modal` pin is still readable. A book on that pin whose sections
  are all stored still assembles. A retry or failed section that still has
  its stored take (`rawPath` or `path`) is remastered and is not claimed for
  the removed engine. A book that still needs a section spoken fails with
  "This book's voice engine is no longer available. Make the audiobook
  again." Retry of that unfinished book is refused on the same rule. A ready
  book keeps its stored audio. New books are never pinned to `modal`.
- Pytest under `modal/` strips `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET`, and
  `MODAL_PROFILE`, points `MODAL_CONFIG_PATH` at an empty file, refuses DNS
  and connections to `*.modal.com` / `*.modal.run`, and makes
  `Client.from_env` raise (`modal/no_live_modal.py`, `modal/conftest.py`).

There is no per-account or global character allowance on clone generation.
There are no per-book or daily dollar or wall-time caps, and no reservation
ledger. Per-call HTTP waits and function timeouts still apply. A real provider auth, quota, or billing
error is still an error and keeps the provider's message.

---

## Table of Contents

1. [What the product is, and the architecture](#1-what-the-product-is-and-the-architecture)
2. [Repository map](#2-repository-map)
3. [Request lifecycle](#3-request-lifecycle)
4. [Identity & sessions](#4-identity--sessions)
5. [Ownership guards](#5-ownership-guards)
6. [Rate limiting](#6-rate-limiting)
7. [Database (Turso)](#7-database-turso)
8. [Schema & runtime migrations](#8-schema--runtime-migrations)
9. [Uploads & text extraction](#9-uploads--text-extraction)
10. [Storage abstraction (local + R2)](#10-storage-abstraction-local--r2)
11. [Storage HTTP proxy](#11-storage-http-proxy)
12. [Voice catalog](#12-voice-catalog)
13. [Personas, accents, style honesty](#13-personas-accents-style-honesty)
14. [TTS providers](#14-tts-providers)
15. [Audio formats & silence guards](#15-audio-formats--silence-guards)
16. [Jobs API — create & list](#16-jobs-api--create--list)
17. [Job detail, cancel, retry, delete](#17-job-detail-cancel-retry-delete)
18. [Live stream path](#18-live-stream-path)
19. [Take-home worker (always-on VM + leases)](#19-take-home-worker-always-on-vm--index-stable-fan-out)
20. [Download & concatenation](#20-download--concatenation)
21. [Pricing & ETA](#21-pricing--eta)
22. [Frontend surfaces](#22-frontend-surfaces)
23. [Errors & UX copy](#23-errors--ux-copy)
24. [Testing](#24-testing)
25. [Environment & deployment knobs](#25-environment--deployment-knobs)
26. [Invariants checklist](#26-invariants-checklist)
27. [Glossary](#27-glossary)
28. [Cost, scaling & prewarm](#28-cost-scaling--prewarm)
29. [Known limitations](#29-known-limitations)
- [Remote calls](#remote-calls)

---

## 1. What the product is, and the architecture

Echomancer turns an uploaded document (or pasted text, or a public URL) into
listen-able audio. Two customer paths share one upload:

| Customer language | `job_kind` | What the code does | Host |
|-------------------|------------|--------------------|------|
| Live Stream | `stream` | Pipe provider audio live; cap chars/time; store **no** audio | Vercel |
| Get the whole book | `takehome` | Freeze speakable sections → synthesize → master → R2 → join | Always-on VM worker, with Modal for GPU/CPU work |

`generation_mode` is always `"stock"` in v2. The Voice tab opens on the slim
stock list (§1.3); cloning is the other path.

Rough money: take-home price is dynamic from character count × voice rate
(`src/lib/tts/pricing.ts`).

### 1.1 Production topology

| Piece | Where it runs (Implemented unless marked) |
|-------|----------------|
| App + API | Next.js App Router on Vercel (`echomancer.xyz`; package name and README host `echomancer-v2`). Upload presign, job create/list, storage proxy, Live Listen, Live Stream, auth. Functions run in `dub1` (`vercel.json` `regions`), next to Turso in `aws-eu-west-1`. No Vercel cron. |
| Database | Turso (libSQL). It is also the queue: jobs, leases, CPU tasks, provider slots, remote-call ledger (§7, §19, §28). |
| Objects | Cloudflare R2 (`src/lib/r2-storage.ts`), local disk when R2 is unset. |
| Whole-book orchestration | Always-on VM. Node + pm2 process `echomancer-takehome` (`src/worker/takehome-server.ts`), bound to **`127.0.0.1:8788`**. Caddy on the VM terminates HTTPS for `WORKER_URL`. Pushes to `main` auto-deploy via `.github/workflows/deploy-contabo.yml` (waits for `inflight=0` and `extractInflight=0`, fast-forwards `main`, runs `npm ci --omit=dev` on lockfile change, restarts pm2, and verifies `/health`). Host vendor is **Operator-reported** (Contabo); the code does not check it. Runbook: `WORKER.md`. |
| Document extract | Warm child process of the worker (`POST /extract`, `src/worker/extract-child.ts`); Cloudflare `workers/extract` when that POST fails; Vercel as the last resort (§9). When a read finishes and releases `waiting` take-homes, Cloudflare and the CPU extract path send a best-effort `POST $WORKER_URL/drain` so the book does not wait out the 15s poll. |
| Clone GPU | Default when `OMNIVOICE_TTS_URL` and `OMNIVOICE_TOKEN` are set: `echomancer-omnivoice` (`modal/omnivoice_worker.py`, `modal/omnivoice_contract.py`), L4 by default or A10G, `min_containers=0`, scaledown default and maximum 10s. A new `omni:` clone never falls back to Fish. A leftover Fish-id clone uses the direct Fish API while OmniVoice is unset. A stored `modal` pin remasters a section that still has its stored take, fails an unfinished book only when a section has no stored audio left, and does not change narrator. |
| Kokoro voices | Modal app `echomancer-sowell` (`modal/sowell_worker.py`, image `workers/sowell/Dockerfile`): CPU Kokoro-82M serving Drew (fine-tuned weights on the `andrew-distill` volume), Arthur (stock Kokoro-82M and denoised pack `/kokoro/arthur/arthur_voice_denoised.pt` on that volume), Esther (`af_heart`), and Walter (`sowell`). `cpu=2`, `memory=8192` (torch and the measured ONNX default), `min_containers=0`, no `max_containers` ceiling (Modal scales to the workspace account limit), `scaledown_window` default 5 s. ONNX serves 4 calls per container. Torch stays one call per container. With `KOKORO_LOCAL=1`, all four voices use a local server on the take-home host; with `KOKORO_LOCAL_OPENER_URL` (ONNX only), section 0 alone can use that local daemon while sections 1+ run on Modal. Every Kokoro book can hand off to Modal app `echomancer-kokoro-gpu` (`modal/kokoro_gpu_worker.py`, L4 GPU, fp32, `min_containers=0`, no `max_containers` ceiling, scaledown default 5 s) when `kokoroGpuEnabled()` is true (`KOKORO_GPU_URL` plus a token from `KOKORO_GPU_TOKEN`, `SOWELL_TOKEN`, or `DREW_TOKEN`; `KOKORO_GPU=0` and `KOKORO_LOCAL=1` keep it off). The tick sends section 0 straight to the L4. That POST restores the GPU snapshot and returns section 0 audio. Later sections follow once this tick's first L4 reply has landed, for Drew, Esther, Walter, and Arthur, at any book length. Arthur's default forward is Track 8 on every fleet; `ARTHUR_PROSODY_RULES=1` opts him into Prosody G on torch. Drew stays on Prosody G and Heart and Walter render stock. A hard miss falls back to the local opener and the CPU fleet, except when Drew or Arthur's optional Prosody G cannot run on the ONNX CPU fleet (with `ARTHUR_PROSODY_RULES=1` + `KOKORO_RUNTIME=onnx`, an Arthur hard L4 miss does not fall back to ONNX CPU). Arthur's default Track 8, Heart, and Walter fall back. |
| Mobile app | Capacitor Android shell under `mobile/capacitor-android/` (`xyz.echomancer.app`, v1.0.3; TWA `xyz.echomancer.twa` is separate). `PlaybackKeepAliveService` owns a `MediaSessionCompat` + MediaStyle notification with 10-second skip (audio focus stays with the WebView). `PlaybackProvider` mirrors metadata/state/position onto `window.EchomancerNative` (`src/lib/player/native-media-session.ts`). Google sign-in for the WebView runs through a Chrome Custom Tab and a one-time PKCE code (`/auth/app-start` → `/auth/app-handoff` → `echomancer://auth/callback` → `/auth/app-callback` → `POST /api/auth/app/exchange`). APK builds are in `.github/workflows/android-apk.yml`; `/.well-known/assetlinks.json` lists both package names and the manifest has a maskable icon. |
| CPU tasks | Modal app `echomancer-cpu` (`modal/cpu_worker.py`, image `workers/cpu/Dockerfile`): `master`, `whisper`, `concat`, `extract`, and OmniVoice clone `reference` (cut + Cohere Transcribe 2 Nano) tasks when `CPU_RUNNER=modal`. `min_containers=0`, no `max_containers` ceiling, `CPU_FUNCTION_CPU` 2, `CPU_FUNCTION_MEMORY_MB` 4096, `CPU_SCALEDOWN_SECONDS` 10. The five-minute New Book warm is a worker keepalive when that variable is set on the worker below 300s; it is not a 300s idle window on every task. With `CPU_RUNNER` unset (the code default) the same tasks run on the VM (§19). Whether production has `CPU_RUNNER=modal` is not verified here; `env.worker.example` shows it commented out. |
| Fish API | Direct Fish (`FISH_API_KEY`, `src/lib/tts/providers/fish.ts`): leftover books pinned to `fish`, stored Clara books, leftover `fish-narrator`, Fish Live Listen, and a leftover Fish-id clone preview bake. Clone creation does not call Fish. A new clone with a local `omni:` id plays its stored sample and does not bake. Native model id `s2.1-pro-free` (`FISH_NATIVE_FREE_MODEL`). |
| Edge TTS (legacy) | Microsoft Edge Read Aloud websocket (`src/lib/tts/edge-tts.ts`): stored Andrew/Ava/Libby/Ryan/Michelle books, and new Ava/Libby/Michelle requests until Esther is configured. |
| Paradee (legacy) | `src/lib/tts/providers/paradee.ts`: only a book already stored as Echomancer Andrew (`echomancer-andrew`). A new request that names that id is coerced to Drew. |
| Not called | Google Cloud TTS (stored Randolph audio still plays). Drama 3 / OpenRouter for clones. |

### 1.2 Book lifecycle (one paragraph per step, details in the linked sections)

1. **Upload or paste.** `POST /api/pdf/upload` presigns; the browser PUTs to
   R2; `POST /api/pdf/upload/[id]` dispatches extract. Paste and URLs go
   through `POST /api/text/upload` and are `ready` at once (§9).
2. **Extract and clean.** `runUploadExtract` writes `pdfs/<uploadId>/content.txt`
   and `chapters.json`. There is no background model pass: the only clean is
   the deterministic one (§9, §15 `deterministic-clean.ts`). When the read
   finishes, the extract host releases `waiting` take-homes and wakes the
   worker drain (`POST /drain` from Cloudflare and the CPU runner).
3. **Create.** `POST /api/jobs` only inserts (`queued`, or `waiting` while the
   file is still being read), reserves `takehome_create_keys`, and wakes the
   VM with `POST $WORKER_URL/jobs` (§16, §19).
4. **Queue, leases, admission.** The VM drain claims a lease
   (`claimTakehomeLease`), respecting per-user and global caps,
   `takehome_fairness`, and provider slots. Every remote call is admitted by the remote-call layer,
   which joins a call already in flight and refuses a stopped book
   (§19, §28, "Remote calls").
5. **Freeze and section.** The first claim cleans and converts the book,
   packs the first 8 sections, and returns so those opening sections can
   start. The rest of the pack finishes in the background with the same
   packer, and `sections.json` is stored only once that full pack exists.
   `playback-chapters.json` is written on a worker thread after section 0
   is ready. If that worker cannot start, the speakable fold yields and
   the walk continues one chapter per event-loop turn. A later tick or
   finalize starts the walk again when that file is missing and this
   process has none in flight. Finalize waits for that write before it
   times the tree. Later ticks never re-split
   (§19 "Index invariant").
6. **Render.** Each section index is bound to one synthesis call: Kokoro CPU,
   Edge, Paradee, OmniVoice, or Fish (§12, §14).
7. **Master.** Each take is stored raw, then mastered to
   `sections/NNNN.mp3` with the voice EQ stage (`voiceEqStageAf`, the shared
   warm curve) and loudnorm (−16 LUFS).
   A section is `ready` only once mastered (§19 "Queue hardening", §20).
8. **Join and ready.** When every index is ready the job is `ready`; the join
   packet-copies mastered sections into `full.mp3` with crossfades and ID3
   chapters. After concat returns, the always-on worker runs the derived
   chapter overlay (best-effort, only when `OPENROUTER_API_KEY` is set) and
   writes `chapter-overlay.json` beside the book; existing chapter files are
   untouched (§20). The Modal concat container only clears a stale overlay.
   A book with holes is `failed` with its audio kept (§19, §20).
9. **Listen.** The root playback shell plays sections while the join runs,
   then `full.mp3`; resume and bookmarks are per listener. Chapters prefer a
   valid derived overlay. Opening the transcript asks the worker for anchored
   sentence timings for the playing section and one ahead (§17, §22).

### 1.3 Voices (current `main`)

Catalog ids and the code that decides them: `src/lib/tts/standard-voice.ts`,
`src/lib/tts/kokoro-voice-ids.ts`, `src/lib/tts/catalog/index.ts`
(`listedStockIds`, `listSlimDefaultCatalogVoices`).

| Name | Catalog id | Engine | Listed when |
|------|-----------|--------|-------------|
| **Drew** (default) | `drew` | Fine-tuned Kokoro-82M on `echomancer-sowell` | `drewReady()` (`DREW_ENABLED=1`, `DREW_URL`, `DREW_TOKEN`) |
| **Esther** | `heart` | Stock Kokoro `af_heart` (`HEART_DISPLAY_NAME = "Esther"`, `src/lib/tts/heart-voice.ts`) | `heartReady()`: `HEART_ENABLED=1`, `HEART_URL` (host, no path), `HEART_TOKEN` |
| **Ava** | `ava` | Edge `en-US-AvaNeural` | Only while Esther is **not** ready |
| **Libby** | `libby` | Edge `en-GB-LibbyNeural` | Only while Esther is **not** ready |
| **Arthur** | `arthur` | Stock Kokoro-82M with a denoised British pack, length-bucketed, speed 1.0 | `arthurReady()` (`ARTHUR_ENABLED=1`, `ARTHUR_URL`, `ARTHUR_TOKEN`) |
| **Walter** | `sowell` | Kokoro (Walter pack) | `sowellReady()`; appended last |
| Your clones | `clone:<uuid>` | OmniVoice by default when configured, else Fish | Owner's session |

List order: Esther not ready → Drew, Ava, Libby, and the British male
(+ Walter). Esther ready → Drew, Esther, and the British male (+ Walter).
The British male is Arthur when `arthurReady()`. A voice
whose endpoint is not ready is dropped from the list. A request with no
voice uses Drew and is 503 `DREW_NOT_CONFIGURED` when Drew is not ready.

**Coercions** (`coercePlainCatalogVoiceId`, run on a new request in
`POST /api/jobs` and on a saved pick, never on a stored row; `{ heart }` is
`heartReady()`):

| Requested | Esther not ready | Esther ready |
|-----------|------------------|--------------|
| `andrew`, `standard`, `echomancer-andrew`, `randolph`, bare `expressive` | Drew | Drew |
| `ryan` | Arthur once Arthur is ready | Arthur once Arthur is ready |
| `ava` / `libby` | stays Ava / Libby (Edge) | Esther |
| `clara` | Libby | Esther |
| `michelle` | stays Michelle (Edge) | Esther |
| `heart`, `af_heart` | Esther (`heart`) | Esther (`heart`) |
| `walter` | `sowell` | `sowell` |
| `… (expressive)` suffix | stripped, then the rules above | same |

A **stored** book keeps its row: Andrew, Ava, Libby, Ryan, and Michelle books
still synthesize on Edge; Echomancer Andrew on Paradee; Clara on Fish with its
curated `reference_id`; Randolph is played from its saved file and is never
synthesized (`isRetiredGoogleSynthesis`); a stored **George** (`george` /
`bm_george`) book is never re-spoken (`isRetiredGeorgeSynthesis`): a finished
file is parked `ready`, an unfinished one stops with "This narrator is no longer
available. Audio already saved for this book is unchanged." A new request that
still sends `bm_george` with no catalog id is 400 `INVALID_VOICE` rather than
silently becoming Drew.

**Stock previews** are committed files (`public/voice-previews/<id>.mp3`:
`drew`, `heart`, `ava`, `libby`, `arthur`, `sowell`, plus unlisted
`standard`, `ryan`, `echomancer-andrew`). `POST /api/tts/preview` returns
those bytes; nothing is synthesized for a listed stock preview (§14
`browser-speech.ts`).

**Clone previews** read stored audio and never synthesize on the request path.
A new clone has a local `omni:<cloneId>` id and **no Fish bake**: Play serves
the cleaned `sample_storage_path` (`X-Echomancer-Preview-Resolve: sample`)
unless a cached take already exists. `GET /api/tts/clones/[id]/preview` checks
the fish v2 key, then the legacy engine-free key, then an older s2-pro key; a
leftover Fish-id clone with nothing stored enqueues one **Fish** bake on the
worker (`POST /clone-preview`) and answers `202 PREVIEW_PREPARING` (polling
`?poll=1` only reads the ledger; `POST … { retry: true }` is the Retry button).
A failed bake answers `409 PREVIEW_BAKE_FAILED` until Retry. A stored preview is
served `private, max-age=31536000, immutable`. Preview playback reads stored
audio and does not call a clone GPU. Selecting a saved clone warms OmniVoice via
`POST /api/capacity/omnivoice-warm`, dispatched through the take-home worker.
A Kokoro row still warms that CPU app (§28).

There is no customer control for clone emotion, Fish generation speed
(`prosody.speed` is chosen in `src/lib/tts/narration-pace.ts`), or narration
pauses, joins, and titles. The player's listen-time `playbackRate`
(0.8–2×) does not re-synthesize.

A take-home clone book uses its stored `jobs.provider_pin` (`omnivoice`,
`fish`, or a legacy `modal`). A cold OmniVoice pool parks the book. When
the wait expires the book fails. It does not switch engine. An unfinished
book still pinned to `modal` fails with "This book's voice engine is no
longer available. Make the audiobook again." A legacy `drama3` pin is
re-pinned to Fish before synthesis.

---

## 2. Repository map

```
src/
  proxy.ts                     # Next.js middleware (anonymous session mint, ec_signed_in hint)
  app/
    page.tsx                   # Landing upload / paste (+ homepage JSON-LD)
    layout.tsx                 # Fonts, theme, PlaybackProvider (root <audio>), root search/share metadata
    pricing/page.tsx           # Standard / Go / Premium plans + Stripe checkout
    about/page.tsx             # What Sonalit is, three steps, why it exists
    privacy/page.tsx           # Standard privacy policy (plain English, no vendor names)
    {pdf,epub,kindle}-to-audiobook/page.tsx # Format landing pages
    sitemap.ts, robots.ts      # Public sitemap / robots on sonalit.io (app + API disallowed)
    not-found.tsx              # Dark not-found screen (also /terms)
    sign-in/                   # Google + email sign-in, /sign-in/confirm
    auth/
      app-start/route.ts       # Capacitor custom-tab sign-in start (CSRF + PKCE challenge cookie)
      app-handoff/route.ts     # One-time code handoff for the WebView (after Google callback)
      app-return/page.tsx      # Opens echomancer://auth/callback?code=…
      app-callback/page.tsx    # WebView page that exchanges the one-time code
    dashboard/
      layout.tsx               # Nav shell
      voice/page.tsx           # Narrator picker + clone + job create
      queue/page.tsx           # Library + folders + polling
      studio/page.tsx          # Studio workspace (redirects to Library unless NEXT_PUBLIC_STUDIO_ENABLED=true)
      player/[id]/page.tsx     # Player, chapters, transcript, bookmarks, Studio sheet (flag-gated)
      player/[id]/markup/      # Operator-only Fish markup
      account/                 # Settings + billing portal
    api/
      pdf/upload/              # JSON presign. Browser PUTs to R2.
      pdf/upload/[id]/         # complete + poll extraction
      pdf/upload/[id]/object/  # local PUT when R2 is unset
      text/upload/             # Paste or public URL
      jobs/                    # Create / list
      jobs/[id]/               # Detail / rename / retry / delete
      jobs/[id]/{cancel,download,export,stream,takehome,process,transcript,markup,pronunciation}/  # cancel is the Stop button
      jobs/[id]/transcript/timing/  # Anchored sentence timing for one section (worker Whisper words)
      jobs/[id]/sections/[index]/{regenerate,takes}/  # Studio section takes & regeneration (flag-gated)
      jobs/[id]/sections/[index]/takes/[takeId]/      # Select a take; `/audio` streams it (flag-gated)
      jobs/[id]/studio/{,music/,music/audio/,preview/} # Studio state, music bed & preview audition (flag-gated)
      jobs/[id]/position/      # Resume position (GET/PUT)
      jobs/[id]/bookmarks/     # List & create bookmarks
      jobs/[id]/bookmarks/[bookmarkId]/
      library/folders/         # List, create, rename, remove, and move books
      pronunciation/           # User-wide pronunciation entries (flag-gated)
      billing/{checkout,portal,webhook}/  # Stripe subscriptions (Go / Premium)
      cron/process-jobs/       # Operator fallback drain (no Vercel cron configured)
      storage/[[...path]]/     # Ownership-gated file proxy
      capacity/{warm,kokoro-warm,omnivoice-warm}/  # Shared CPU / Kokoro / OmniVoice warms (cookie required)
      tts/voices/              # Slim catalog + session clones
      tts/preview/             # Committed stock preview bytes
      tts/live/                # Fish chunked live listen
      tts/clones/, tts/clones/upload/, tts/clones/[id]/, tts/clones/[id]/preview/
      tts/clone-preview/[token]/  # Signed clone preview media (owner session required)
      tts/youtube/search/      # Signed-in YouTube search for clone clips
      clips/, clips/[id]/      # Server YouTube clip queue (allowlisted email)
      auth/[...nextauth]/, auth/email/, auth/email/verify/, auth/logout/, auth/app/exchange/
      viewer/                  # Header identity payload
      log/                     # Client failure reports
      health/
  lib/
    auth/                      # session, guard, google, authjs, email-login, playback-grant, app-handoff, …
    billing/                   # plans, guard, store, stripe, stripe-events
    features/                  # studio.ts, studio-gate.ts (NEXT_PUBLIC_STUDIO_ENABLED)
    studio/                    # audition, prefetch
    rate-limit.ts
    jobs/                      # serialize, worker-auth, takehome-dispatch, takehome-identity, takehome-fairness, direct-download, …
    turso.ts + turso/          # jobs, uploads, cloned-voices, clone-uploads
    storage/ + r2-storage.ts
    uploads/, text-extraction.ts, document-formats.ts, source-text.ts, blocks.ts, …
    remote/                    # layer (flights, rejoin, Stop), store, reconcile, drain-book, stop, prewarm
    cpu/                       # cpu_tasks queue, runner (local | modal), task-slot
    capacity/                  # shared warm holds (warm.ts, client.ts)
    player/                    # playback-speed, player-prefs, media-session, native-media-session, shell-resume, audio-start, …
    nav/, library/, operator/, youtube/, modal/
    tts/                       # whole synthesis stack (catalog, providers, process-job, mastering, master-chain, chapter-overlay, chapter-anchors, kokoro-pool, kokoro-inflight, kokoro-prewarm, section-concurrency, slot-fairness, voice-eq, delivery-settings, narration-pace, …)
    tts/stt/                   # local-whisper, transcript-timing (word-timestamp alignment)
  components/                  # playback-provider (shell + MiniPlayer), player-*, read-along-*, auth-controls, …
  hooks/                       # use-audio-start, use-playback-speed, use-playback-resume, use-transcript-timing, useAudioProcessor
  worker/                      # takehome-server, takehome-loop, takehome-http, extract-child, transcript-timing, auth
  test/                        # harness, setup-env, acceptance/
mobile/
  capacitor-android/           # Capacitor Android app (xyz.echomancer.app, v1.0.3); native media session + PKCE sign-in bridge
modal/
  omnivoice_worker.py, omnivoice_contract.py, omnivoice_delivery.py, omnivoice_kernels.py  # echomancer-omnivoice
  sowell_worker.py             # echomancer-sowell (Kokoro CPU voices)
  kokoro_gpu_worker.py         # echomancer-kokoro-gpu (Kokoro L4 GPU handoff for every section)
  cpu_worker.py                # echomancer-cpu (master / whisper / concat / extract / reference)
  test_*.py, conftest.py, no_live_modal.py
workers/
  extract/                     # Cloudflare Worker: document parse fallback
  cpu/Dockerfile               # Modal CPU image (BtbN n8.1 latest static ffmpeg)
  sowell/Dockerfile            # Kokoro image
  takehome/Dockerfile          # Optional Whole-book image
scripts/
  oracle/                      # VM bootstrap (pm2 / Caddy / smoke)
  cpu/                         # Modal CPU smoke
  kokoro/, sowell/, previews/, paradee/  # Kokoro daemon and style tools, preview recording, legacy Paradee
  cohere-nano/                 # Cohere Transcribe 2 Nano reference transcription
  rechapter-takehome.ts, refinalize-takehome.ts, repair-raw-masters.ts, whisper-qa.py
docker-compose.yml             # Optional Docker path (pm2 is primary)
migrate-turso.sql              # Additive SQL mirror of runtime migrator
vercel.json                    # dub1 only (no crons)
.github/workflows/             # ci.yml, deploy-contabo.yml, modal-tests.yml, android-apk.yml
```

---

## 3. Request lifecycle

```
Browser
  │
  ▼
src/proxy.ts
  • If SESSION_SECRET configured: read cookie / mint anon session
  • Existing user_* cookies are left alone
  • Overwrites request header x-ec-session with verified token
  • Sets ec_session cookie when newly minted
  │
  ▼
Route handler (App Router)
  • Re-verifies session via resolveSessionUserId() — never trusts header alone
  • Rate limit (Turso-backed)
  • Ownership / machine auth as needed
  │
  ├─► Turso (jobs, uploads, rate_limits, usage_logs)
  ├─► Storage (local FS or R2) via lib/storage
  ├─► Extract: Node worker `POST /extract` (Cloudflare if that POST fails, then Vercel)
  └─► TTS: Edge / Paradee / Fish on the request path for live;
        Whole book on the VPS worker; clones on Modal or direct Fish
```

**Why proxy + re-verify:** proxy issues identity early so every page gets a
cookie; handlers re-HMAC-check so a forged `x-ec-session` cannot impersonate.

---

## 4. Identity & sessions

### `src/lib/auth/session.ts`

Every visitor starts anonymous (`anon_<32 hex>`). Google sign-in upgrades the
same httpOnly `ec_session` cookie to a durable `user_*` id. Auth.js is only the
OAuth broker — it is not the source of ownership.

| Export | Role |
|--------|------|
| `SESSION_COOKIE` (`ec_session`) | httpOnly cookie name |
| `SESSION_HEADER` (`x-ec-session`) | Internal header proxy sets |
| `getSessionSecret()` | `SESSION_SECRET` → fallback `INTERNAL_JOB_SECRET` → **throws** in prod if missing; uses known dev secret locally |
| `getAuthSecret()` | `AUTH_SECRET` → `SESSION_SECRET` → `INTERNAL_JOB_SECRET` → **throws** in prod if missing |
| `isSessionConfigured()` | Boolean wrapper for proxy (must not throw) |
| `newAnonymousUserId()` | `anon_<32 hex>` |
| `newDurableUserId()` | `user_<32 hex>` — never a Google `sub` |
| `signSessionToken()` | `v1.<userId>.<issuedAt>.<hmac>` |
| `verifySessionToken()` | Timing-safe HMAC; user id must match `anon_[0-9a-f]{32}` or `user_[\w-]{1,64}` |
| `mintSession()` / `mintSessionFor()` | New anon token, or a token for a known id |
| `readSession(req)` | Header first, then cookie; always re-verifies |
| `resolveSessionUserId(req)` | **Single resolver** used by routes |
| `readOrMintSession(req)` | Upload may mint on first visit |
| `attachSessionCookie(res, session)` | Sets cookie options (httpOnly, SameSite=Lax, Secure in prod, 1y) |
| `stripAuthjsSessionCookies(res)` | Expires Auth.js session-token and callback-url cookies on logout so they cannot fight `ec_session` |
| `stripAuthjsSessionTokenCookies(res)` | Always expires `authjs.session-token` on Auth.js responses. `callback-url` stays on `/csrf` and `/signin` so Google can return to the requested path, including `/auth/app-handoff`. |

**Invariant:** production must not invent a random per-instance secret — that
would make every serverless isolate a different “you” and empty the library.

### Google sign-in (`src/lib/auth/google.ts`, `authjs.ts`)

| Piece | Role |
|-------|------|
| Auth.js v5 Google provider | CSRF + OAuth callback at `/api/auth/*` |
| `users` table | `id` (`user_*`), `google_sub` (unique), email, name, image, created_at |
| `completeGoogleSignIn()` | Upsert by `google_sub`, merge this browser's `anon_*` rows, mint `user_*` cookie |
| `mergeAnonymousOwnership()` | Only for an `anon_*` → `user_*` pair: `UPDATE` jobs, uploads, cloned_voices, clone_uploads, bookmarks; copy `playback_positions` keeping the later `updated_at` per book, then delete the anon rows |
| `POST /api/auth/logout` | Fresh `anon_*` cookie; previous library is no longer visible |
| Chrome | Header “Sign in” (no provider name). Signed-in name opens a word list (Settings / Voices / Library / Studio / Plans and billing → `/pricing` / Dark mode / Sign out) on the page background with a hairline border, so the title behind it does not show through. Sign out is not a standalone top-right control. |
| Capacitor APK | `GoogleSignInButton` keeps the server-action form for desktop, mobile web, and the TWA. When `window.EchomancerNative.openSignIn` is present, the tap stores a PKCE verifier (`ec_app_verifier`, 15-minute max) in this WebView and calls `bridge.openSignIn(<origin>/auth/app-start?challenge=…&next=…)` on the Java bridge object. Android WebView throws `TypeError` if that method is detached from its receiver. A start failure shows “Could not start sign-in. Try again.” and the button stays clickable. The Custom Tab runs the Auth.js flow: `/auth/app-start` fetches a CSRF token, posts `/api/auth/signin/google` with `callbackUrl=/auth/app-handoff`, copies only live Auth.js cookies (never a `Max-Age=0` wipe) and sets the `ec_app_challenge` cookie; `/auth/app-handoff` issues a one-time 120 s code (SHA-256 stored in `app_auth_handoffs`) and redirects to `/auth/app-return`, which opens `echomancer://auth/callback?code=…`; `/auth/app-callback` reads the verifier and submits `POST /api/auth/app/exchange` (same-origin only) to consume the code, merge the WebView's `anon_*` rows, mint `ec_session` + `ec_name`, and return the safe `next` path. `/auth/app-start` must leave a live Auth.js `callback-url` cookie pointing at `/auth/app-handoff`; expiring that cookie sends the Google callback to `/` and never issues the one-time app code. |

### Email sign-in (`src/lib/auth/email-login.ts`)

Passwordless links through Resend, next to Google. Enabled only when
`RESEND_API_KEY` and `AUTH_EMAIL_FROM` are set (`emailEnabled` on
`ViewerIdentity`); otherwise `POST /api/auth/email` is 503
`EMAIL_LOGIN_NOT_CONFIGURED` and the header keeps its Google-only behaviour.

| Piece | Role |
|-------|------|
| `POST /api/auth/email` | JSON `{ email, next? }`. Rate limited per address (3 / 10 min) and per IP (20 / h), both fail-closed. Never reveals whether an account exists. Resend failure is 502 `EMAIL_SEND_FAILED`. |
| `email_login_tokens` | `token_hash` (SHA-256 only), `email`, `expires_at` (15 min), `used_at`. Consumed by one `UPDATE … WHERE used_at IS NULL AND expires_at > now RETURNING`, so two confirms cannot both win. |
| Link origin | `AUTH_URL` / `NEXT_PUBLIC_APP_URL`, never the request `Host` in production (a spoofed host would mail the token to another site). |
| `/sign-in/confirm?token=` | Loading it consumes nothing, so mail scanners cannot burn the token. |
| `POST /api/auth/email/verify` | Same-origin form POST only (`Origin` must match; `Sec-Fetch-Site: cross-site` is refused), otherwise a foreign site could sign a visitor into the attacker's account and move their anonymous library onto it. Merges this browser's `anon_*` rows, sets the `user_*` cookie, redirects to a same-site `next`. |
| `upsertVerifiedEmailUser()` | One account per verified mailbox: reuses a `users` row whose `email_verified = 1` (Google or email). A new one stores `google_sub = 'email:<address>'` because SQLite cannot relax `NOT NULL` on the existing column. |

If the same verified address later signs in with Google, `upsertGoogleUser`
rewrites that `email:` placeholder to the real Google subject, so the account
(and its library) is not split. A Google address Google did not verify is never
linked.

Same Google account on two browsers gets the same `user_*`. Missing
`AUTH_GOOGLE_ID` / `AUTH_GOOGLE_SECRET` fails closed (503
`GOOGLE_AUTH_NOT_CONFIGURED`) when someone tries to start sign-in; anonymous
upload and Live Listen still work.

### `src/proxy.ts`

```ts
export async function proxy(request: NextRequest) {
  if (!isSessionConfigured()) return NextResponse.next();
  let session = await readSession(request);
  let minted = false;
  if (!session) { session = mintSession(); minted = true; }
  // overwrite header so clients cannot smuggle identity
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set(SESSION_HEADER, session.token);
  const res = NextResponse.next({ request: { headers: requestHeaders } });
  if (minted) attachSessionCookie(res, session);
  return res;
}
```

Matcher skips Next static assets, favicon, and `/.well-known/` so `assetlinks.json` is a static file with no session cookie.

---

### Companion connections

`/auth/companion` accepts `client_id`, `redirect_uri`, `code_challenge`,
`code_challenge_method=S256` and `state`. Extension IDs must be listed in
`COMPANION_EXTENSION_IDS` and use the exact `https://<id>.chromiumapp.org/`
callback. Android is a separate registration, enabled only by
`COMPANION_ANDROID_ENABLED=1`: public client ID `xyz.echomancer.app`, exact
verified App Link `https://sonalit.io/auth/companion/android-return`. This is
not the Capacitor WebView sign-in handoff. Approval presents a tapped return
link so Android can open the verified app even when a browser would suppress
an asynchronous redirect. Browser consent requires sign-in, a confirmed default
voice, and a same-origin POST. The extension checks the returned state.
The code uses the Android handoff lifetime (two minutes), but a separate
table and purpose. The companion tables are created on first use.

POST JSON to `/api/auth/companion/token` from the extension context with
`grantType: authorization_code`, `code`, `clientId`, `redirectUri`, `state`
and `verifier`, or `grantType: refresh_token` and `refreshToken`. The
response has `accessToken`, `refreshToken` and `expiresIn` in seconds.
Access lasts 15 minutes (email login lifetime). Rotation replaces both
tokens without extending the original 365-day session lifetime. Store only
hashes on the server. Serialize refreshes: reusing a spent refresh token
revokes that connection. GET `/api/reader/me` returns the display voice
and remaining hours only. DELETE `/api/reader/connection` disconnects
the caller; Account lists and disconnects individual client families.
The proxy never mints a web session for token or reader endpoints.

### Android reader

The native Android activity handles `ACTION_PROCESS_TEXT` and a separate
`ACTION_SEND` target. A public URL-only share goes to `POST /api/reader/article`
with companion bearer authentication, using the same DNS pinning, redirect
validation, and HTML article extractor as the upload path. It does not create
an upload, charge extraction, run book cleanup or accept shared documents.
Android slices original UTF-16 spans, negotiates prefix delivery, keeps the
acknowledged resume proof and text in process memory, and uses Media3 ExoPlayer
with a scoped foreground MediaSessionCompat. Replay audio is encrypted in the
app cache with a per-read memory-only key. Stop and replacement invalidate the
key and delete the files; a new process removes unreadable orphaned files. Native and WebView
playback hand off on explicit playback. Only rotating refresh credentials
persist, sealed by Android Keystore in no-backup storage.

Overlay permission is separate from optional accessibility access. Selected or
visible text is inspected only in the active window on an explicit tap. The
service uses window-state package IDs only to enforce the local hide list; no
app history is collected. The overlay uses `TYPE_APPLICATION_OVERLAY` from API
26, `TYPE_PHONE` on supported API 24–25 devices, and no persistent foreground
service just to hold the tab open. See the Android runbook for release checks.

### Reader sentence transport

The browser sends the opening sentence to `POST /api/reader/sessions`
with a random UUID `idempotencyKey`. Later sentences use POST to
`/api/reader/sessions/[id]/seek` with `sentenceIndex`, UTF-16 `start` and
`text`. Each request returns multipart/mixed: session metadata, audio
metadata and an MP3 for each source range, then completion or a terminal error.
Each part declares its byte length. The browser schedules lookahead and can stop posting on pause.
The worker receives the pinned catalog ID and the requested sentence at
`/reader/synthesize`. DELETE stops the session. A new session supersedes
the previous one on that connection. Admission uses the existing live TTS
start budget, not the book creation budget.

Seek also fetches each subsequent sentence. Its separate per-account, fail-closed
budget uses the clone audio fetch limit (120/minute, two sentences per second)
so continuous reads do not spend the 20/minute new-read budget. If a sentence
exceeds the remaining allowance, reserve its fitting original UTF-16 prefix
without splitting a surrogate pair. Send that audio with its shorter end offset
and terminate with `quota_reached`, including on retry.

Session rows contain identifiers and stop state, never text. The charge and
private `reader_retries` MP3 commit in one Turso transaction, conditional on
the same unexpired reservation, live session, family and account. Any instance
can recover the response for the playback grant lifetime (2 minutes) with the
same family, session, sentence index and keyed fingerprint of start and text.
Expiration is enforced on read. The VM drain sweeps expired copies (normally
every 15 seconds), stop and replacement delete them, and family deletion
cascades. The browser buffers longer replays. An expired copy never causes a
second charge. Only a verified missing range can be regenerated. No R2 write is involved.

Local stop, replacement and disconnect abort active calls. Recheck after
reservation and poll while rendering at the player's first-audio cadence
(350 ms), separately from lease renewal. The transactional check still applies
if the worker finishes before the next poll.

### Internal reader synthesis

The web tier authenticates the companion and meters reads. It sends one sentence
as JSON `{ userId, catalogVoiceId, text }` to `POST $WORKER_URL/reader/synthesize`
with `Authorization: Bearer $WORKER_SECRET` and `Content-Type: application/json`.
The VM uses the existing worker secret check before consuming the body. This
route uses the Vercel body limit, not the smaller job notification envelope.
Success is `audio/mpeg` with `x-audio-duration-seconds` measured from MP3 frames.
Responses are `private, no-store`. Error JSON has only `code`: `VOICE_NOT_FOUND`
(404), `VOICE_UNAVAILABLE` (503), `SYNTHESIS_FAILED` (502), or request errors
(400, 401, 413). Never forward a companion credential or web cookie here.

For shared seek, highlight, and billing boundaries, both the browser and web
API import `readerPieceSpans(text)` from `src/lib/reader/pieces.ts`. Its array
index is the piece index; each `{ start, end }` is a half-open UTF-16 range
in the original text. Dispatch `text.slice(start, end)` independently so an
oversized sentence does not delay its first playable piece. This uses the
player sentence rules and the smaller of the Kokoro request ceiling and the
minimum configured OmniVoice section size. Cut at whitespace if possible,
never between UTF-16 surrogates. The worker checks the expanded pronunciation
script again against the actual voice limit. An ordinary request still returns
one MP3. A caller passing a longer sentence directly gets a single joined MP3.

Worker health counts both whole-book jobs and authenticated reader requests
in `inflight`; extraction remains separate. Reader requests never occupy book
slots. On SIGINT/SIGTERM the worker stops admitting reads, waits for response
flush or cancelled provider cleanup, then aborts shared database retries.

**Opt-in prefix delivery.** A saved pronunciation can expand one browser piece
into several provider requests. `X-Reader-Delivery: prefix` on the same internal
POST asks for just one playable source prefix. The response is the same MP3
and duration, plus `X-Reader-Source-End: N`, an exclusive UTF-16 offset relative
to the submitted text, including consumed whitespace. Only cut where separately
preparing the two sides preserves the full spoken script. If there is no safe
cut, render the full input using normal provider splitting. No text is dropped.
Without the request header, existing whole-sentence delivery is unchanged.

Clients opt in with `X-Reader-Delivery: prefix` on both session creation and
seek. Only then does the web tier forward that header on each worker pull.
Legacy calls receive one MP3 and never receive a partial multipart replay.
For opted-in calls:

- Reserve the quota-fitting original text as before. Validate `N` as a positive
  integer no larger than the submitted length, not inside a surrogate pair.
  A legacy worker without this header returns the whole submitted text.
- In one transaction verify the active session and lease, debit **N original
  units** and measured seconds, persist the private retry bytes keyed by session,
  sentence and source offset, and keep only the remaining original units held.
  Keep the original request fingerprint and admission month. Never charge the
  expanded string or commit the whole reservation for a partial response.
- Emit only after commit, using the same sentence index, a distinct ordered part
  sequence, and absolute range `[start + offset, start + offset + N)`. Advance by
  N and POST the untouched suffix with the same voice and header. Retry committed
  ranges from their stored bytes. On stop/failure release only the unused hold.
  Complete or report a quota boundary only after all admitted units are sent.
  Each audio event has `more: true` until the last admitted range for its
  sentence, then `more: false`. Only a final short range implies a quota cut.

Single-part audio keeps the existing `reader_retries` table and sentence key.
For multipart audio `reader_prefix_retries` adds the relative source offset
and admitted end. Move the existing reservation key to the next offset and
insert a generated row for the old offset in the same transaction as its MP3.
The token and heartbeat stay with the suffix. On reconnect, walk the same
keys from offset zero. Replay committed ranges, never dispatch a held range
again, and reserve only the missing suffix if its hold has been released.
The sweep protects the whole chain during an active suffix lease. Renewals,
completion and interruption refresh the chain's two-minute reconnect window.
`sequence` orders parts within one response only. Identify each range across
responses by session, sentence index and its absolute source offset.
The same expiry sweep and session/family deletion cover both retry tables.

A client that buffered a `more: true` part can seek after the retry bytes
expire. Keep its opaque `resumeToken` with the audio. POST the full original
`text`, `start`, `sentenceIndex`, plus `resumeOffset` (part end minus the
original start, in UTF-16 units) and `resumeToken` together. The token signs
the authenticated family, account, session, index, original fingerprint,
committed boundary and admitted length. The server verifies continuous
`reader_generated` rows from zero through that exact boundary before skipping
any audio. Invalid proofs return 400. This does not extend audio retention.
The suffix still needs admission; zero remaining capacity sends `quota_reached`
without another audio part or worker call.

If delivery failed after charging and the retry MP3 expired, a live session
can recover the exact paid range using `reader_range_receipts`. The receipt
is committed with the charge and binds the account, session, original text
fingerprint and range without storing text. A repair lease serializes retries.
Replacement audio can differ slightly; it is neither stored nor charged again.
Without a continuation proof, the server cannot tell discarded audio from a
lost opening. Historical charges without a receipt cannot be repaired.

Treat the input as deliberate selection text: do not apply book furniture,
link or affiliation removal. Validate each final MP3 by decoding mono PCM with
ffmpeg. Reject silent or undecodable bytes before responding; the validation
pass does not re-encode the audio or change the duration used for metering.

The worker validates the exact listed voice or owned clone on every call. It
applies account pronunciations after speech normalization and splits long
sentences at provider limits. Kokoro uses the existing GPU hedge and only
falls back to compatible same-voice CPU paths. OmniVoice consumes the owner's
prepared reference and pace; missing cuts are prepared transiently. A closed
response cancels provider fetches and prevents subsequent pieces. No reader
job, upload, section cache, or usage row is written by this endpoint.

## 5. Ownership guards

### `src/lib/auth/guard.ts`

| Export | Behavior |
|--------|----------|
| `requireSession(req)` | No valid session → **401** `SESSION_REQUIRED` |
| `requireOwnedJob(req, id, columns?)` | Load non-deleted job; wrong `user_id` → **404** (not 403); missing → 404 |
| `ownsStoragePath(userId, path)` | `audiobooks/<jobId>/…` → `jobs.user_id`; `pdfs/<uploadId>/…` → `uploads.user_id`, with legacy fallback to jobs by `pdf_storage_path LIKE` |

**404 vs 401 vs empty list:**

| Situation | Response |
|-----------|----------|
| No session on owned job detail | 401 |
| Session but wrong/missing job | 404 |
| No session on `GET /api/jobs` | `[]` (empty library) |
| No session / wrong owner on `/api/storage` | 404 (avoid key probing) |

Projection rule for `requireOwnedJob`: callers may request columns, but must
always include fields they later read (`id`, `user_id`, …).

---

## 6. Rate limiting

### `src/lib/rate-limit.ts`

Counters live in Turso table `rate_limits` (not memory) because Vercel isolates
do not share RAM.

| Export | Role |
|--------|------|
| `createRateLimiter(name, max, windowMs, { onError })` | Fixed window; atomic `INSERT … ON CONFLICT DO UPDATE … RETURNING count`. Row key `name:max:windowMs:windowStart`, so two routes with the same budget keep separate counters (`jobs-create`, `jobs-takehome`, `tts-live`, …) |
| `rateLimitIdentity({ userId, ip })` | `u:<id>` or `ip:<sha256 truncated>` |
| `clientIp(req)` | `x-forwarded-for` first hop, else `x-real-ip` |

**Fail policy:**

- Costly routes (create, upload, stream, preview, catalog): `onError: "closed"` → deny if DB fails.
- Storage proxy: fail **open** so a Turso blip does not brick playback.

Limiters in source (Implemented; name, cap, window, fail mode):

| Name | Cap | Fail | Name | Cap | Fail |
|------|-----|------|------|-----|------|
| `uploads` | 10/1m | closed | `text-upload` | 15/1m | closed |
| `jobs-create` | 5/1m | closed | `jobs-takehome` | 5/1m | closed |
| `jobs-stream` | 20/1m | closed | `tts-live` | 20/1m | closed |
| `tts-preview` | 15/1m | closed | `tts-voices` | 60/1m | closed |
| `tts-clones` | 5/1h | closed | `clone-preview-cache` | 120/1m | **open** |
| `clone-preview-render` | 6/1m | closed | `youtube-search` | 8/10m | closed |
| `auth-email-address` | 3/10m | closed | `auth-email-ip` | 20/1h | closed |
| `storage-read` | 600/1m | **open** | `client-log` (`/api/log`) | 20/10m | **open** |

`clone-preview-cache` guards reads of an already-baked preview; `clone-preview-render`
guards a new Fish bake (`src/app/api/tts/clones/[id]/preview/route.ts`).

---

## 7. Database (Turso)

### `src/lib/turso.ts`

| Export | Role |
|--------|------|
| `getTursoClient()` | Singleton libSQL; needs `TURSO_DATABASE_URL` (+ optional `TURSO_AUTH_TOKEN`); installs `createTursoTimeoutFetch(tursoRequestTimeoutMs())` |
| `createTursoTimeoutFetch` / `describeTursoError` | Per-request abort timeout (default `TURSO_REQUEST_TIMEOUT_MS=30000`, Node/Vercel/VM client only) with caller signal; error context op / SQL (200 chars) / host / cause without bound params |
| `query` / `queryOne` / `execute` | Thin wrappers |
| `transaction(fn)` | Write transaction with commit/rollback |
| `closeTursoClient()` | Test seam |

### `src/lib/turso/jobs.ts`

| Export | Role |
|--------|------|
| `updateJob(id, patch)` | Dynamic SET for status/progress/audio/error/… |
| `deleteJob(id)` | Soft delete: `deleted_at = unixepoch()` |
| `logUsage(…)` | Best-effort telemetry insert into `usage_logs`; always writes `month_key`; **never throws** |
| `recordTakehomeUsage(…)` | One `takehome_complete` row per finished book (`job_id` unique). Retries are no-ops. |

### `src/lib/turso/uploads.ts`

| Export | Role |
|--------|------|
| `recordUpload({ id, userId, storagePath, sourcePath, … })` | Ownership proof (paste + ready extracts) |
| `insertPendingUpload(…)` | Row created at presign (`status: pending`) |
| `getOwnedUploadByPath(storagePath, userId)` | Exact match on extracted `content.txt` path for this owner — used by job create |
| `getUploadById` / `getUploadByIdForUser` | Worker and poll/complete |

---

## 8. Schema & runtime migrations

### `migrate-turso.sql`

Additive SQL for humans / ops. **Must not** `DROP TABLE jobs`. Mirrors what the
runtime migrator creates.

### `src/lib/tts/schema-migrate.ts`

| Export | Role |
|--------|------|
| `ensureTtsJobColumns()` | Idempotent, once per process. The first call checks whether the live schema is already current (one round-trip, including `cloned_voices.accent`, `bookmarks`, and `playback_positions`) and creates any missing index. Later calls in that process do not repeat `CREATE TABLE IF NOT EXISTS`. A Turso `BLOCKED` error waits 5 minutes before another attempt. Otherwise `CREATE TABLE IF NOT EXISTS` for `jobs`, `uploads`, `usage_logs`, `cloned_voices`, `clone_uploads`, `fish_inflight`, `users`, `email_login_tokens`, `youtube_search_cache`, `bookmarks`, `playback_positions` (batched); `ALTER TABLE … ADD COLUMN` for `JOB_COLUMNS`, `UPLOAD_COLUMNS`, `USER_COLUMNS` (`google_sub`, `email`, `name`, `image`, `created_at`), and `CLONED_VOICE_COLUMNS` (`accent`, plus nullable `source_kind`, `source_url`, `source_start_sec`, `source_end_sec`, `source_consented_at`, `preview_storage_path`, `preview_probed_at`); then indexes (`idx_users_google_sub` unique, `idx_bookmarks_user_job`) |
| `resetSchemaMigrationCache()` | Tests |

Important columns on `jobs` (non-exhaustive):

- Identity: `id`, `user_id`, `deleted_at`
- Source: `book_title`, `pdf_storage_path`, `char_count`
- Voice: `tts_provider`, `provider_voice_id`, `catalog_voice_id`, `tts_options`, `voice_name`
- Kind: `generation_mode`, `job_kind` (`stream` \| `takehome`)
- Progress: `status`, `progress`, `current_section`, `total_sections`, `next_section_index`, `segments_json`
- Stream: `stream_cursor`, `stream_chars_used`, `stream_max_chars`
- Lease: `processing_lease_token`, `lease_expires_at`, `processing_started_at`, `generation_started_at`
- Timing/TTFA: `first_section_at`, `last_section_at`, `generation_started_at`, `generation_baseline_sections`, `upload_ready_at`, `first_claim_at`, `first_synth_done_at`, `first_section_published_at`, `download_ready_at` (all additive `INTEGER` unix seconds; older rows are NULL). `claimTakehomeLease` stamps `first_claim_at` with `COALESCE`, and `upload_ready_at` when the upload is already `ready`. The first published section stamps `first_section_published_at` / `first_synth_done_at` with `COALESCE` and logs one `[ttfa]` line per job (upload ready, first claim, first synth done, first section). Retry clears all four markers and `download_ready_at`.
- Output: `audio_storage_path`, `duration_seconds`, `price_estimate_eur`, `parent_job_id`, `error_message`, `warning`
- Clone engine: `provider_pin` (`omnivoice` / `fish`; a stored `modal` pin is still readable, a retry or failed section that still has its stored take is remastered, and an unfinished book on that pin fails only when a section has no stored audio left; a legacy `drama3` value is read and re-pinned to Fish, never synthesized), `clone_wait_started_at`

Statuses used in practice: `queued`, `waiting`, `processing`, `ready`, `failed`, `cancelled`. `waiting` is a take-home whose file is still being read. A claim that only matches `queued` and `processing` does not pick up a parked book. SQLite cannot alter a CHECK: when a live `jobs` table rejects `waiting` or `cancelled`, `ensureTtsJobColumns` copies the rows into a new table and renames it.

`users` (`id` = `user_*`, unique `google_sub`) is additive. A pre-existing
`users` table without `google_sub` is healed with `ALTER TABLE ADD COLUMN`
(CREATE TABLE IF NOT EXISTS is a no-op on that leftover). Uniqueness is the
`idx_users_google_sub` index — SQLite cannot ADD a UNIQUE / NOT NULL column.

The migrator also creates `library_folders` (with `jobs.library_folder_id`),
`youtube_clips`, `takehome_create_keys`, `provider_slots`,
`takehome_fairness`, `provider_throttle`, `capacity_warms`, `remote_calls`,
`remote_brake`, and `cpu_tasks`.

The Capacitor sign-in handoff creates its own table lazily
(`ensureAppAuthHandoffsTable` in `src/lib/auth/app-handoff.ts`):
`app_auth_handoffs` (`code_hash` PK, `user_id`, `challenge`, `next_path`,
`expires_at`). Expired rows are deleted before each insert; the code is removed
on consume (`DELETE … RETURNING`). It is not created by `ensureTtsJobColumns`.

Studio keeps per-section overrides out of `jobs.segments_json` (and stores
chapter/speaker assignment metadata in `jobs.studio_json`). The migrator
creates `job_sections` (voice, speaker, `pre_delay_ms`, speed, volume, text
override, selected take), `job_section_takes` (timestamped R2 keys),
`pronunciation_entries` (user-wide `job_id = ''` or one book), and
`job_studio_state` (detected speakers and the optional music bed). Reads are
keyed by `job_id` / `(job_id, section_index)` / `(user_id, job_id)` so they
use those indexes.

Billing schema is managed separately by `ensureBillingSchema()`
(`src/lib/billing/store.ts`), which adds `plan_id`, `plan_renews_at`,
`billing_customer_id`, and `billing_event_at` to `users`, plus `month_key`
and `idx_usage_logs_month` on `usage_logs`. `/api/viewer` uses
`getPlanIdNoMigrate()` so header identity reads never trigger migrations.

Called at the top of upload/job/worker/auth routes so cold DBs self-heal.

---

## 9. Uploads & text extraction

### `src/lib/document-formats.ts` (browser-safe)

Shared by landing page and upload route:

- `SUPPORTED_DOCUMENT_*`, `detectFormat(name, mime)`
- `maxUploadMb()` / `maxUploadBytes()` from `MAX_UPLOAD_MB` **and**
  `NEXT_PUBLIC_MAX_UPLOAD_MB` (keep both in sync — browser only sees the public one)
- Default cap **512 MB** (`DEFAULT_MAX_UPLOAD_MB`). This is a product ceiling for
  whole books and phone scans, **not** Vercel’s ~4.5MB function body limit.
  Keep `MAX_UPLOAD_MB` and `NEXT_PUBLIC_MAX_UPLOAD_MB` in sync. If either is
  still set to `25` in Vercel env, update both to `512`.

### `src/lib/text-extraction.ts` (server-only)

| Path | Library / tool |
|------|----------------|
| PDF | `unpdf` ≥ 1.8.1, per-page lines (`mergePages: false`) then line unwrap. pdf.js ignores `/ActualText` and emits U+0000 for a ligature glyph whose ToUnicode map is empty; extract reads each page’s marked-content `ActualText` before pdf.js takes the buffer, and replaces that span (keeping spaces and `hasEOL` line breaks that sat on empty or whitespace-only items inside it). Image XObjects are skipped without decoding, so a JPEG does not abort that read. Unicode ligatures U+FB00–U+FB06 are expanded to letters in `normalizeSourceText`, `normalizePageText`, and `toSpeakableText`. |
| EPUB | JSZip spine (`h1`–`h3` kept as chapter titles) |
| DOCX | `mammoth` HTML (heading styles); raw text if HTML fails. Input is always `{ arrayBuffer }`; `{ buffer }` only when `Buffer.isBuffer` accepts it |
| TXT | UTF-8 |
| RTF | control-word strip |
| MOBI/AZW/AZW3/KF8 | Vendored foliate-js `mobi.js` (MIT) in Node and the extract Worker. MOBI6 `filepos` TOC and KF8 NCX become block markers (`mobi-toc`). HTML fragments from MOBI6 page breaks are wrapped before parse. KF8 `kindle:pos` offsets resolve to the fragment inside that spine, and MOBI6 `filepos` / `name` anchors stay on the target block. The linkedom shim supplies `document.implementation.createDocument` and XML MIME types. A TOC that did not resolve is labelled `heading-lines`, not `mobi-toc`. DRM files fail with a clear error. Each section HTML also goes through the same `stripEpubFurniture` printed-contents pass as an EPUB spine document (`src/lib/epub-html.ts` treats MOBI6 `filepos` attributes and `filepos:`/`kindle:` hrefs as internal, and the book's own TOC labels confirm bare linked runs), so a printed contents list is not narrated. |

DOCX always passes mammoth a copied `{ arrayBuffer }`
(`bytes.buffer.slice(byteOffset, byteOffset + byteLength)`). `{ buffer }` is
added only when `Buffer.isBuffer(Buffer.from(bytes))` is true. The extract
Worker bundles mammoth's browser unzip, which opens `arrayBuffer`. A Worker
Buffer polyfill can exist while `isBuffer` is false; sending that object as
the only file option throws "Could not find file in options". Node (Vercel
`after()` and tests) still receives `buffer` when `isBuffer` accepts it. The
voice page maps that string through `userFriendlyError`.

Then normalizes through the shared `normalizeSourceText`
(`src/lib/source-text.ts`): conservative end-of-line dehyphenation (keep the
hyphen when the next line is capitalized), page markers, list flattening, and a
line unwrap that keeps headings and paragraph breaks instead of space-joining
every single newline. Blank-line paragraphs (TXT, EPUB, DOCX) stay intact.
Rejects under `MIN_EXTRACTED_CHARS` (50).

A valid EPUB navigation/spine, PDF outline, HTML heading list, DOCX heading style,
or printed contents tree is used first during extraction and take-home freezing.
There is **no model in this path**: the detector, the embedding topic placer, and
the candidate chooser that used to sit here all guessed structure the source
already had, and the corpus showed them replacing a correct 65-chapter outline
with a 1-chapter one. A book with no markers gets labelled length parts
(`src/lib/length-parts.ts`, `source: "sections"`) rather than invented titles.
Timing reuses the MP3-frame / speakable-text path, so tapping a chapter seeks to
its measured `startSeconds`.

### The canonical block model — `src/lib/blocks.ts`

Structured sources already know where their headings are. Reducing them to one
flat string and then re-finding those headings with regexes is what produced
every detection failure in the corpus, so a structured extractor now returns an
**ordered block list** plus chapter markers that point at **block indexes**:

```ts
type BookBlock = {
  kind: "heading" | "para" | "list-item" | "quote" | "verse"
      | "table" | "caption" | "footnote" | "scene-break";
  level?: number;          // 1-6, headings only
  text: string;
  source?: { page?: number; spine?: number; id?: string };
};
```

`ExtractedDocument` carries that list in `blocks`, the markers in `outline`, and
each block's offset in the narration in `blockStart`. A PDF block is located on
its own page, because column splitting changes block order. The outline marker
is then placed on the printed heading, including a section number, a wrapped
title, or an appendix label. A heading that shares a line with later citations
stays the heading. When the page search misses the printed title, the marker
is placed on the heading after the same narration rewrite. `resolveChapters` uses that offset
(`src/lib/block-chapters.ts`).

| File | Role |
|---|---|
| `blocks.ts` | the block shape, the furniture labels (cover, title page, contents, copyright, licence, colophon, Gutenberg), Gutenberg header/footer removal |
| `html-blocks.ts` | HTML into blocks: `h1`–`h6` become headings with their level; lists, quotes, captions, and real table rows get their own kinds; the existing chrome rules (link-only rows, trending rails, language menus) still drop page furniture |
| `block-projection.ts` | **the one place a block's char offset is decided.** The narration string stays the shared `normalizeSourceText` + `toSpeakableText` pass, so `content.txt` is byte-identical to before. A PDF block is located on its page; an outline marker is placed on the printed heading |
| `block-chapters.ts` | block indexes to `chapters.json`: furniture filtering, source-level nesting, a distinct-position gate for a per-paragraph NCX, a contents-table drop, and `chooseOutline` |
| `epub-blocks.ts` | spine into blocks, and each TOC href resolved to the block carrying its `#fragment` id (else a heading whose text is the label, else the file's first block once) |
| `pdf-blocks.ts` | laid-out PDF lines into heading/paragraph blocks tagged with their page, and an outline destination resolved to the block on its page whose heading matches |
| `length-parts.ts` | labelled length-based parts for a book with no chapter markers, and `outlineLooksUnmarked` |
| `chapter-classifier.ts` | the optional local zero-shot model (see `docs/chapter-corpus-results.md`) |

`compactPage` in `pdf-furniture.ts` now keeps the visual line records (minus
their per-glyph items), so the block pass reads the same lines the furniture
pass used instead of parsing every page a second time. A PDF page is read in
column order only when left and right line starts share baselines. A
full-width line stays at its vertical position. The pdf.js item width decides
whether a line crosses the gutter, so a long left-column sentence is not
moved to the end of the page. A running footer or header and a page number
on the same baseline stay one line, including a `2 / 13` or `PAGE 14` label
on the right, so the furniture pass still drops that pair. The furniture
pass reads the visually highest and lowest lines, so a page number that
column order moves off the end of the page is still dropped.

The same extract writes `pdfs/<uploadId>/chapters.json` (`version`, `source`,
`chapters[]` with `title`, `level`, `charStart`, `charEnd` into `content.txt`,
optional `subtitle` and `children`, and `match`, the source line generation
should break on when it differs from the display title). `source` may be
`printed-toc`. A contents page is parsed in order; body headings after that
page confirm each part. Topic children are kept only for a mapped page number
or one verbatim title match inside that part.
A printed contents page may only **confirm** the headings found in the body: it
is used when it names at least as many distinct chapters as the body does, so
Moby-Dick's 71-row contents page no longer replaces its 135 real chapters. A
`heading-lines` book with no chapter labels at all *and* only shouted headings
(Ulysses) gets labelled length-based parts instead (`source: "sections"`).

The **top level is the chapter list**. `src/lib/chapter-levels.ts` re-levels and
re-nests the finished tree for every detection path: the source's own nesting
first, then sub-section numbering (`2.1` under `2`, `A.2` under `A`), then
heading depth (`h1`/`h2` chapters, `h3`+ children), then Book/Part/Article
container lines in a flat list. When both Volume/Book and Part appear, Parts
nest under the open Volume. A title that satisfies none of those stays a
top-level chapter. A titled chapter heading keeps the chapter list: bare
numerals under that title (`I.`, `II.`, `III.` inside a Sherlock story) nest
as children and do not replace the titled stories. A book whose only markers
are those bare ordinals, such as The Monkey's Paw, still lists `I.`, `II.`,
`III.`. Production extract attaches the structured block outline
(`src/lib/extract-hint.ts`) so a valid `pdf-outline` / `epub-spine` /
`mobi-toc` result is not re-found in the prose and replaced by heading lines.
A nested outline with one book-title root keeps its children: the root is
unwrapped so the player lists those letters or chapters. Cataloging detection
matches CIP, ISBN, and copyright metadata lines, not ordinary titles that
mention those words.

PDF outline destinations resolve to a page index and then a char offset.
The offset is kept when the title is a heading on that page, or the same
words occur anywhere on the page once whitespace is folded (a citation may
precede them). A contents-page hit is rejected. A short all-caps numbered
line (`3 BERT`) and a decimal heading with a comma or a version token
(`4.2 SQuAD v1.1`) stay. `5 White` does not. Appendix lines (`A.2`, `B`,
`B.1`) stay their own paragraphs. Subsections printed in the body and
missing from the outline are added and nested under the entry they extend.
`scripts/rechapter-takehome.ts` re-runs detection and rewrites the chapter
files for a finished job. Section durations are MP3 frame counts (Xing/LAME
or a frame walk; ffprobe on a local file), scaled so they end on the
measured `full.mp3`. A stored `section-starts.json` is reused when its total
is already within 3 seconds of that file. A heading inside a section is
timed from the speakable text up to that heading (or its paragraph start,
see below), with section offsets relocated into the speakable text. `--dry-run` with a job
id prints that list and writes nothing. A write copies the existing chapter
files to a timestamped sibling first. `--asr-snap` is off unless passed, and
only runs when `faster-whisper` or `whisper` is on PATH. It asks for word
timestamps, matches a number word to its digits, and leads the spoken word
by 0.5 s. A local `full.mp3`
gets an in-place ID3 chapter rewrite when the new tag fits the existing
padding; object storage is left unchanged, because patching the header would
re-upload the book. EPUB reads the NCX (`application/x-dtbncx+xml`) or the
EPUB 3 `nav` document first and maps each entry to the **block** its
`href#fragment` id names (see the block model above), so twelve chapters that
share one spine file no longer all land on the same place; spine headings are
the fallback when the TOC resolves to fewer markers than the book prints. PDF
reads the outline (`getOutline`, nesting kept as `level`) when it has at least
two entries and resolves each destination to the block on its page whose
heading text matches. DOCX uses mammoth
HTML heading styles, `Title`/`Subtitle` through the style map, and — when no
styled headings exist — short fully-bold paragraphs (three or more). PDF and
TXT without an outline use heading lines after unwrap, including Foreword /
Coda / Notes. Paste-text and link uploads write the same file from heading
lines. Detection runs before title-casing; display titles are Title Case for
ALL-CAPS lines with Roman numerals kept (`CHAPTER IV` → `Chapter IV`), capped
at 120 chars, and a label repeated under different Books or Parts is prefixed
(`Book One · Chapter I`). A dense run of five or more bare `Chapter N` labels
with no text between them (a Contents table) is dropped whole, including its
book lines; an outline that matches under half its entries yields to the
body's own heading lines, and a single title covering the book is ignored.
Abstract, Acknowledgements, and References stay when the outline omits them
and the body has that heading.
Title-page scraps before the first real body heading (Preface, Introduction,
Chapter, Part), plus ISBN, edition, copyright, Library of Congress, and
publisher lines, and one- or two-word or mid-phrase fragments, are dropped
from that list. A one-word heading with a real body (Notes, a short chapter)
stays. `Preface.` is that heading with a period. A line of only Roman
numerals (`II., III., IV., V.,`) is a contents row and is not a title.
If the printed-toc or destination step throws, resolution falls back to
exact-key alignment. `content.txt` still becomes `ready`. An empty outline
(`source: "none"`) is only what remains when that fallback also throws. `GET /api/pdf/upload/[id]` attaches `chapters`
once the row is ready. The voice page lists them and does not block narrator
choice.

### Speakable text — `src/lib/tts/speakable-text.ts`

`toSpeakableText` runs **after extract / paste, before `content.txt` is stored**
(and again when Whole book / Live Stream load the book, so older extracts stay
safe). Char counts and Fish spend then match what is spoken.

It strips emails (including spaced `name @ google . com` so Fish cannot spell
the domain or say “punct” for “.”), URLs, arXiv / DOI / ISSN / copyright lines,
and obvious academic cover metadata (author lists with footnote marks,
affiliations like “Google Brain”, venue lines like “31st Conference…” /
“Proceedings of”, Google figure-reproduction grants, “Equal contribution…”
credit blocks, and “Work performed while at …”) when the rest of the document
has body prose. Venue matching is **local** (not `[\\s\\S]*$` through EOF) so a
glued PDF paragraph cannot delete Abstract / Introduction. Glued academic
extracts are split at headings (Abstract, Introduction, Background, numbered
sections, Chapter/Part) **on the same line** so headings are never fused into
the next sentence. Long high-chars/sentence blocks get paragraph breaks back;
short “A sentence.” loops and already-broken novels are left alone. Title,
Abstract, Introduction, and real sentences stay. Novel bylines are not eaten.
Idempotent. Does **not** rewrite product copy. Does **not** insert Fish pause
tags — those are applied at synthesis time.

**Links and web leftovers.** Before the bare-URL rules run,
`stripLinkAndSymbolNoise` turns `[label](https://…)` into its label, so a
markdown link is never left as `[label](`. A URL or email behind a preposition
takes the preposition with it (“Read it at https://…” → “Read it”), because
deleting only the address leaves a dangling clause. Emoji and pictographs are
removed, `[sic]` / `[emphasis]` are deleted rather than spoken, and one pass of
entity decoding means a page copied as HTML cannot be read as “amp”.
`@handle` mentions are dropped after the address rules, so an email never
loses its local part.

**Browser HTML extraction (Phase 1 library).**

`extension/src/extract-html.ts` exports `extractHtml(document): Passage | null`.
No listeners or page reads at import. Invoke before the trigger takes focus.
A null result means ask for a selection. `mode` is `selection`, `article` or
`fallback`. Native selection text preserves Chromium paragraph breaks, including
in the visible, focused same-origin frame chain. Inactive frames may retain stale
selections and are ignored. Closed details expose only their first direct summary.
A focused password input blocks extraction. Selected
plain input text has no DOM ranges. Whole-page extraction uses the top document
only, filtering the clone against live computed styles and shared `html-rules`
before Readability. Only the detached clone gets source markers. A short or
unscorable page uses visible main/article/body content. No URL fetch or storage.

Keep `Passage` in the content script. Send only `text` to the reader; leave
normalization to the server. `ranges(start, end)` and `highlight(start, end)`
use half-open original UTF-16 offsets. Unmapped text (e.g. a document title)
returns no ranges; `highlight` returns false when unavailable. CSS highlights
use a constructed stylesheet, never wrapping live text. URL changes, pagehide
or removal of the highlighted text retire the mapping without affecting audio.
Call `dispose()` on stop/replacement and release the passage. Browser tests
bundle the library locally and intercept fixture requests in Playwright.

**Browser PDF extraction (Phase 1 library).**

Bundle `extension/src/pdf-worker.ts` separately to the extension root as
`pdf-worker.js` (esbuild `bundle: true, platform: "browser", format: "esm"`,
root tsconfig aliases). This dedicated module worker contains `unpdf/pdfjs`
including its inline worker and the shared layout and PDF block cleanup.
No external scripts or viewer DOM are needed.

After an explicit action call `extractPdf(url, { currentPage, hasFileAccess,
signal })` from `extension/src/pdf.ts` in a trusted extension document,
not a service worker or content script. Use the active tab URL. Supply
`hasFileAccess: () => chrome.extension.isAllowedFileSchemeAccess()` and
request file host access for local files. A one-based `currentPage` wins
over `#page=N`, otherwise start at 1. The first `next()` fetches the file
with browser credentials and transfers the full buffer to the local worker.
Each yield is `{ page, totalPages, text }`, skipping empty pages. Start
playing the first text before requesting another page. Abort pending work
with the signal and close the iterator on stop (`break` or `return()`).

Show `PdfError.message` locally. For `file`, `fetch` or `parse` offer the
existing Sonalit upload UI (`/api/pdf/upload`), never automatically upload.
`unreadable` means no readable text from the starting page through EOF.
Only send text for speech; never pass the file URL or browser credentials.

**One pass for every source.** `normalizeSourceText` (`src/lib/source-text.ts`)
is the single paragraph pass. `normalizeExtractedText` (document extract),
`POST /api/text/upload` (paste or fetched page), and `readPublicUrl` all call
it, so a paste, a web page, and an uploaded `.txt` holding the same words
produce the same speakable string. It runs on extracted text only: HTML tag
stripping and page-region choice stay in `html-article.ts`, and document
parsing stays in `text-extraction.ts`.

The pass expands typographic ligatures (`ﬀ` `ﬁ` `ﬂ` `ﬃ` `ﬄ` `ﬅ` `ﬆ`) to
letters, drops control characters and page furniture, flattens lists and
tables, then unwraps each blank-line block with the same `unwrapPdfLines` the
PDF path uses. A paste and a PDF of the same page therefore dehyphenate
identically, and a hard-wrapped paste no longer becomes one run-on paragraph.
A hyphen between number words is kept (“seventy-three”), because the hyphen
is part of the word. A blank line that falls in the middle of a sentence is
joined back: the first block does not end in `.!?:;"”’`, and the next starts
with a letter. “they ultimately create” / “wealth.” is one sentence, and so is
“the commanding” / “Heights”. A short title-case heading, a Chapter / Part
line, or a bare section numeral stays above the sentence that follows it. A
duplicated drop cap (“R Ravi avi wakes”) collapses to the word (“Ravi
wakes”). The pass is idempotent, so a second copy of the same words settles on
the same string.

`toSpeakableText` collapses a drop cap again on its own input, so callers that
skip the shared pass (live preview, frozen script) still get that repair.

**Lists and tables.** `flattenListsAndTables` gives every bullet, numbered
item and table row its own paragraph before paragraphs are formed, because a
blank-line join would otherwise fuse a list into one sentence and the narrator
would read the bullet character and the pipe columns aloud. A bullet marker is
dropped; a list numeral is kept so a numbered step is spoken as an ordinal.

**Web furniture.** Share bars, “read more” teasers, subscription prompts,
author bylines and control rows are dropped by `isWebFurnitureLine`. On the URL
path, `<figure>`/`<figcaption>` and `<sup>` are dropped at extraction: a
caption describes a picture the listener cannot see and carries the photo
credit, and a `<sup>[1]</sup>` glues a bare digit onto the preceding word.
On every ingestion path, `toSpeakableText` also drops a footnote or endnote
block (“10. Luke Emerson and David Rudman, The Plunging Price of Thought,
Epic AI, September 22, 2026.”) and a `Source:` figure caption, including one
that trails a real sentence. A numbered step (“1. Fill the bath”) stays. A
chapter title glued to its first sentence (“Chapter VIII Closing Out from
the garden”) is split back into the title and the sentence. A contents list
whose entries ran together on one line is dropped; a sentence that only
mentions two chapters stays.

After the academic peel, `normalizeSpeakableText`
(`src/lib/tts/normalize-speakable.ts`) applies **general** PDF/OCR hygiene —
not essay- or voice-specific rewrites:

| Default | What happens |
|---------|----------------|
| Footnote glyphs `* ∗ † ‡ §` | Stripped when they would be spoken |
| Editorial `[like this]` | Unwrap; keep inner text; `[sic]`/`[emphasis]` deleted |
| Numeric citations `[1]`, `[12-14]` | Dropped (do not speak the numbers) |
| ALL-CAPS lines | Title Case only for a short title with no sentence punctuation. A shouted sentence or a run of initialisms is left alone, and `NOAA`/`FEMA`/`NHS`-style acronyms are preserved inside a title. |
| Lone Roman section lines (`I`–`XX`…) | Treated as a paragraph break; not spoken |
| Whitespace | Collapse runs; keep `\n\n` paragraph structure |
| Fish `[break]` / `[long-break]` | Preserved |

`normalizeNumbersAndAbbreviations` is the English rule-based backstop after
`deterministicCleanText`. The book path uses this rule-based pass only. It
expands numbers, context-sensitive years, ordinals, currency, percentages,
numeric ranges, contextual Roman numerals, titles, and common abbreviations
after the deterministic pre-pass. A clock with an
AM/PM marker is spoken as words with the colon removed (`5:56 AM` → “five
fifty-six AM”, `7:05 a.m.` → “seven oh five AM”, `12:00 PM` → “twelve
o'clock PM”). A colon that is not a clock (`John 3:16`) stays a colon. A scaled currency amount
speaks its magnitude after the value (`$4.2 million` → “four point two million
dollars”), never as cents. Decades are spoken as decades (`1990s` → “nineteen
nineties”). A digit stuck to a letter, sign or slash (`N+1`, `v2`, `H.264`) is
left alone, because mixing a letter with a spoken number mid-token is not
English. Protected chapter lines stay verbatim
for outline alignment, and paragraph breaks remain intact.

No literary restyling. No Bloom / Caesar / title-specific word lists.

Wired from: `extractUploadedDocument`, `POST /api/text/upload`,
`src/lib/uploads/run-extract.ts` and `src/lib/tts/frozen-script.ts` (take-home), `src/lib/tts/stream-timeline.ts` (Live Stream), and
optional Live Listen sample text on `/api/tts/live`.

### Narration script — `src/lib/tts/narration-script.ts`

Audiobook pacing is **pauses and phrasing**, not slower vowels. Fish S2
honors `[break]` (short) and `[long-break]` (extended) in the `text` field
([emotion / special-effect cues](https://docs.fish.audio/developer-guide/core-features/emotions)).
S1 `(break)`, blog `[pause]`, SSML `<break>`, and ffmpeg `atempo` are not used.

`toFishPlainNarration` is what Fish receives: headings on their own paragraph
with ending punctuation, scene-break lines dropped, no square-bracket cues.
A book's own `[brackets]` become parentheses. Allowlisted S2 tags are removed.

`FISH_S2_PERFORMANCE` (default off) is the exception. While it is on, the
lexical cues in the text become a sparse tag list, and Fish
synthesis — the hosted API and the self-hosted lane — speaks
`fishPerformanceScript`: plain words, then a validated S2 tag
(`[whispering]`, `[sighing]`, and the rest of the published cue list).
Unknown tags, crowd effects, and a bracket that is cut or never closed
are deleted, including a tag split across a chunk or a section, so they
are not spoken. A `[break]` is not placed inside quotes, next to a digit,
or after an abbreviation. Lexical cues (whispered, sighed, shouted,
breathless) do not need a mark. A delivery tag continues into a following
quoted sentence, including the first sentence of the next section when
the previous section ended on that delivery. Generated audio codes are
not carried across sections. The marks file is read beside packing and
is not awaited, so a miss or a slow object does not hold first audio.
Hosted temperature stays at the API default (0.7, 0.7).
`FISH_S2_HOSTED_SAMPLING` is a separate switch that sends
0.9, 0.9 and `condition_on_previous_chunks`. 0.9 is not bundled with the
tags: it changes variance on untagged sentences too, and fish-speech
#1280 found higher temperatures add variability rather than making a tag
stronger. While the performance flag is on, the section cache hashes the
spoken script and the variant gains `-perf` / `fish-performance-v1`, so
a plain take and a tagged take do not collide. With the flag off the
key stays the frozen section text and `fish-plain-v1`. Edge, Kokoro, and
Paradee stay on their own scripts.

`toFishNarrationScript` is the Edge pause IR. It:

- puts `[long-break]` after headings and between paragraphs
- drops a scene-break line (`***` / `---`) instead of speaking it
- puts `[break]` between long academic sentences (high chars/sentence)
- may put **one** `[break]` after a mid comma on sentences longer than
  `LONG_SENTENCE_COMMA_BREAK_CHARS` (220), via `decideLongSentenceCommaBreak`
- does not treat `Mr.` / `Mrs.` / `Dr.` / `St.` and the other listed
  abbreviations as sentence ends
- never inserts a break after every `and` / `that` / comma
- leaves short dialogue untagged so it does not chop every beat
- is idempotent

Narration does not prepend `[conversational seminar tone]`.

Whole-book knobs are **not invisible constants**. `resolveDeliverySettings`
(`src/lib/tts/delivery-settings.ts`) derives adaptive defaults from the book
(sentence length, punctuation density, ALL-CAPS / Roman headings, quote
ratio, length). There is no narrator-page control for pauses, joins, or titles.
`narration-delivery-controls.tsx` still loads a leftover `localStorage` value
and the voice page forwards a non-`auto` pause style on the live request.
Choices that are present persist on `jobs.tts_options`. The Seminar / Plain
control is gone. Live Stream (`createStreamAudioIterator`) and Live
Listen (`/api/tts/live`) resolve the same knobs from the book / sample plus
`jobs.tts_options` or request `ttsOptions`. Soft crossfade stays Whole-book
concat only.

`narrationScriptForSynthesis(text, providerId, { deliveryPrefix, pauseStyle })`
sends Fish the cleaned words with no square-bracket cues. Edge still gets
`[break]` / `[long-break]`. OpenRouter / Gemini / Grok stay untagged — they
would speak the words. Edge Read Aloud rejects custom `<break>` markup
(websocket 1007 "SSML is invalid"), so `ssml-pauses.ts` maps the same IR to
punctuation breaths (`…` for `[break]`, a blank line for `[long-break]`)
inside the stock speak/voice/prosody envelope. Rate stays unchanged.

Fish whole-book, Live Listen, and Live Stream send cleaned words with no square-bracket cues. Headings are their own paragraph with ending punctuation. A book's own square brackets become parentheses before Fish synthesis. The published S2 allowlist (`fish-s2-cues.ts`) is what we drop, so a leftover tag is not spoken as a word. Edge still inserts `[break]` / `[long-break]` and strips every other square cue. Fish section MP3s use cache variant `fish-plain-v1`. An OmniVoice clone uses `omnivoiceCacheVariant`. A Fish clone uses `fish-plain-v1`, or `fish-performance-v1` while `FISH_S2_PERFORMANCE` is on. There is no `drama-3` variant. Edge pause scripts stay `fish-cues-oneshot-v1`. Paradee uses `paradee-paragraph-v1`. An older cued take is not replayed. Picker previews speak `PREVIEW_TEXT`.

The operator page at `/dashboard/player/[id]/markup` shows that Fish text for an allowlisted operator. It does not include the owner's email, name, or user id.

There is no book-level `[conversational seminar tone]` prefix. The job is marked **ready** when every section index is mastered and staged. While it is still processing, the worker appends each contiguous mastered section to `full.mp3` and to an EVENT playlist (`live.m3u8` plus immutable `live/NNNN.mp3` segments). The last half-second stays unpublished so the next crossfade can rewrite only that tail, and a section under four seconds is held and folded into the next piece. The pair join creates its fold directory before it writes `body_0.mp3`; a one-file append does not go through the concat that already did, and that missing directory is what stopped the rolling file after section 1. Each section inside that fold keeps its own start time. The upload is awaited before the lease is released and aborted if the lease is lost. A restart trusts the object in storage: the recomputed audio must start with those bytes. If a segment object is already present or the playlist's byte count does not match `full.mp3`, the playlist is rebuilt from the objects that are an exact prefix and the remaining bytes are written at the next free index. A flush does that repair even when this tick has no new audio, including after a crash that stored `full.mp3` and never wrote the playlist, and only then adds `#EXT-X-ENDLIST`. The player attaches one Media Source (or a Managed Media Source, or the playlist where MPEG source buffers are unavailable) and appends each new segment once, from a single chain. The first attach uses the listener's book position — a section file's offset plus the element's current time, or a stored part-local time placed on that same clock when the element has not landed — and plays again when the listener was playing. It does not replace a section the playlist has not reached. A saved playhead is applied only when the buffer covers it. A Parts row seeks on that element when the part is already buffered, and otherwise releases the session before loading the section file, so the next poll cannot put the live buffer back at 0:00. Release bumps the poll token, including when the session map is still empty because the playlist fetch has not returned. A poll that started before the release stops after each await and does not assign a source. The page applies that result only while the token is unchanged and the session is still attached. The release also records the book time the listener moved to, and a later poll of that same job stays off the live element until the playlist covers that time. The time belongs to that job. Opening another book drops it, the session, and a pause held on it, and a poll already fetching for the previous book stops, so the next book attaches when its own playlist covers the playhead. A full SourceBuffer evicts media behind the playhead and retries the append. That element is not reloaded when the book grows. When the book is ready, a Media Source stays on the bytes already appended and is not closed while the playhead is still inside them, so the position, the playing state, and the book duration stay. The element closes that source when its own timeupdate or waiting reaches the end of those bytes, the object URL is revoked, and playback ends. Native HLS, used where MPEG source buffers are unavailable, moves once onto `full.mp3` at the last confirmed playhead — a playlist reload that has already returned the element to 0:00 still lands there — and keeps playing if the listener was playing. A chapter inside the buffer seeks on the live element; a chapter past it uses that same handoff. The status line counts every stored section. The stream and the join still follow the contiguous prefix, so a section behind a hole is progress on the line and is not playable until the hole is filled. A playhead that runs off the buffer resumes when the next segment arrives, unless the listener paused. `live.m3u8` (`application/vnd.apple.mpegurl`, `Cache-Control: no-store`) and `live/NNNN.mp3` (`private, max-age=31536000, immutable`) are served from this origin and are not redirected to R2, so a relative segment URI stays on the app. A live segment is the whole object: an exact Range is a 206 of those bytes, and a missing or open Range is the rest of the file. The 256 KiB playback window does not apply to it. A segment fetch that fails drops its reservation so the next poll retries it. The mastered `sections/NNNN.mp3` files are a separate publish. The player walks those when its source is a section file, so a rolling join that stops still leaves that listen moving. The playlist and `full.mp3` are the rolling file, and they stop together. `full.mp3` with its ID3 chapters is what a fresh page load and a finished download use. A download while the job is still processing does not stream that rolling object; it concatenates the sections once they are all present. The lease stays for the join in that same tick. The download route concatenates if the finished file is missing. A thrown join leaves the book ready with the warning "The full download is still being prepared." A book with holes is still not marked ready. A book with holes is **failed**, with the audio that exists left in place and `progress` under 100 (`process-job.ts`). A second pass overwrites `full.*` only when DeepFilter is opted in, or when the join did not already run the chain (single section, WAV). Fish fan-out is 4, or 5 when no live Fish request is in flight (`TTS_TAKEHOME_FANOUT` can pin it). It is not a fixed 5. Clone ticks claim toward the batch size, not that Fish cap.

`deliveryPrefix` is still resolved and stored for older clients. Narration
ignores it: the retired seminar prefix is not prepended. The narrator page no
longer offers Seminar / Plain. Live Stream cursor still advances over the
untagged speakable window so offsets do not drift.

Whole-book Fish section 0 uses `latency: "balanced"` so the player can start
sooner; sections 1+ use `latency: "normal"` (API: most stable quality).
`chunk_length` is 300 (API max / default). A silent-audio retry stays on
`normal`. Live Listen / Live Stream keep `latency: "balanced"`.

`src/lib/tts/narration-pace.ts` sets Fish `prosody.speed` (0.75–1.0) from
**speech WPM** (`duration − silence` when known). Target is **150–155**
(constant `152`). Pause ratio is not a reason to skip — PR44 hit 0.127
silence share at **194 speech WPM**. No ffmpeg / atempo.

First section is not stuck at 1.0: `initialNarrationSpeed` starts clones and
dense academic at **0.85** (typical Fish speech ~190 WPM). Stock Narrator on
conversational prose stays **1.0**. Every Kokoro voice (Drew, Arthur,
Esther, Walter) stays at **1.0**, including on dense academic text, and is
not recalibrated from measured WPM. An explicit `narrationSpeed` or Studio
speed is kept inside that voice's range. Drew's container still multiplies
by 0.88 once. Live Listen / Live Stream pass the same speed
(`latency: "balanced"`). Persist `narrationSpeed` on `tts_options` and
recalibrate Fish after measured sections. Turso reads retry for about 30
seconds on HTTP 502/503/504 and dropped connections. Writes are not retried
automatically, because a lost response can follow a committed insert or
counter update. SQL errors and 401/403 fail immediately. The expired-lease
sweeps retry because their `WHERE` clause no longer matches after a
successful update.

Player speed cycle (`src/lib/player/playback-speed.ts`) is listen-time
`playbackRate` (not Fish generation speed): **0.8–2.0** in **0.05** steps,
including **0.95×** and **1.35×**. A fresh player starts at **1×**
(`DEFAULT_PLAYBACK_SPEED`). The listener's choice is stored in
`localStorage` under `ec-player-speed` (`SPEED_PREF_KEY`,
`src/hooks/use-playback-speed.ts`), so it survives a reload and carries to
the next book. One quiet tap control (`src/components/player-speed-control.tsx`).

### Document upload — presign + R2 PUT + near-request extract

Vercel never buffers the document; a Vercel function body above ~4.5MB fails with `FUNCTION_PAYLOAD_TOO_LARGE`.

Extract runs on the always-on VPS. Parsing (unpdf / mammoth / JSZip) runs on
the always-on VPS, in a warm child process so it does not take a Whole-book
slot and a tiny file does not pay Node startup on every upload. The
Cloudflare extract Worker (`workers/extract`) is on the Free plan (~10 ms
CPU). Host order is Node, then Cloudflare when that POST fails, then
Vercel (inline ≤ 8MB, otherwise `after()`), then fail. Node and Cloudflare
call `runUploadExtract`, so `content.txt` and `chapters.json` match.
Voice selection is unblocked while extract runs in the background.

1. **`POST /api/pdf/upload`** — JSON `{ fileName, contentType, byteSize }`
   - `readOrMintSession()`, fail-closed rate limit, format + ceiling checks
   - Inserts `uploads` row (`status: pending`) owned by the session
   - Returns `{ uploadId, putUrl, putHeaders, storagePath }`
   - Production: R2 presigned PUT (`getUploadUrl`). Dev/tests without R2:
     `putUrl` is `/api/pdf/upload/<id>/object`
2. **Browser `PUT putUrl`** — file bytes go to R2 (CORS required) or the local
   object route. Secrets never leave the server.
3. **`POST /api/pdf/upload/[id]`** — complete: HEAD the object (no download),
   then `dispatchUploadExtract`:
   - `WORKER_URL` + secret → `POST /extract` on the VM (202). Any format, any size.
   - That POST fails (network, timeout, or 503 unhealthy) and
     `EXTRACT_WORKER_URL` is set → POST Cloudflare Worker (202 + `waitUntil`)
   - both of those fail, or neither is configured → Vercel: tests / local
     and files ≤ 8MB extract in-process; a larger production file uses
     `after(() => extractUploadedDocument)`
   - The Cloudflare Worker (`WORKER_URL` + `WORKER_SECRET` or
     `INTERNAL_JOB_SECRET` as Worker vars) and the CPU/local extract path
     (`runExtractOnce` in `src/lib/uploads/extract.ts`) fire a best-effort
     `POST $WORKER_URL/drain` when their finish releases `waiting` take-homes
     (`released.queued > 0`). Missing env or a failed POST is left to the
     15s worker poll. On the VM the warm child wakes the drain in-process.
4. **Node child** `src/worker/extract-child.ts` is forked once per slot and
   reused. It loads the parsers before it reports ready. The parent
   heartbeats `extract_started_at` every 20s. On a successful read the child
   reports done over IPC and the parent wakes the drain. There is no
   follow-on handoff to wait for. The child's `execArgv` keeps the parent's
   heap flags; `EXTRACT_CHILD_MEMORY_MB` adds an old-space cap. A child
   whose heap exceeds `EXTRACT_CHILD_RECYCLE_MB` (default 1024) is replaced.
   A child that has not finished one extract within `EXTRACT_CHILD_TIMEOUT_MS`
   (default 10 minutes) is killed and replaced. That upload is not put back
   on the child queue; its heartbeat stops, so the stall poll retries or
   fails it. When the child reports done or an error, the parent moves that
   upload's `waiting` take-homes to `queued` (or `failed` if the read failed)
   and wakes the drain, so a book created while its file was still being read
   does not sit until the 15s timer.
   The Cloudflare Worker calls the same `runUploadExtract`. A second
   finisher sees `ready` and does not clobber it. The child is outside
   `WORKER_CONCURRENCY` (`EXTRACT_NODE_CONCURRENCY`, default 1).
5. Voice step polls **`GET /api/pdf/upload/[id]`** in the background (landing
   does not wait). The player job poll calls the same `advanceStuckExtract`.
   One `extract_attempts` counter covers Node, Cloudflare, and Vercel.
   A Node row with no heartbeat for 180s is retried once, then Cloudflare,
   then Vercel. A Cloudflare fallback is re-sent once at 45s and handed
   back to Node only when Node has not already used two attempts; otherwise
   the next host is Vercel. After 4 attempts or 20 minutes from the first
   accept the row is `failed` with "This file took too long to read. Try again."
6. Take-home job create accepts an owned upload that is still `uploaded` or
   `extracting` and inserts `waiting`. `pending` and stream jobs stay
   `TEXT_NOT_READY`. `getUploadByStoragePath` is only used on a path that
   already passed `getOwnedUploadByPath` (or a job loaded with
   `requireOwnedJob`). The worker tick parks as `waiting` until the text is
   ready. That tick is `deferred` and `busy`, so the wave returns immediately,
   the TTS slot is released, and the drain cadence (or the extract-finished
   wake) runs the next attempt. When the upload becomes `ready` or `failed`,
   `releaseWaitingTakehomesForUpload` runs from that wake, from
   `extractUploadedDocument` (Vercel and the Node child), from the stall fail
   in `advanceStuckExtract`, and from the Cloudflare Worker. `ready` queues
   those `waiting` take-homes. `failed` fails them with the upload's message.
   A file still `uploaded` or `extracting` is left `waiting`. A failed read
   also fails the job with the upload's message when a tick claims it. The player shows "Reading your book" (`waiting_for_text`) for
   `queued`, `waiting`, and `processing` while that wait is open. Dedupe
   treats `waiting` as a live book.

Multipart `POST /api/pdf/upload` is rejected (`USE_PRESIGN`).

Missing session secret in production → **503** (deliberate).

#### Pick-time validation (phones, Google Drive)

Phones pick files from Drive / Files through lazy `content://` providers: the
`File` may report size 0 until read, an empty or octet-stream MIME, a stripped
extension — and a read after an `await` throws `NotReadableError` when the
grant expires. The old flow bailed silently on several of those (sync
name/MIME check, size-0 rejection, unreadable PUT body) so nothing happened
at all on Android Chrome. The new contract:

- **`src/lib/file-pick.ts`** (browser-safe, no Node imports):
  `validateBookFilePick` / `validateCloneSamplePick` run the moment a file is
  picked — Google-shortcut check → size ceiling → head read (catches
  `NotReadableError` into a "download it to your device" message) → magic-byte
  sniff (`sniffDocumentFormat` / `sniffCloneSampleFormat`). Never trusts
  `file.name` or `file.type` alone; validation is by extension AND bytes. A
  pick that lazily reports size 0 is read **directly** (`Blob.slice()` would
  clamp to the reported size and return nothing) — only a read that truly
  returns 0 bytes or throws fails as unreadable.
- **`src/lib/upload-client.ts`**: the full read happens **first**, before any
  other async work (presign, PUT), so an expiring content grant can't kill
  the upload mid-flight. The PUT body is those read bytes sent as an
  `ArrayBufferView` (XHR with `upload.onprogress` in browsers; `fetch`
  fallback where XHR is absent) — one in-memory copy, no second `Blob` of a
  large book. Presign receives the sniffed `contentType` and the real
  `byteLength`, not the lazy `file.size` / empty `file.type`.
- **`accept` lists** (`SUPPORTED_DOCUMENT_ACCEPT`,
  `SUPPORTED_CLONE_SAMPLE_ACCEPT`) carry extensions AND MIME types so Drive /
  iCloud items are selectable; video containers are allowed for clone samples
  (phones record voice memos as `video/mp4`). A video container the browser
  cannot decode (some `.mov`) is rejected at the pick with
  "Couldn't read audio from that video" (`looksLikeVideoCloneSample` +
  `prepareCloneSampleFile`'s `decoded` flag) — the raw MP4/MOV is never sent
  to Fish as audio. An audio file that fails decode still proceeds as the
  original.
- **Google Docs** (native Drive formats are links, not files): both pick
  validators and both presign routes reject with `GOOGLE_DOCS_UPLOAD_MESSAGE`
  ("download it as DOCX or PDF, then pick that"). `extractDocument` throws the
  same message for a Google shortcut entry, so a `.gdoc` JSON blob can't slip
  through as plain text.
- **Every failure is visible**: the book input shows a Reading state and
  progress; the clone line shows "Reading…" / "Uploading… N%". Both inputs
  reset `e.target.value` after the pick so re-picking the same file fires
  change again. Sample-prep failures are split: genuine read failures
  (`isFileReadError` — NotReadableError and the like) get the download-first
  message, other prep errors get their own short line. Failures go to the
  browser console and to **`POST /api/log`** (rate-limited 20/10min, fail-open,
  always 204, never mints a session; newlines and control characters are
  stripped from the logged strings) so the silent-failure class is
  diagnosable from the server log.

`src/lib/text-extraction.ts` and `src/lib/document-formats.ts` are bundled
into the Cloudflare extract worker. The [service deploy workflow](DEPLOYMENT.md#service-deploys)
rolls out extract changes after successful CI for a push to `main`.


### `POST /api/text/upload` — paste intake

Same ownership/storage contract without file extraction:

1. JSON `{ text, title? }` (50–500_000 chars after trim) **or** `{ url, title? }`
2. A `url` is fetched server-side (`readPublicUrl`): http(s) only, ports 80
   and 443, no userinfo. Loopback, private, link-local, CGNAT, and metadata
   hosts are refused, including after DNS and on every redirect. The connection
   uses the resolved public address. HTML is reduced to the article (or
   `<main>`, else the body) with scripts and chrome dropped. Chrome means the
   usual class/id/role tokens, a container whose text is mostly its own links
   (a nav or “related” row), `<figure>`/`<figcaption>`, and `<sup>` footnote
   references. A page is followed to a same-site plain-text or read-online file
   only when it is chrome-like or explicitly a download/catalog page — being
   short is not enough, and a sitemap or robots link is refused, so a short
   article is not replaced by the site's URL list. Plain text is
   stored as-is, with the Project Gutenberg license wrapper removed. A URL
   whose body is a PDF, EPUB, DOCX, RTF, or MOBI is extracted with
   `extractDocument` — the same text and outline hint an upload gets. It is not
   run through HTML extraction. Cap 16 MB
   downloaded, then 8_000_000 characters (a pasted JSON body stays at 500_000).
   That stored `content.txt` is already `ready`, so the extract Worker is not
   in this path. Document uploads stay at the 512 MB ceiling, and R2 accepts
   the text object (single PUT under 8 MB, multipart above that). Nothing
   sends the book anywhere: there is no model call on this path.
3. Every source runs **one** cleanup chain: `normalizeSourceText` (the shared
   paragraph pass described above), then `toSpeakableText`. There is no
   paste-only or URL-only unwrap; a document link keeps its extracted outline
   hint for chapter detection only, and its text still runs the same pass.
   The result is written to `pdfs/<uuid>/content.txt`
4. `recordUpload(format: "txt", fileName: title)` — page title, else the host
5. Return `{ storagePath, fileName, charCount, source: "paste" | "url", … }`

Landing page offers **Upload** | **Paste**. Paste is **Text** or **URL**.
Both continue to
`/dashboard/voice`. The Voice tab opens on the Standard pile with no book
required. An explicit tap is stored in `localStorage` (`ec_stock_voice_pick`)
and kept when a book is uploaded or pasted. For signed-in users, the
account preference takes precedence. `GET /api/account/reading-voice`
returns the current user and nullable catalog id. `PUT` checks the user
against the session, so a stale tab cannot save to another account.
Legacy imports use `onlyIfUnset` to avoid overwriting a choice made on
another device. Explicit changes in Account and Voices use the same API.
Clone stays one tap away.

---

## 10. Storage abstraction (local + R2)

### `src/lib/storage/index.ts`

Single façade used by workers and upload:

| Export | Role |
|--------|------|
| `uploadFile(dir, name, data, contentType)` | R2 if configured, else FS |
| `downloadFile(path)` | Buffer |
| `deleteFile` / `listFiles` / `getFileMetadata` / `fileExists` | Same split |

Local root: `STORAGE_PATH` or `./data/storage` (dev) / `/tmp` on Vercel without R2.

### `src/lib/r2-storage.ts`

Configured when `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`
are set. S3-compatible client against Cloudflare R2. `getUploadUrl` mints a
short-lived **PUT** with **Content-Type signed only** (not Content-Length —
browser `fetch` cannot set that header, and a signed length 400s the PUT).
`getFile` still buffers a whole object for workers and the `.pcm` → WAV wrap.
Playback uses `openObject`, which forwards a single `Range` to `GetObject` and
returns the body unread — a seek no longer waits on a full `full.mp3` download.
Browser PUTs require a bucket CORS
policy — see `TURSO_R2_SETUP.md`.

Path conventions:

```
pdfs/<uploadId>/source.<ext>
pdfs/<uploadId>/content.txt
audiobooks/<jobId>/speakable.txt       # frozen speakable script
audiobooks/<jobId>/sections.json       # frozen chapter/paragraph pack
audiobooks/<jobId>/sections/0000.mp3   # or .wav
audiobooks/<jobId>/full.mp3
```

Paths are predictable → **not** secrets; ownership is enforced in the proxy.

---

## 11. Storage HTTP proxy

### `GET /api/storage/[[...path]]` — `src/app/api/storage/[[...path]]/route.ts`

1. Reject empty / `.` / `..` / absolute segments
2. No session → **404**
3. A playback grant (`g`) is checked against `jobs.playback_nonce`, `user_id`, and `deleted_at` on every request. A bucketed grant can still be inside its window for a few minutes; a delete or an ownership move bumps the nonce, and that request is 404. There is no in-memory ownership cache. A missing or expired grant falls through to the rate limit and `ownsStoragePath`.
4. `ownsStoragePath` → else 404
5. Optional `?download=` filename for `Content-Disposition: attachment`.
   That response is `application/octet-stream` with `X-Content-Type-Options: nosniff`
   so iOS Safari saves the file instead of playing `audio/mpeg` inline.
   Playback requests omit `?download=` and keep the real audio type.
6. **R2 (production): a playback `Range` is a same-origin 206.**
   Chrome's first request for a book is `bytes=0-`. Answering that with a
   206 through to the last byte keeps one response open for the whole file.
   `cappedPlaybackRange` reads 256 KiB (`PLAYBACK_OPEN_RANGE_BYTES`) via
   `openObject`, with the real total in `Content-Range`. Chrome's next read
   is another `Range` on this same URL (`bytes=262144-` after the first
   window, a closed slice, or `bytes=-N`). That read is served here too.
   A 302 of it would send the element to R2, a different origin. Chrome
   then raises `MEDIA_ERR_NETWORK` (code 2). The player reloads, the clock
   returns to 0:00, and the notice is "Couldn't play this part." A missing
   Xing/Info/VBRI header does not stop the start: the duration comes from
   the first frames plus the `Content-Range` total. A finished book's
   `full.mp3` playback range is shifted past a leading ID3 tag. The stored
   object is not rewritten, and a named download still 302s to that object.
   Chapter titles are UTF-16, so the tag contains `FF FE` pairs that parse
   as MPEG-1 Layer I frames. The demuxer skips the tag on the first open,
   then a seek back to zero scans those bytes and Symphonia stops with
   "unexpected end of bitstream" (media error 3). Hiding the tag makes byte
   0 the first audio frame. The `Content-Range` total is the audio length.
   A request with no
   `Range`, and a named `?download=`, still 302 to a presigned GET
   (`directObjectUrl` → `getPlaybackUrl`, 12–13h, signing time floored to
   the hour). A playback 302 (no `download` name) is
   `Cache-Control: private, no-store` and `Vary: Range`, so a cached
   redirect cannot satisfy a later Range and send Chrome to the tagged
   object on R2. A named download stays `private, max-age=3600` on its
   own URL. The
   download signs `response-content-disposition: attachment` and
   `response-content-type: application/octet-stream`. A presign error falls
   through to the proxy below.
7. Proxy fallback: `.pcm` (wrapped as WAV, full buffer, small sections), local
   disk (dev/tests), and `STORAGE_DIRECT_R2=0` (kill switch). MP3 / WAV / Ogg
   on R2 stream `openObject` — the `Range` is forwarded and the response is 206
   of that slice only. Local files stream with `createReadStream`.
8. Suffix ranges (`bytes=-N`) are the last N bytes.

Proxy headers: `Cache-Control: private, max-age=3600` and
`Vary: Range, Cookie`. `no-store` makes Chrome's media element fail on a
normal cached load (the same bytes play with DevTools "Disable cache").
The private max-age lets each Range window be reused. Vary on Range keeps
one window from answering a later slice. Vary on Cookie keeps a different
session on this browser from replaying the bytes. `Accept-Ranges: bytes`,
`X-Accel-Buffering: no`. `maxDuration` 300 so a long progressive read is not
cut at the platform default. The player src carries `pb=2` (see
`src/lib/player/playback-url.ts`) so a browser that already cached
`?v=<updated_at>` misses. A media error (network, decode, or unsupported
src) reloads that URL once with `r=1` before the notice. A successful
seek or `canplay` clears a leftover notice. Seeks assign `currentTime` on
the existing `<audio>` (`preload="auto"`); they do not change `src` except
for that one recovery.

---

## 12. Voice catalog

### Allowlist — `src/lib/tts/catalog/allowlist.ts`

- Allowed vendors: `edge`, `fish-audio`, `google`, `qwen`, `minimax`, `microsoft`, `x-ai`, `xai`
- Hard-blocked substrings: `zonos`, `kokoro`, `deepgram`, `orpheus`, `sesame`,
  `voxtral`, `aura-`
- `MINIMAX_SEEDED_VOICES`: OpenRouter advertises empty voices for MiniMax;
  we seed known system voice IDs

### Live expansion — `src/lib/tts/catalog/openrouter-catalog.ts`

| Function | Role |
|----------|------|
| `usdPerMillionCharsForModel(modelId, pricingPrompt)` | Confirmed overrides first (Fish free 0 / Fish paid 15, MiniMax HD 100 / Turbo 60, MAI-Voice-2 22 / Flash 15, Qwen Plus 20 / Flash 15, Grok 15). Else derive `prompt × 1e6`; reject outside **$0.50–$500**/M and return `undefined` |
| `expandModel(model)` | One card per `(model × voice)`; Gemini English → 4 accent variants; others get native-locale accent only |
| `fetchOpenRouterCatalogVoices()` | List speech models → expand → sort by price |

### Catalog API — `src/lib/tts/catalog/index.ts`

| Function | Role |
|----------|------|
| `listCatalogVoices(filters)` | Slim catalog. Until Esther's endpoint is set: Drew (`drew`), Ava, Libby, and Arthur when ready, then Walter (`sowell`) when its endpoint is set. After that: Drew, Esther (`heart`), and Arthur, then Walter. Clones are merged in the voices API. Echomancer Andrew (`echomancer-andrew`), Andrew (`standard`), and Ryan stay unlisted and still resolve for stored books. A new request that names Ava or Libby uses Esther only once that endpoint is set, and stays on Edge until then. A new request that names Ryan uses Arthur only once that endpoint is set. A new request that names Echomancer Andrew uses Drew |
| `getCatalogVoice(id)` | Static / `clone:…` (user-scoped) / live `or:…` / legacy `fish-narrator` |
| `getDefaultCatalogVoice()` | Drew (`drew`). A no-voice request is 503 `DREW_NOT_CONFIGURED` when that endpoint is unset |
| `isVoiceAvailable(voice)` | Hide HD voices (`isHdVoice`); fish clones are always listed |

Drew's Kokoro pack is pinned to tensor index 300 when the voice loads
(`pin_style` in `scripts/sowell/style.py`). Infer still reads
`pack[phoneme_count - 1]` and still receives the app speed. The container
multiplies by 0.88 once. The take-home cache variant is
`drew-kokoro82m-ft-stageA-step00900-style300-torch-speed0.880-g2plex1-fastMp3` (or `onnx`
when `KOKORO_RUNTIME=onnx`). The provider accepts the take only when
`x-kokoro-speed` and `x-kokoro-runtime` match that key. The `g2plex1`
suffix is the shared pronunciation lexicon (`scripts/sowell/pronounce.py`),
checked before misaki `us_gold` on every Kokoro path. The container
returns `x-kokoro-pronunciation` with that id. Drew, Esther, Arthur, and
Walter refuse the body when the header is missing or different, so an
older image is not cached under the new key. Drew's torch pipeline installs that same lexicon in `_load_drew_locked`,
the same way the stock torch pipelines and the ONNX G2P already did.
After G2P, empty word phonemes are filled from espeak-ng, or by spelling
an alphanumeric token when espeak returns nothing. The spoken-text
check then fails if any word token still has empty phonemes, including
a word inside a chunk whose other tokens still produce a phoneme string.
It also compares the tokenizer's own tokens with the tokens placed in a
spoken chunk, using each token's whitespace. Joining stripped chunk
graphemes with a space rejects a 510-phoneme cut inside a contraction,
a possessive, or a letter glued to a number (`221B`), and that rejection
is the same on every retry. A chunk that was not spoken still fails.
Deploy steps are in `docs/kokoro-onnx-runbook.md`. Walter stays
on the length index: Walter's pack was not in the repo or on a volume, so
`SOWELL_FIXED_STYLE_INDEX` stays unset and that cache key does not move.
Arthur stays on the length-bucketed pack lookup. His default forward is
Track 8 (`arthur_track8_forward`, proof `track8p`) on both the L4 PyTorch
and ONNX CPU paths. The take-home cache identity ends in
`-fastMp3-alight3-t8p`. The light curve is followed by the approved low-end
boost (`lowshelf=f=180:g=3,alimiter=limit=0.82`). A take is stored only
when the container returns
`x-kokoro-arthur-prosody: track8p` and
`x-kokoro-arthur-weights: kokoro-v1_0-denoised`. The ONNX loader refuses an
export that is not stock `kokoro-v1_0.pth` plus the denoised pack. Track 8
keeps the 1.06 speed scale and the 2.00 full-stop boost, and it does not
lengthen commas. A missing Track 8 proof, or the previous `track8` proof,
is a stale container; earlier Arthur prosody takes are not replayed. The
HTTP contract rejects `prosody: "fujisaki-v1"` and any other value except
missing/empty or `"G"`. Heart and Walter render the stock forward on every
fleet. Their cache keys keep `-fastMp3` with no prosody suffix. Drew stays
on Prosody G: the request sends `prosody: "G"`, the cache key ends in
`-prosodyG`, and the take is stored only when `x-kokoro-prosody` is `G`.
Arthur's optional Prosody G (`ARTHUR_PROSODY_RULES=1`) sends `prosody: "G"`,
uses `-prosodyG` without `-t8p`, and is stored only when
`x-kokoro-prosody` is `G`; unset, empty, and `0` leave him on Track 8.
With Arthur's optional Prosody G on and `KOKORO_RUNTIME=onnx`, Arthur stays
on the L4. Heart and Walter render stock, so they may fall back to ONNX
CPU. Arthur's default Track 8 also falls back. Drew stays on the L4 because
Prosody G cannot run on ONNX. A hard L4 miss does not POST the contour to
the ONNX CPU fleet. Paragraph breaks stay `\n\n` through
`prepare_kokoro_text` and `splitSowellText`.

### Fish voice cloning + live HTTP stream

| Piece | Role |
|-------|------|
| `FISH_API_KEY` | Native Fish API for leftover Fish books, Clara, and `fish-narrator`. Not required to create, list, preview, or speak a clone on OmniVoice. |
| `CLONE_TTS_PROVIDER` | `resolveCloneProviderPin` / `effectiveClonePin` (`src/lib/tts/clone-provider-pin.ts`) always select OmniVoice for a local `omni:` clone. A leftover Fish-id clone uses Fish for `fish` or leftover `openrouter`. Unset, `omnivoice`, or unknown values select OmniVoice when `OMNIVOICE_TTS_URL` and `OMNIVOICE_TOKEN` are set, else Fish for that leftover id. An explicit `modal` value does not select a removed engine. OmniVoice is GPU-only (Modal L4 by default, A10G allowed, `min_containers` 0, `scaledown_window` default 10s, any `OMNIVOICE_SCALEDOWN_SECONDS` override clamped to at most 10). Opening the create page or the voice page with a saved clone posts `{warm:true}` only when the viewer is signed in. A clone book pins its engine once. A stored `modal` pin is readable. A book on that pin whose sections are all stored still assembles. A retry or failed section that still has its stored take (`rawPath` or `path`) is remastered and is not claimed for the removed engine. A book that still needs a section spoken fails rather than changing narrator. Retry of that unfinished book is refused on the same rule. There is no substitute voice. |
| `POST /api/tts/clones/upload` | JSON presign `{ fileName, contentType, byteSize }` → PUT URL for `clones/<id>/sample.<ext>`. Ownership in `clone_uploads`. |
| `POST /api/tts/clones` | JSON `{ uploadId, consent: true, title?, accent?, youtube?, acceptQualityRisk? }` → download stored sample → browser-metric gate (`analyzeCloneSampleBuffer` on 16-bit WAV; fail → 422 `SAMPLE_QUALITY`) → worker reference gate (`POST $WORKER_URL/reference-quality`; fail → 409 `SAMPLE_RISKY`, upload stays pending) → `cleanupCloneSample` → `cloned_voices` with `fish_voice_id` = `omni:<uploadId>` and model `omnivoice` (same id, `accent` default `american`). Fish `POST /model` is not called. `acceptQualityRisk: true` continues a risky sample; echo clips then get one DeepFilterNet pass. A create without top-level `consent: true` is 400 `CONSENT_REQUIRED` for every source (an idempotent re-read of an already created clone is returned first); the consent time is stored in `source_consented_at` for uploads too. Optional `youtube` `{ videoId, startSec, endSec, consent: true }` also stores the source URL and range. Multipart rejected (`USE_PRESIGN`). App max **32 MB**; Vercel body is JSON-only. `REFERENCE_QUALITY_GATE=0` skips the worker check. |
| Catalog id | `clone:<uuid>` · provider `fish` (catalog compatibility) · `providerVoiceId` = `omni:<uuid>` for a new clone, or the leftover Fish reference id on an older row |
| Synth path | A book already stored as Andrew, Ava, Libby, Ryan, or Michelle → `edgeTtsProvider`. Heart → the Kokoro CPU app (`af_heart`). A book already stored as Clara → `fishTtsProvider` with curated `reference_id`. A book already stored as Randolph is played from its saved file and is not synthesized. A new clone (`omni:<cloneId>`) speaks only on OmniVoice and is never sent to Fish. A leftover Fish-id clone uses OmniVoice when `OMNIVOICE_TTS_URL` and `OMNIVOICE_TOKEN` are set, otherwise `fishTtsProvider` with the account `reference_id`. A stored `modal` pin remasters a section that still has its stored take, and fails an unfinished book only when a section has no stored audio left. Legacy `fish-narrator`: Fish endpoint **without** `reference_id`. Never send OpenRouter catalog UUIDs as `reference_id`. |
| Clone engine pin | `jobs.provider_pin` (`omnivoice` / `fish`) is written on the first tick that has a clone voice. A stored pin wins over the env. A stored `modal` pin is still parsed. A retry or failed section that still has its stored take is remastered. An unfinished book on that pin fails with `RETIRED_CLONE_ENGINE_MESSAGE` only when a section has no stored audio left, and the pin stays `modal`. A ready book keeps its audio. An OmniVoice failure fails the book and the pin stays `omnivoice`. It does not move to Fish. A legacy `drama3` row is re-pinned to Fish (`resolveLegacyDramaPin`) before any section renders. |
| Clone lanes | OmniVoice sends the opening sections the listener is waiting on alone, then batched calls (`OMNIVOICE_BATCH_SIZE`, default 6, max 8). Fish stays on the account cap. |
| Live preview | `GET/POST /api/tts/live` opens Fish HTTP first, then pipes **chunked** MP3 (`latency=balanced`). Fish 4xx before bytes → JSON, never HTML `/500`. A saved clone's preview is *not* rendered here. `GET /api/tts/clones/[id]/preview` never synthesizes. `clonePreviewLookupPaths` (`src/lib/tts/clone-preview-store.ts`) tries, in order: the fish v2 key, then the legacy engine-free key that holds pre-S2 Fish 2.1 Pro MP3s, then an older s2-pro v2 key. A remembered `preview_storage_path` is streamed only when it is one of this clone's fish, legacy, or s2-pro keys. A 16-hex `v` token names one of those keys. The stream peeks the opening bytes and refuses a zero-filled or non-audio object; the three-key walk still refuses a silent file, and a token miss still tries the remembered key first. The picker URL is `clonePreviewMediaUrl`: HMAC-SHA256 of the object key under `echomancer-clone-preview-v1`, keyed by `getSessionSecret()` (`SESSION_SECRET`, else `INTERNAL_JOB_SECRET`; no new env var), compared with `timingSafeEqual`, path confined to `previews/clones/<id>/<hash>.mp3`. The signature has no expiry, but it is not the grant: the bytes route also requires the caller's session and checks that the session owns the clone and the clone is not deleted, on every fetch; same-origin `<audio>` requests send the session cookie. Responses are `private, no-store` with CDN `no-store` and `Vary: Range, Cookie`, for full reads and ranges alike. A 304 is CDN `no-store` and is not returned for `*` or for a partial range. Bump the media prefix to cut outstanding signatures. The proxy skips `Set-Cookie` on that prefix. The authenticated route stays `private` with `Vary: Range, Cookie` and CDN `no-store`. `Server-Timing` reports `open` and `total`, and `X-Echomancer-Preview-Resolve` is `stored`, `token`, or `walk`. `202` and `409` are `private, no-store`. `GET /api/tts/voices` returns that signed `previewUrl` from a remembered key and does not prewarm a clone GPU. An unknown clone is stated (at most three keys, four at a time); a miss is remembered for ten minutes. The list does not bake. Drama 3 has no key. A leftover Fish-id clone with no stored take still enqueues one Fish bake of `PREVIEW_TEXT` (stored only under the fish v2 key) and answers `202 PREVIEW_PREPARING`. A Fish preview bake omits `prosody.speed` for `s2.1-pro-free` (the free tier rejects it), and the preview key uses the speed actually sent. The bake ledger records `preview_bake_target` (the object key); a terminal failure for an old target resets on the next Play so a new `PREVIEW_TEXT` or key recipe is not blocked, while a failure for the current target stays terminal until Retry. A new clone with a local `omni:` id does not bake: Play serves `sample_storage_path`, because saying the new line would require an OmniVoice GPU render instead of an instant sample. Lookup still serves a leftover fish, legacy, or s2-pro take. A failed bake is `409 PREVIEW_BAKE_FAILED` until Retry. The request path does not render. Storage for a Fish bake is written only under the fish key. Clone preview baking does not call OmniVoice. |
| Stream path | `synthesizeStream` yields Fish response body chunks (not a buffered unary clip) |
| Table | `cloned_voices` (session-scoped, soft-delete, `accent` catalog label, optional YouTube `source_url` / range / `source_consented_at`). YouTube rows stay private: Fish `visibility=private`, and there is no share path. `clone_uploads` holds the pending sample. |
| YouTube clip | Clone screen: paste a link or search. `GET /api/tts/youtube/search` requires a signed-in `user_*` (anonymous sessions are 401 `SIGN_IN_REQUIRED`) and keeps an 8-per-10-minute fail-closed limit. It calls YouTube Data API v3 with `YOUTUBE_API_KEY`: `search.list` (`part=snippet`, 100 quota units) for title, channel, and thumbnail, then `videos.list` (`part=contentDetails` only, 1 unit) for duration. Hits live in `youtube_search_cache` for 10 minutes, shared across isolates. A pasted link still opens the player when the person is signed out or the key is missing. The picker embeds the IFrame player (720p) and a 10–40s range (default 20s). The two handles sit on a scrolling timeline so they stay apart on a long video: a handle moves only its edge and stops at 10s or 40s, and the span between them moves the window without changing its length. The label and `POST /api/clips` use those whole seconds, so a nudge cannot send a window past the video. A typed start or end that would invert the window or leave 10–40s keeps the typed edge and moves the other one so the current span stays, clamped to the video. Unparseable text and a time past the video stay errors. Fine tune uses the same 30-minute line as the segment actor (`CLIP_LONG_SOURCE_SEC`): at that length it stays under the timeline, and on a shorter source it appears at the first timeline gesture and then stays for the rest of that screen. It does not hide on blur, pointer-up, or a timer. Each step moves one edge by one second and stops at 10s, 40s, and the video, a held step stops when the edge cannot move, and that step is the same window the label and POST use. "Use this clip" is the server path on every layout: an allowlisted email (`YT_SERVER_CLIPS_EMAILS`) queues `POST /api/clips`. There is no tab capture, share-sheet, or microphone step. While the worker runs, the button reads "Fetching", then "Trying backup source" if one actor fails while the other is still running, then "Preparing", with a thin bar that stays under full until the clone is ready. `completeStoredClone` high-passes at 80 Hz, always sets Fish `enhance_audio_quality`, and adds a nova-3 transcript for a YouTube clip when that call returns within 3 seconds. The worker picks the Apify actor from the source length stored at queue time (`youtube_clips.video_seconds`): sources of 30 minutes or more (`CLIP_SEGMENT_SOURCE_SEC`) run `entertained_rattlesnake/youtube-audio-segment-downloader` first with `{ videos: [url], format: "wav", startTime, endTime, transcribe: false }`; shorter ones run `utils/youtube-link` with `{ videos: [{ url, timeframe, audioQuality: "best" }] }` and the original container. The start request does not send `maxTotalChargeUsd`. When the daily budget allows both actors, `segment` and `link` start together. The first valid clip wins; the loser is aborted and both runs' spend is summed. If the first actor to finish fails, the other keeps running. A tight daily budget runs only the primary actor. Racing starts omit `waitForFinish` so each run id is known quickly; the loser is aborted after that id arrives, even if the winner finished while the start POST was still open. A 402 on either racer aborts the other and fails the clip as a budget stop. Each attempt has its own wall clock (90s, or 180s for the link actor on a long source), is long-polled with `waitForFinish` (max 60s), and aborts its run on timeout. The segment actor reports SUCCEEDED even when the video failed: the audio and the `FAILED_<videoId>.json` detail live in the run's key-value store, not the dataset. The link actor can store the clip the same way and put a Console store page in `downloadUrl` with `storedVia: "kv"`. That page is not the file. The worker lists the store, prefers the dataset filename, otherwise takes the first audio extension, and downloads `/key-value-stores/<id>/records/<key>`. The Apify bearer is sent only to `https://api.apify.com`. An HTML or JSON response is `transient`. When the actors are racing, the other run is already in flight, and the body is not probed as audio. A headerless or `application/octet-stream` body is sniffed for HTML and for JSON. Clip length is ffprobe on the downloaded file, because the dataset `duration` is the full video. Once the run succeeds, the file download starts without waiting for the charge to settle. Spend is read in parallel (`usageTotalUsd`, otherwise the charge events: `AUDIO_DOWNLOADED` $0.015 plus `AUDIO_LONG_EXTRA` $0.004 per 10-minute block, or `video-started` $0.05 plus `audio-minute-processed` $0.04 per started minute), with a floor of $0.015 / $0.09 on a successful download. Memory stays at the actor default. An empty dataset with no status message is classified from the run log. Age, sign-in, bot-check, and "no usable connections" are `restricted` and are not retried. `audio-download-failed` and `sabr-gapped` are `transient` and retry once. |
| `PATCH /api/tts/clones/[id]` | Owner may set `accent` (`american` / `british` / `australian` / `irish`). The label is catalog-only (`Shauna · British` in the route test). It does not call Fish and it is not a training parameter. The Clone screen does not render a picker: new clones are stored as `american` (`DEFAULT_CLONE_ACCENT`). |

### Clone modules and the one engine decision

| Module | What it decides |
|--------|-----------------|
| `tts/clone-provider-pin.ts` | Pin parsing and the new-book engine choice. New books are `omnivoice` or `fish`. |
 | `tts/omnivoice-dispatch.ts` | The OmniVoice batch chain. `opening` is true while fewer than `OMNIVOICE_OPENING_SOLO_SECTIONS` sections have been **delivered** (rows returned, or cached rows a stage handed back), so the call the listener is waiting on renders one row. Counting GPU POSTs instead declared the follow-up a head while the previous body was still being capped, which batched a page behind an opener that was not playable yet. |
| `tts/omnivoice-reference.ts` | One stored reference per clone: the cut, the Cohere transcript and the measured pace. `prepareCloneReferenceForUse` starts it when the clone is saved and when a take-home book is created — inline on the worker, and from Vercel only after `POST /clone-reference-prep` is accepted (202). The caller does not need `OMNIVOICE_TTS_URL`. `isCurrent` rebuilds after an `OMNIVOICE_REFERENCE_VERSION` bump with no book-side work. |
| `cpu/section-publish.ts` | `commitSectionAudio` publishes one section. For `playNow` opening sections (OmniVoice, and Kokoro sections 0 and 1), it publishes a container-encoded MP3 as-is. An OmniVoice take marked `premastered` is also published as-is on later sections. Otherwise OmniVoice runs local `masterSectionBuffer()` (same podcast chain and target LUFS as Modal CPU mastering, without the Modal round-trip) and Kokoro runs `encodeKokoroWavFast()`, and the section publishes `mastered: true`. If local mastering is unavailable, an MP3 take may still be stored for playback; a WAV take falls through to the CPU master queue and is never written to `sections/NNNN.wav` (#454). `adoptPageMastersAsTheyLand` reports each of a page's masters through a callback as its own object lands, so a tick writes a playable path per section instead of holding the page until every row has been placed. A container-encoded Kokoro MP3 is published `ready` with `durationSeconds` and no CPU master task, even when local `shouldSectionMaster` is off. A WAV take with no container MP3 is fast-encoded on the worker and is never written to `sections/NNNN.wav`. The L4 book set is entered inside the tick `try` and released in `finally`. While the live join is on, `first_section_at` stays null until section 0 is ready and `repairLivePlaylist` has written `live.m3u8`. A `retry` or `failed` row bumps the same snapshot epoch, so an older `segments_json` flush cannot commit over it. `storeSection` updates in-memory `segments` immediately and coalesces `segments_json` Turso writes plus `repairLivePlaylist`. A Kokoro or Edge rolling pool snapshots `segments` without waiting on those Turso writes, polls `adoptLandedMasters` about every 1.5 s, then merges only rows that are still `mastering`, so `live.m3u8` grows before the pool exits. That poll loads the job's master `cpu_tasks` in one query, adopts only `done` rows (no R2 HEAD of claimed or queued tasks), walks lowest index first, and caps each pass at 32 so the playlist head publishes without waiting on hundreds of later sections; leftover `done` rows trigger another pass immediately. The tick-end recovery pass still adopts a claimed file written after `started_at`. In `src/lib/tts/transcript-qa.ts`, `seedSpeechRateFromReference()` seeds an empty `SpeechRate` tracker from the clone reference's measured chars/sec before section 0 (and `settleTakeWithoutTranscript()` calibrates from agreeing takes) so fast speakers do not fail `durationDrift` against the 14 chars/sec fallback (#454). |
| `tts/providers/kokoro-gpu.ts` | The L4 endpoint. Same request/response contract as `providers/sowell.ts`, so the audio and the mastering path are identical. Not a `TtsProviderAdapter`: it renders some sections, never narrates a book. Enabled by `kokoroGpuEnabled()`: `KOKORO_GPU_URL` and a token (`KOKORO_GPU_TOKEN`, else `SOWELL_TOKEN`, else `DREW_TOKEN`), unless `KOKORO_GPU=0` or `KOKORO_LOCAL=1`. Every Kokoro book sends section 0 straight to the L4. That POST restores the GPU snapshot and returns section 0 audio. The CPU fleet may still be `KOKORO_RUNTIME=onnx`. The take is accepted only when `x-kokoro-engine` is `gpu` and `x-kokoro-runtime` is `torch`. Until this tick's first L4 reply has landed the pool holds one lane, so later sections cannot start a second cold container or 429-starve the opener. A later tick, a retry, or a cache-hit section 0 does the same. An unconfirmed L4 attempt waits until the wave deadline and is not aborted at 150 s. GPU warm and section POSTs use `kokoroGpuFetch`, an undici agent with a 20 minute header wait, because Node 22 `fetch` otherwise drops a queued Modal input at 300 s and the next tick posts the same section again. A refused connection still fails in 10 s. Page open, voice pick, and take-home create warm `echomancer-kokoro-gpu`, and section 0 joins that in-flight warm. Cancel stops that join without aborting the warm POST. One POST per job section stays open across a later tick. Once that reply lands, the book takes its L4 share. A claim is not a start: the lease write sits between the claim and the POST. A 429 waits for a slot; a hard miss keeps the rest of the tick on CPU and tries the local opener for section 0 when that daemon is configured. Concurrent L4 POSTs are capped at the L4 fleet size across the worker. |
| `modal/kokoro_gpu_worker.py` | The L4 class, on the CPU fleet's image. The deploy renders `workers/sowell/Dockerfile` with CUDA torch `ARG` defaults (`2.14.1` / `cu126` / `1`) so Modal 1.6.1's image cache key, which hashes Dockerfile commands and ignores `build_args`, cannot hand this app the CPU image. That Dockerfile read runs only when `modal.is_local()` is true; a container import uses a placeholder image so a missing `/workers/sowell/Dockerfile` cannot crash-loop the L4. fp32 only (fp16 produced non-finite audio), one render at a time, `max_inputs=2` so a second speak can share the container, `min_containers=0`, 5 s idle, `gpu=["L4", "A10"]` so an empty L4 queue can place on A10. Staging A10 takes of Drew Prosody G, Arthur denoised at Track 8 and optional Prosody G, Heart, and Walter sit inside L4's own run-to-run waveform spread. L40S matches that spread and costs 2.68x an L4, so it is not on the list. `@modal.enter(snap=True)` loads the models and then speaks one word on each loaded kmodel so CUDA kernels are in the GPU memory snapshot. A second speak waits on the gate instead of returning 429 immediately, so Modal autoscales another L4 on burst load. Its own app because `echomancer-sowell` is CPU-only by construction. |
| `tts/process-job.ts` | `resolveCloneProviderPin` makes the engine decision. An unfinished `modal` pin fails the book. `takehomeSectionCacheKey` is the content-addressed key for a take. OmniVoice and Fish cache variants stay separate. |
| Clone book completeness | Assembly requires every index. A book with holes is published `failed` with the section files left in place. The harness disables the section cache unless `TTS_SECTION_CACHE=1`. |
| Missing section in the player | `nextPlayableIndex(segments, from, { skipUnavailable })`. Advancing used to require every earlier index ready, so on a finished book with a hole the rest of the book was unreachable behind a section that would never render. The flag is true only when `job.status === "ready"`; while generating, order is preserved and nothing is skipped. |

Fish also has a WebSocket `/v1/tts/live` for LLM token streaming; Echomancer does
**not** proxy it — previews and listen already have full text, so HTTP chunked
streaming is enough and fits serverless.

### `GET /api/tts/voices`

Returns `{ voices, listenVoices, source, openRouterConfigured, researchPreview, slimCatalog, … }`
with optional price/ETA when `charCount` is passed. App ships a slim catalog
(Drew, Heart, Arthur, plus Walter when configured, plus session clones).
Echomancer Andrew, Andrew (`standard`), Ryan, Clara, Randolph, and Michelle
are not listed. A stored Echomancer Andrew book still resolves. A new request
that names that id uses Drew.

---

## 13. Personas, accents, style honesty

### `src/lib/tts/accent-prompt.ts`

| Export | Honesty rule |
|--------|--------------|
| `modelSupportsAccentVariants(modelId)` | **Only Gemini** → multi-accent cards + directed input |
| `modelSupportsStyleInstructions(modelId)` | OpenAI / Gemini / google; **false** for Minimax & Microsoft (and thus Qwen/Grok by omission) |
| `geminiDirectedInput(text, accent)` | Embeds accent in spoken input (short vs long form) |
| `narrationStylePrompt(accent)` | Soft copy — aggressive “IMPORTANT” prompts caused empty PCM |

### `src/lib/tts/resolve-style-prompt.ts`

Priority: explicit `ttsOptions.stylePrompt` → catalog `stylePrompt` →
locale/accent-derived narration prompt.

### `src/lib/tts/voice-persona.ts`

| Export | Role |
|--------|------|
| `stripVoiceIdDecorations` / `friendlyVoiceName` | Human labels from ugly provider ids |
| `inferAccent` | `accentHint` → locale → heuristics (**never** `qualityNotes`) |
| `inferVibe` | calm / warm / upbeat / smooth / dramatic / clear |
| `isListenFriendly` / `isTakehomeFriendly` | Live vs full-book curation |
| `enrichCatalogVoice` | Friendly name, accent, vibe, flags |

### Where style is applied

Preview, stream windows, and `synthesizeSection` all gate:

```ts
stylePrompt =
  supportsDirection || !supportsStyle || attempt > 0
    ? undefined
    : resolveStylePrompt(...)
```

Gemini attempt 0 uses `geminiDirectedInput`; retries drop direction.

---

## 14. TTS providers

### `src/lib/tts/providers/index.ts`

```ts
resolveStockAdapter({ provider, model, catalogVoiceId })
// google / Neural2 or stored George / bm_george → refused (retired). Stored audio is not spoken again.
// Drew / Arthur / Heart / Walter → their own Kokoro adapter (id or provider)
// stored Echomancer Andrew (echomancer-andrew / paradee) → paradee
// Edge stock (standard / ava / libby / ryan / michelle, or stored Andrew/Ava/Libby/Ryan/Michelle) → edge, unless provider is already fish
// Clara / curated Fish stock → fish adapter (with reference_id)
// Fish clones + leftover Fish catalog models (when FISH_API_KEY) → fish
//   legacy fish-narrator omits native reference_id; clones send it
// if OPENROUTER_API_KEY → openrouter adapter
// else direct gemini / grok
```

### `src/lib/tts/providers/edge.ts` + `src/lib/tts/edge-tts.ts`

**Stored Andrew / Ava / Libby / Michelle** path. Once Esther is configured, new requests that name Ava or Libby use Esther and do not reach this adapter. Until then they stay on Edge. Talks to Microsoft Edge’s undocumented Read Aloud
websocket (`wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1`)
with a `Sec-MS-GEC` token — the same protocol as current Python `edge-tts`.
No Azure Speech subscription. Output is MP3. Voice id is `en-US-AndrewNeural`
(Andrew) or `en-US-AvaNeural` (Ava). Handshake must pin Chromium
full `143.0.3650.75` → `Sec-MS-GEC-Version=1-143.0.3650.75` (`.96` hangs with
no `turn.end`), query order `TrustedClientToken`, `ConnectionId` (lowercase
hex), `Sec-MS-GEC`, `Sec-MS-GEC-Version`, and Cookie `muid=<32 hex uppercase>;`.
Node `ws` delivers text frames as `Buffer` with `isBinary=false` — classify
those as text so `Path:turn.end` ends the turn. Treating them as audio drops
the terminator and hangs `/api/tts/preview` until the 30s isolate timeout.
After the handshake, 25s with no frame (`EDGE_INACTIVITY_MS`) closes the
socket and throws retryable `Edge TTS stalled`. A total cap
(`edgeStreamBudgetMs`, 45s–5min, about four times speech at 15 characters a
second; a 4,000-character section lands on the 5 minute ceiling) does the
same when frames keep arriving forever. The error is pushed before `close`,
so a synchronous `turn.end` from that close cannot accept a partial take.

**Section chunking (`synthesizeEdgeTts`):** whole-book sections are split
into ~1,000–1,500-character chunks at paragraph (then sentence, then
whitespace) boundaries before synthesis (`splitEdgeText`; `chunks.join("")`
reproduces the trimmed input). Up to `EDGE_CHUNK_CONCURRENCY` (4) chunk
sockets per section speak in parallel under a shared `edgeSocketSlot()` gate
(`TTS_EDGE_SOCKET_CONCURRENCY`, default 32, max 64). Each chunk has its
own inactivity clock (22s) and total cap (`edgeChunkBudgetMs`, 45s–240s), and
up to 3 attempts with ≤2s backoff — a stalled or failed chunk re-speaks only
itself, not the section. Turn MP3s are concatenated in claim order; each
turn's leading ID3v2 tag (and any Xing header inside it) is stripped except
the first (`edgeId3TagLength`), so the joined file has one header and no
metadata frame mid-stream. The streaming path (`streamEdgeTts`) still
emits one provider stream and is unchanged.

**Reliability / ToS:** Microsoft can change headers, rate-limit, or shut the
consumer endpoint down. This is not a contractual API. If synthesis starts
failing with handshake 403s or a hang, update `Sec-MS-GEC` / Chromium full
version in `edge-tts.ts` to match current `edge-tts` (`constants.py`) or
replace the adapter with paid Azure Speech.

### `src/lib/tts/browser-speech.ts`

The picker plays a committed recording of `PREVIEW_TEXT` for the listed stock
voices (`public/voice-previews/<id>.mp3`: `ava`, `libby`, `arthur`, `sowell`,
and Drew's sample when it is committed). The page preloads the slim ids plus
Walter. `POST /api/tts/preview` returns those bytes. A request that names
Andrew (`standard`) or Echomancer Andrew (`echomancer-andrew`) is served
Drew's sample and does not call Paradee or Edge. `standard.mp3`,
`ryan.mp3`, and `echomancer-andrew.mp3` stay on disk and are not listed.
A missing file falls through to browser speech, then live synthesis.
While Ava and Libby are listed, their cards play `ava.mp3` and `libby.mp3`. Once Esther is configured, a preview request that names either plays `heart.mp3`. Randolph's old id plays Drew's. Fish clones
still use `GET /api/tts/live`.

### `src/lib/tts/providers/openrouter.ts`

| Function | Role |
|----------|------|
| `listOpenRouterSpeechModels()` | `GET /models?output_modalities=speech`, ~10 min cache |
| `synthesizeOpenRouter` | POST `/audio/speech`; Gemini → PCM; others → MP3; `instructions` **only** for `openai/` models |
| `streamOpenRouter` | Same endpoint, streamed body |

**Do not** send a separate OpenRouter `prompt` for Gemini — empty PCM incident.

### Direct fallbacks

- `gemini.ts` — Google `generateContent`, L16 PCM → WAV wrap
- Google Cloud TTS is removed. Stored Randolph audio stays on the job and is not rewritten.
- `grok.ts` — xAI TTS, MP3 stream

### Types — `src/lib/tts/types.ts`

`CatalogVoice`, `SynthesizeInput/Result`, `TtsProviderAdapter`, `JobSegment`,
`PriceEstimate`, `JobKind`, `StockProvider` (values: `google`, `grok`, `gemini`,
`openrouter`, `fish`, `edge`, `paradee`, `sowell`, `drew`, `arthur`, `heart`;
`google` is refused as retired so only stored Randolph audio plays).

### The clone GPU engine (`modal/`)

OmniVoice is `modal/omnivoice_worker.py`, `modal/omnivoice_delivery.py`,
`modal/omnivoice_kernels.py`, and `modal/omnivoice_contract.py`
(`echomancer-omnivoice`). `load()` snapshots the model plus the
`scipy.signal`, `torchaudio`, and prompt-preprocess imports, and keeps the
tiny warmup waveform. After a GPU snapshot restore, `open_after_restore()`
touches CUDA, generates the same `"Hello."` phrase twice, and delivers that
take at `model.sampling_rate`. The CPU-snapshot rollback skips that restore
pass because `_move_to_gpu()` already ran `_warmup_graphs()`. `{warm:true}`
still returns immediately. The pace call stores the clip prompt in
`PromptLru` under the same key `_render` reads. The container pause-caps raw PCM (internal gaps at −40 dB, edges at −55 dB
with a 50 ms lead and a 200 ms release) and fast-encodes
one delivery MP3, returning `premastered`, `pauses_capped`, recipe
`omnivoice-fp16-step16-trim-p15-25j0.1-t-edge55`, and `edge_trim: "edge55"`.
A pause-capped take whose recipe and edge-trim marker both miss that name is refused, and the audio is not stored. The image
installs `scipy` so K-weighting runs in C `sosfilt`; when scipy is absent,
one fused Python biquad pass matches that filter. The image build reads the
installed transformers hub-kernel mapping and bakes the activation, rotary,
and liger-kernels revisions that mapping names, limited to the x86_64 Linux
and `torch-cuda` builds, so `HF_HUB_OFFLINE=1` cannot miss a bumped version (#486, #487).
`load()` also imports the prompt-preprocess and delivery modules and keeps the
tiny warmup clip; `open_after_restore()` touches CUDA and generates the
`"Hello."` phrase twice so restored pages are warm before the first real call
(#491, #492). The direct Fish
API speaks a clone when that endpoint is unset, or when the book is pinned
to `fish`. A stored `modal` pin fails an unfinished book unless every section
still has stored audio, in which case it remasters and assembles.

---

## 15. Audio formats & silence guards

### `src/lib/tts/pcm-wav.ts`

- Detect raw PCM; parse `rate=` from content type
- `pcmToWav` / `ensureBrowserPlayable`
- `sniffAudioContentType` via magic bytes
- `stripWavHeader` for concatenation

### `src/lib/tts/clone-sample-audio.ts`

CPU-only WAV PCM cleanup after the sample is read from storage (not from the
request body). **No ffmpeg / ffmpeg.wasm** (bundle size + Hobby 60s + must not
sit on the Vercel hot path).

| Export | Role |
|--------|------|
| `parseWavPcm` | 16-bit PCM WAV only; else `null` |
| `highPassPcm` | 2nd-order high-pass (~80 Hz) rumble cut |
| `cleanupCloneSample` | WAV → mono PCM → 80 Hz high-pass → re-wrap WAV. No gate, no denoise. **mp3/m4a/ogg/webm passthrough** |

Fish `enhance_audio_quality` is always on. The browser trims silence and sets about −20 LUFS before upload. This pass is only the 80 Hz high-pass.
into the clone. Browser-side trim/transcode can come later.

### `src/lib/tts/clone-sample-quality.ts`

Hard bar on clone samples so phone-in-a-room refs are rejected **before**
Fish `POST /model`. Cleaning tools (Adobe / Resemble / DeepFilterNet) do not
rescue baked-in echo — the UI tells people to re-record.

| Export | Role |
|--------|------|
| `evaluateCloneSampleQuality(metrics)` | Pure decision. Inject precomputed metrics in tests (Sep 2026 calibration: phone 2.4s / cleaned 1.2s fail; Wolfe 0.62s / studio2 0.43s pass). **SNR is never a hard fail.** |
| `CLONE_SAMPLE_QUALITY_THRESHOLDS` | 10–180s; `clip_frac > 0.001`; `speech_frac < 0.25`; speech level outside −45…−8 dB; `rt60 > 0.95` fail / `> 0.75` warn; `reverb_proxy > 0.40` and RT60 unknown or `> 0.75` → `echo_in_speech` |
| `measureCloneSamplePcm` | Frame RMS, clip fraction, decay-fit RT60, late/early reverb proxy |
| `analyzeCloneSampleBuffer` | `clone-sample-quality-analyze.ts` — 16-bit WAV only (server). Compressed → `null` (browser Web Audio checks those) |
| `prepareCloneSampleFile` | `clone-sample-quality-browser.ts` — client `AudioContext.decodeAudioData` → same decision module |

JSON: `{ ok, verdict: pass\|warn\|fail, headline, primary_message, user_action, fails[], warns[], metrics }`. Fail headline: “Too much echo to clone.” Primary action: record again; cleaning won’t help. Warn still creates the clone. The browser “Muffled or noisy” warning (`energy_hz_95` / speech-background gap) is gone: it fired on clean clips and did not predict a worse clone.

### `src/lib/tts/reference-quality/`

Worker-side gate on the uploaded sample, before Fish. Thresholds live in `config.ts` and are calibrated against real Fish S2 output (`docs/clone-quality-gate.md`). Do not retune them from reference metrics alone.

| Piece | Role |
|-------|------|
| `POST /reference-quality` | Worker route. Bearer `WORKER_SECRET`. Body `{ uploadId, samplePath, remasterFailing? }`. Scores the stored sample (~1.2 s). |
| `evaluateReferenceQuality` | DNSMOS SIG below 2.0 → echo. Speech energy 4–8 kHz vs 0.3–4 kHz below −45 dB (and at least 4 s of speech) → phone band. Min likeness between 4 s windows below 0.55 → two voices. Pitch spread under 2.0 semitones is a logged soft note only. |
| `requestReferenceCheck` | Vercel asks the worker. Returns null (clone proceeds) when `REFERENCE_QUALITY_GATE=0`, the worker or models are missing, or the call fails. |
| UI | 409 `SAMPLE_RISKY` keeps the upload pending. Amber notice: “This clip may not clone well.” / “Try a cleaner clip.” / one issue line. Actions: “Choose another clip” (copper underline) / “Continue anyway” (`acceptQualityRisk`). |
| Remaster | Only after Continue anyway, and only for echo. One DeepFilterNet pass (~8.5 s). Kept when remastered SIG ≥ 2.5 and higher than the original. |
| Runtime | `onnxruntime-node` is **not** a `package.json` dependency. `scripts/install-reference-quality.sh` (also called from `install-oracle.sh`) installs it into `.reference-quality-ort` and `deep-filter` at `/usr/local/bin`. Models: `models/reference-quality/`. Root runs the script without `sudo`. |

### `src/lib/tts/audio-guard.ts`

| Export | Role |
|--------|------|
| `isEmptyOrSilentAudio(buf)` | Too short, empty WAV data chunk, all-zero payload, tiny MP3 stub, or HTML/JSON error body |
| `isEmptyOrSilentStreamPayload(bytes, sawNonZero)` | Stream equivalent |
| `hasNonZeroByte` | Live stream early-exit from buffering |

Applied on **preview**, **take-home sections**, **stream windows**. Silence is
never stored as a successful segment and never advances the stream cursor.

### Clone squeak guard

Off unless `TTS_SQUEAK_CHECK=1`. Joel labelled 20 excerpts from real Fish
jobs: none had a squeak, including the 10 the spectral detector flagged
(0/10 true positives). The notch was cutting normal speech, so the worker
does not detect or repair. With the flag, `squeak-guard.ts` still finds a
short isolated tone and `section-squeak-guard.ts` notches those milliseconds.
`TTS_SQUEAK_REGENERATE=1` restores the old whole-section retake.

### Split / window size

| Module | Role |
|--------|------|
| `speakable-text.ts` → `toSpeakableText` | Strip unspeakable tokens + academic cover; restore headings / paragraph breaks |
| `normalize-speakable.ts` → `normalizeSpeakableText` | Footnotes, editorial brackets, ALL-CAPS titles; lone Roman lines become `Chapter II` headings; square brackets kept in the frozen speakable; Fish synthesis turns them into parentheses |
| `narration-script.ts` → `toFishNarrationScript` | Fish `[break]` / `[long-break]` IR at synth time (Fish / Edge) |
| `narration-script.ts` | Light Fish-only emotions (Live); no book-level seminar prefix |
| `fish-s2-cues.ts` | Official S2 allowlist + sanitize / no-rewrite gate + length-scaled cap |
| `ssml-pauses.ts` → `fishPausesToEdgeProsodyText` | Map Fish pause tags to Edge-safe `…` / paragraph breaths (no `<break>`; Edge 1007) |
| `narration-script.ts` → `decideLongSentenceCommaBreak` | At most one mid-comma breath on sentences longer than 220 chars |
| `split-text.ts` → `packSpeakableSections` | Chapter-aware paragraph packer; page-number lines are layout, not speech boundaries. When the upload's `chapters.json` matches at least half its entries against the paragraphs (searching ahead past missing ones), those paragraphs — and only those — are the chapter markers and the stored display title replaces the source line; below half, heading detection runs as before. A heading closes the open section only once it holds about 1,500 characters (`MIN_SECTION_CHARS`); a shorter chapter stays inside the section as `chapterMarks`, timed from its character offset and then from the measured section duration at finalize. The first section targets about 1,500 characters (`FIRST_SECTION_CHARS`) for every provider except Kokoro and stops at a sentence end; it does not cut a word. Live Stream packs with `skipFrontMatter: false` so `stream_cursor` stays an offset into the unstripped text. Title-page scraps, ISBN, edition, copyright, Library of Congress, and publisher lines, and one- or two-word or mid-phrase fragments, are dropped before that list. A leading copyright page is left out of the narration unless `TTS_SKIP_FRONT_MATTER=0`. Headings are main's outline. A line is removed only as a contents run (three or more short headings, reset at Book or Part, and only when a later same number has a real body), a dense Contents block (five or more bare labels with no text between entries, dropped whole with its book lines; the table's last row goes too when it continues the numbering into the first body paragraph), a short Notes copy of the same number and title, a numbered intro sentence that also has a later real chapter of that number, a short bare label inside an Index (the Index state ends at long prose or a real chapter), or a running head whose repeat is within about a page and has almost no body. A restart with a real body is kept. A same-line "Chapter 3 shows…" stays prose. A single index letter is not a roman chapter. |
| `deterministic-clean.ts` | The only whole-book clean, and it makes no model call. It drops sequential page numbers, Gutenberg boilerplate, and an exact running header of at most 60 characters that sits directly above or below a page number on at least five pages, then normalizes numbers and abbreviations, leaving chapter headings as written. Digits are not stripped. PDF page numbers and running heads are also removed at extract time from pdf.js positions (`pdf-furniture.ts`). A repeated edge line is furniture when its y is outside the document-typical body block, measured from the modal line spacing rather than a median that includes stanza breaks. Blank pages do not set that edge, and tops that jitter by a few points still cluster. A line inside that block stays, including one extra line on a longer page. A page number that shares the page-index offset is dropped even when it sits on the last body line. An every-other-page head is not treated as a spaced chapter title. An OCR variant in a frequent head group is dropped with it. Font size keeps a line only when it is an outlier beside the other copies. Bare and numbered chapter, lecture, and letter headings stay unless that exact line repeats. A page number whose offset agrees across pages is dropped even when its box is taller than that page's body. The pass keeps only the top and bottom lines of each page. EPUB landmark hrefs resolve to a full path and match exactly; `#fragment` alone is ignored; cover and nav are never restored as a fallback. Nested typed sections, including `imprint`, are removed. A self-closing tag does not open a nest, and an unclosed drop keeps the rest of the file. A scanned PDF with no text layer is not parsed a second time. There is no chunking, no retry, and no fallback model: the clean is a pure function of the text. Freeze calls `deterministicCleanText(rawText, protectLines)` with the outline `match` lines. The 24.8 s wait that preceded `sections.json` on `job 252d55ad` cannot come back; there is no cleanup record and no pass any tick can requeue. A `listen-cleaned.txt` or `listen-prep.json` an older deploy stored is inert. |
| `frozen-script.ts` | First take-home claim writes `speakable.txt`, packs the first 8 sections, and returns so those sections can start. The rest of the pack finishes in the background, and `sections.json` is stored only for that full pack. `playback-chapters.json` is anchored afterwards on a worker thread, with a yielding fold if that worker cannot start. A later tick or finalize runs that walk again when the file is missing and this process has none in flight. Finalize waits for it. The upload's `chapters.json` is the chapter source of truth: its `match` lines are passed to `deterministicCleanText` as protect lines (a protected heading is never dropped or replaced), and the outline supplies the chapter markers at pack time. A heading closes a section only after about 1,500 characters, and section 0 stays near 1,500 characters for every provider except Kokoro, including even-pack. The clean is deterministic, so freeze waits for nothing and no cleaned file is read. Then pack for Fish / Edge. Fish synthesis text has no square-bracket cues. Fish / clone even-packs to fan-out; later ticks never re-split or re-clean |
| `section-size.ts` | Hosted Fish target **8000** / hard max **9200**; Edge uses its catalog character ceiling (4,000 for Standard). Other engine defaults are OpenAI 4,000, Gemini 2,800 (3,000 for a matching model slug), MiniMax / ElevenLabs / Edge fallback / unknown 2,000, Zonos 350, Kokoro 800, and Grok 8,000; a catalog limit takes precedence. Non-Fish engines no longer receive overflow slack past their resolved limit. Take-home passes that hard ceiling into frozen packing; Live Listen also passes the engine ceiling into its actual window pack calls. Oversized prose splits at hard punctuation first, then soft punctuation, then a space, then a Unicode-safe hard cut. Abbreviations and numeric punctuation are protected; tiny pieces merge with a neighbor only when the result fits the hard ceiling. `STREAM_WINDOW_CHARS = 480` for Live Listen; Whole-book Fish even-packs later sections to fan-out (`evenTakehomeTargetChars`). Section 0 targets about 1,500 characters (`FIRST_SECTION_CHARS`) for every provider except Kokoro, whose opening is 400 characters. A heading does not close a section before about 1,500 characters |

---

## 16. Jobs API — create & list

### Book titles — `src/lib/book-title.ts`

A title the person did not type comes from the uploaded file's name, so it
arrives as a file name (`the_hobbit_-_tolkien.pdf`). One helper cleans it:

- `bookTitleFromFileName(name)` — drops the document extension and any path,
  turns `_` runs into spaces and repeated dashes into ` - `, splits a slug's
  glued hyphens when it has no capitals (`the-hobbit` → `The Hobbit`) while
  keeping a real one (`Spider-Man`, `Catch-22`), and title-cases a name with
  no capitals at all (`PRIDE_AND_PREJUDICE` → `Pride and Prejudice`, Roman
  numerals and initialisms kept). Text with no readable words becomes
  `Untitled`. A typed title only gets trimmed.
- `normalizeStoredBookTitle` is the read-time rule. A title with no
  underscore and no extension is a title a person typed and is returned
  verbatim; anything else is repaired. `serializeJob` applies it, so an older
  row heals in the library, player, download, and Media Session without a
  write.
- `bookTitleHeadingClass(title)` is the player heading's size step: display
  size for a short title, down to `text-xl` for a 120-character one, so a long
  title wraps inside a phone screen instead of running off it.

`POST /api/jobs`, the rename `PATCH`, the upload view, and the voice step all
use the same helper, so the stored `jobs.book_title` and every surface agree.

### Validation — `src/lib/validation.ts`

- `uploadStoragePathSchema`: exact `pdfs/<uuid>/content.txt`
- `createJobSchema`: `mode: stock`, `jobKind`, path, optional voice fields,
  `charCount` (ignored; size comes from the upload), `parentJobId`; `bookTitle` runs through
  `bookTitleFromFileName` before the 1–200 character check

### `POST /api/jobs` — `src/app/api/jobs/route.ts`

**Enqueue only — never synthesizes.**

1. Signed-in `user_*` required (401 `SIGN_IN_REQUIRED`). An anonymous cookie can upload and preview; it cannot create a book.
2. Rate limit fail-closed
3. Zod parse
4. `getOwnedUploadByPath` and the catalog lookup start together. A missing upload is still 404.
5. Resolve catalog / default voice; allowlist; HD gate (403)
6. Price and the monthly hour quota use the stored upload `char_count`. A client `charCount` is ignored. A take-home created while extract is still running stores 0; if the month is already full that create is refused before a `waiting` row exists. Once the text is known the worker rechecks the real length before synthesis.
7. Dedupe: ready take-home with same user + PDF + `catalog_voice_id`
8. Insert `queued` row with `tts_options` JSON (model, stylePrompt, …). A take-home create key is committed in the same batch.
9. Return ids + optional `stream_url`. The VM wake runs in `after()`, so the response does not wait on that POST.

### `GET /api/jobs`

Lists caller’s non-deleted jobs (empty if no session). If any take-home is not
ready → `nudgeStaleTakehomeJobs(1)` (lease sweep only when nudge budget is 0).
The list query selects library columns only: it does not read `segments_json`
or `stream_timeline_json`. Those blobs stay on `GET /api/jobs/[id]`.

### Serialization — `src/lib/jobs/serialize.ts`

Browser-safe job JSON: ETA/elapsed labels, `/api/storage/…` audio URL, stream
URL only for `job_kind === "stream"`. **Hides** `pdf_storage_path`,
`tts_options`, lease tokens. The library list omits parsed `segments` and
`stream_timeline`; the player detail route still returns both.

---

## 17. Job detail, cancel, retry, delete

### `GET /api/jobs/[id]`

`requireOwnedJob` → `nudgeStaleTakehomeJobIfNeeded` → reload → `serializeJob`.
The resume position is read beside that serialize. A `processing` poll does
not look up the upload; only `queued` and `waiting` take-homes can still be
waiting for text. The player polls every 350 ms until a section path exists
(`JOB_POLL_FIRST_AUDIO_MS`), then 2 s after a change and ×1.5 up to 20 s while
nothing changes; a failed poll backs off. `live.m3u8` is fetched only after
section 0 has a path, or when a live session is already attached.

A finished book's `chapters` prefer the derived **chapter overlay** when a
valid `chapter-overlay.json` exists, has at least two chapters, and keeps the
stored headings (`overlayConsistentWithStored`); otherwise the route reads
`playback-chapters.json` and fills missing `startSeconds` from
`section-starts.json` or the book duration. A ready book is never served
fraction-only chapters.
`overlayPlaybackChapters` uses a 5-minute positive / 30 s negative per-job
cache so polls do not pay a storage GET. `PATCH retry` clears the stored
overlay (`clearChapterOverlay`). Finalize clears a stale overlay; the worker
writes the new one after concat returns.

### `GET /api/jobs/[id]/transcript/timing` — anchored read-along timings

Signed-in owner only (`requireOwnedJob`). `?section=<n>` (non-negative
integer) → **400** when malformed, **404** for a stream job or when
`WORKER_URL`/`WORKER_SECRET` are unset. It forwards `{ jobId, index }` to the
take-home worker's secret-gated `POST /transcript-timing` with a 5 s abort and
returns `200` `{ durationSeconds, cues: [{ start, seconds }] }`,
`202` pending, `404` unavailable, or `503`; every response is
`Cache-Control: private, no-store`. The browser only asks for the section
playing and one ahead (`useTranscriptTiming`), retries `202/429/503` with
backoff up to 12 attempts, and bounds session memory at 128 entries.

The worker (`src/worker/transcript-timing.ts`) only accepts a `ready` segment
whose stored path is `audiobooks/<jobId>/sections/NNNN.<mp3|wav|pcm|m4a|ogg|opus>`
and at most 24 MiB, and a non-empty frozen section text (readable after
`stripFishS2Cues`). Cache key is
`audiobooks/<jobId>/transcript-timing/v1-<index>-<sha256(path + etag + readable)>.json`;
the audio object's version is re-checked before and after download. One
alignment runs at a time with up to 4 queued jobs; a failure logs
`[transcript-timing] alignment failed` and holds a 30 s cooldown. Work runs
only when local Whisper is available (`localWhisperAvailable`); it calls
`transcribeWithLocalWhisper(audio, env, 120_000, { words: true })`, which
runs `scripts/whisper-qa.py --words` (word timestamps on, single CPU thread,
`os.nice(10)`), then `alignTranscriptSentences` (`src/lib/tts/stt/transcript-timing.ts`)
anchors only sentences whose first token is an unambiguous exact match in an
ordered edit-distance alignment (≤ 40 % cost, ≤ 1,600 tokens, increasing
onsets). A miss leaves the transcript on estimated timing.

### `POST /api/jobs/[id]/cancel`

The Stop button. Owned; 400 if already `ready`/`failed`; calls
`stopBookRemotely(id, "cancelled")` first (refuse new remote calls, ask the
worker to drain held ones, §28), then sets `cancelled` and clears lease
fields so a mid-wave worker cannot keep writing.

### `PATCH /api/jobs/[id]` `{ action: "retry" }`

Signed-in owner only. Only `failed` → quota recheck from the stored size →
keep ready segments, set `next_section_index` to the lowest unready index,
clear error/lease and the TTFA markers (`upload_ready_at`, `first_claim_at`,
`first_synth_done_at`, `first_section_published_at`, `download_ready_at`) →
clear any stored derived chapter overlay → `queued` → `enqueueTakehomeAdvance`.

### `PATCH /api/jobs/[id]` `{ action: "rename", bookTitle }`

Owned (404 otherwise). Collapses whitespace, trims, runs
`normalizeStoredBookTitle` (a rename that arrives as a raw file name is
cleaned; a typed title keeps its own casing), requires 1–200 chars, and writes
`jobs.book_title`. The library lists each book as a row, without
a card. The library and the player keep the pencil hidden until a right-click
on the title. A cloned voice name selects that voice; a right-click on the
name shows the same pencil. The download filename follows the new title.

### `DELETE /api/jobs/[id]`

Owned, including a row this user already soft-deleted (a retry returns 200 and
purges again; another session is 404). `GET` / `PATCH` still use the
non-deleted lookup. `softDeleteJob` sets `deleted_at`, clears the lease,
cancels a still-running book, cancels that job's queued CPU tasks, and
releases the take-home create key. `stopBookRemotely(id, "deleted")` runs
before any object is removed. `scheduleDeletedJobPurge`
(`src/lib/jobs/delete-owned-job.ts`) re-reads the row and, only when that
`user_id` still has `deleted_at` set, lists `audiobooks/<jobId>/` (token id,
trailing slash) and deletes those keys with R2 `DeleteObjects` in batches of
1,000. Every batch is sent; a partial error throws once without the key, and
the same `after()` pass lists again (up to four passes). `after()` keeps the
JSON inside the route's 60s `maxDuration`. A list is paginated; a repeated
continuation token stops it. Keys outside the prefix are dropped.
`pdfs/<uploadId>/` (trailing slash) and the uploads row go only when no
live job uses that folder and the uploads row is this user's or has no
owner. Paths remembered in `segments_json` are not deleted on their own.
`ownsStoragePath` treats a soft-deleted book as not owned, so playback is
404 while the objects still exist. `softDeleteJob` and
`mergeAnonymousOwnership` also increment `playback_nonce`, so a grant
signed before that write fails the storage check immediately. Lease writes, heartbeats, and
`releaseLease` require `deleted_at IS NULL`, so a tick cannot put the row
back in the queue. `commitSectionAudio` and concat skip the upload when the
book is already closed, and delete an object that landed after the close.
The worker tick purges `audiobooks/<jobId>/` again when it sees `deleted_at`.
That last part runs on the VM worker, which has to be restarted; the Modal
CPU image is a separate deploy and is not the default.

### `GET /api/jobs/[id]/markup`

Allowlisted operator only. Production stays off until `ECHO_OPERATOR_TOOLS=1`
(on automatically outside production). Prefer `ECHO_OPERATOR_USER_IDS`
(comma-separated `user_*` ids, never the Google subject).
`ECHO_OPERATOR_EMAILS` matches `users.email` only when `email_verified` is 1
(Google `email_verified` at sign-in). An empty allowlist qualifies nobody.
Lookup errors deny. Owning the job does not qualify. An allowlisted operator
can read **any** non-deleted job. The JSON is `toPublicFishMarkup`: job id,
title, voice, dates, and the frozen text. It does not include the owner's
email, name, or user id. Everyone else, and the flag-off case, get **404**
`Job not found`. Loads `audiobooks/<jobId>/speakable.txt` and `sections.json`
via `loadFrozenScript`. Does **not** re-tag or rebuild. JSON: frozen
`speakable`, per-section `storedText`, and for `tts_provider = fish` the exact
Fish `text` field (`fishText`, same `narrationScriptForSynthesis` call as
take-home synthesis). `?section=N` selects one window. `?format=text` on a
single section is that string alone. `MARKUP_NOT_FROZEN` when the first claim
has not written the freeze yet (operator only). Page:
`/dashboard/player/[id]/markup`. A quiet “Markup” link is rendered under the
player only for the allowlisted operator.

### `POST /api/jobs/[id]/takehome`

Signed-in owner of the stream parent → quota check from the stored upload size
→ spawn child take-home with same voice/text/`parent_job_id`
→ `enqueueTakehomeAdvance`.

---

## 18. Live stream path

### `GET /api/jobs/[id]/stream` — `src/app/api/jobs/[id]/stream/route.ts`

Ownership + rate limit → `createStreamAudioIterator` → `ReadableStream` to
client. Maps domain errors to 404 / 402 (`STREAM_BUDGET`) / 409 / 500 with
`userFriendlyError`.

### `src/lib/tts/stream-session.ts` — `createStreamAudioIterator`

1. Load job; must be `job_kind === "stream"`
2. Resolve voice + provider; load book text
3. Remaining budget = `stream_max_chars - stream_chars_used`
4. Slice from `stream_cursor`; split into ~480-char windows
5. **Claim** single reader: `status = processing` (allow reclaim if stale > 330s)
6. For each window (≤2 attempts):
   - Attempt 0: Gemini directed input if supported; style prompt only if steerable
   - Buffer until audible (or known silent) — then pass through for TTFA
   - PCM: emit one WAV header before first audio bytes
   - Silent → retry undirected; still silent → **throw, do not advance cursor**
   - Audible → update `stream_cursor`, `stream_chars_used`, `progress`
7. Finish: `ready` if book/budget done else `queued`; abort parks as `queued`

**Invariant:** cursor advances only after audible bytes.

---

## 19. Take-home worker (always-on VM + index-stable fan-out)

**Production Whole-book host:** an always-on Ubuntu VPS running pm2.

| | |
|--|--|
| Process | Node + pm2 `echomancer-takehome` (`src/worker/takehome-server.ts`) |
| Bind | **`127.0.0.1:8788` only** (pm2 sets `WORKER_HOST`). Never publish 8788. |
| TLS | **Caddy on the VM** terminates HTTPS for `worker.echomancer.xyz` → loopback 8788 (hostname and DNS rows as documented in `WORKER.md`; operator-reported) |
| DNS | A record on **Vercel** (apex `echomancer.xyz` uses Vercel nameservers). Not a Cloudflare zone. |
| Vercel | `WORKER_URL=https://worker.echomancer.xyz` + `WORKER_SECRET` (HTTPS only) |
| Concurrency | `effectiveOrchestratorConcurrency` (`src/worker/concurrency.ts`): local CPU (default) runs one book unless `WORKER_LOCAL_MULTIBOOK=1`; with `CPU_RUNNER=modal` it is `ORCH_CONCURRENCY` (default 64, not clamped) unless `WORKER_CONCURRENCY` is set |
| TTS | Orchestrates Kokoro (`echomancer-sowell`, optional L4 `echomancer-kokoro-gpu`), OmniVoice, Fish, and legacy Edge/Paradee rows; CPU tasks run locally or on `echomancer-cpu` (`CPU_RUNNER`). Does **not** run a GPU and does **not** call Google Cloud TTS. |
| Routes | `src/worker/takehome-http.ts`: open `GET /health` (and `/`), `GET /ready`; secret-gated (`authorizeWorkerRequest`: `WORKER_SECRET`, Bearer or `x-worker-secret`) `POST /jobs`, `/extract`, `/transcript-timing`, `/clone-reference-prep`, `/clone-prewarm`, `/drain`, `/clone-preview`, `/capacity-warm`, `/omnivoice-warm`, `/omnivoice-warm-stop`, `/omnivoice-warm-status`, `/kokoro-warm`, `/kokoro-warm-stop`, `/kokoro-warm-status`, `/clips/wake`, `/studio-remaster`, `/studio-export`, `/reference-quality`. `src/worker/takehome-server.ts` also proxies `POST /paradee/synthesize` for stored Echomancer Andrew books. |

The Next.js app on Vercel only enqueues. Live Listen / Live Stream stay on
Vercel. Document extract runs here in a child process (`POST /extract`);
Cloudflare is the fallback when this process is unreachable or unhealthy.
Runbook: `WORKER.md`. Docker Compose is an optional appendix.

`trycloudflare.com` quick tunnels are **not** production `WORKER_URL`.

### VM worker — `src/worker/`

| Piece | Role |
|-------|------|
| `takehome-server.ts` | Node HTTP on `WORKER_PORT` (default 8788). Production bind `WORKER_HOST=127.0.0.1`. `GET /health`, `GET /ready`, `POST /jobs`, `POST /extract`. Drain interval. |
| `takehome-loop.ts` | Per-`jobId` inflight set + `WORKER_CONCURRENCY` (default **1**). Calls `runTakehomeUntilSettled`. |
| `takehome-http.ts` / `auth.ts` | Bearer `WORKER_SECRET` (or `INTERNAL_JOB_SECRET`). |
| `transcript-timing.ts` | On-demand Whisper word timestamps for the read-along: one alignment at a time (queue ≤ 4), cached in R2, 30 s retry cooldown. Wired from `takehome-server.ts` into `routeTakehomeWorkerRequest`. |

Turso is the queue. No Redis / BullMQ. Cancel and leases are the existing
`jobs` row fields. Runbook: `WORKER.md` (VPS + pm2 + Caddy).

### Dispatch — `src/lib/jobs/takehome-dispatch.ts`

| When | Where the wake-up goes |
|------|------------------------|
| `WORKER_URL` + secret set (**production**) | `POST $WORKER_URL/jobs` `{ jobId }` (`takehome-worker-client.ts`) → Caddy → `127.0.0.1:8788` |
| Worker POST fails | Logged. The job stays `queued` for the VM drain loop |

Dispatch from Vercel (then 200 immediately): `POST /api/jobs` (takehome),
`POST /api/jobs/[id]/takehome`, `PATCH` retry.

Missing `WORKER_URL` in production:
`POST /api/jobs` takehome returns **503** `TAKEHOME_NOT_CONFIGURED`
**before insert**. After a job row exists, dispatch failures are logged and
the job stays `queued` for the VM drain loop (still HTTP 200). The VM
runtime must have Turso, R2, `INTERNAL_JOB_SECRET` / `WORKER_SECRET`
(`src/lib/jobs/worker-secrets.ts`). The Fish key is needed only when that
voice is used.

`TTS_POLL_NUDGE_BUDGET_MS` code default is **0**, and production is reported
at 0. At 0, neither poll synthesizes. They are not the same write:

- `GET /api/jobs` (library) calls `nudgeStaleTakehomeJobs`, which always runs
  `releaseExpiredTakehomeLeases` when the page contains a take-home that is
  not `ready`, then returns without a wave.
- `GET /api/jobs/[id]` (player) calls `nudgeStaleTakehomeJobIfNeeded`, which
  returns immediately at budget 0 and does not sweep.

Lease reclaim for a live book belongs to the VM drain. A non-zero budget is
the old Hobby path that also synthesizes; do not turn it on in production.

### Machine auth — `src/lib/jobs/worker-auth.ts`

| Function | Secret | Header |
|----------|--------|--------|
| `authorizeInternalWorker` | `INTERNAL_JOB_SECRET` | `x-internal-secret` |
| `authorizeCron` | `CRON_SECRET` Bearer **or** internal secret | |

Vercel `/process` and `/cron/process-jobs` remain operator fallbacks.

**No HTTP self-chaining** (caused Vercel 508). Continuation = lease + index cursor.

### Index invariant

The book is split **once**. On first take-home claim, `frozen-script.ts`
writes `audiobooks/<jobId>/speakable.txt` and `sections.json` on R2.
Edge, Fish, Paradee, and clone jobs freeze the cleaned speakable, then
`packSpeakableSections` (chapter heading > paragraph > sentence; page-number
lines are layout, not speech boundaries). Later ticks load that pack and
never re-split. A stored Randolph (Google) or George job never reaches the
packer. `parkStoredGoogleJob` marks a finished file `ready` and stops an
unfinished one.

Hosted Fish windows target **~8000** characters (hard max **9200**). Fish
**even-packs** so parallel workers get similar slices: fewest waves that fit
under the hard max, then `ceil(chars / (waves × fanout))`, floored at
`FISH_EVEN_PACK_MIN_CHARS` (1500) and capped at `FISH_TARGET_CHARS` (8000).
A short tail after a full wave of 5 is folded into the previous section when
it is the same chapter and still under the hard max. Clone books do **not**
even-pack. `evenFanout` is set only for `providerId === "fish"` when the
voice is not an OmniVoice clone. An OmniVoice book packs at
`omnivoiceSectionChars`, with a shorter opening
(`OMNIVOICE_OPENING_SECTION_CHARS`, 300 characters, about one 15 s piece). Edge stays on catalog character limits and
`edgeGoogleTakehomeTargetChars` (`ceil(chars / 8)`, floor 1,500, cap the
catalog max). Section 0 is capped near 1,500 characters for Fish and Edge,
including even packing, so the first audio is about a minute (Live
Listen still uses ~480-character windows). Kokoro opens at 400 characters
and ramps section 1 to 550. An OmniVoice clone opens at 300 characters
(`OMNIVOICE_OPENING_SECTION_CHARS`) and ramps section 1 to 700
(`OMNIVOICE_SECOND_SECTION_CHARS`) so that solo render finishes inside
section 0's playback window; sections 2+ pack at `omnivoiceSectionChars`.
Later sections stay near the even target on the Fish path.
A chapter heading does not close a section until the open one holds about
1,500 characters; a shorter heading is a `chapterMarks` offset inside the
section, and finalize times it from that offset. A leading copyright,
ISBN, or Library of Congress page is left out of Whole-book narration unless
`TTS_SKIP_FRONT_MATTER=0`. A rights-and-imprint paragraph ("All rights reserved.
Printed in…") is still a notice when it is long enough to look like prose.
Live Stream does not strip that page. Existing `sections.json` keeps its layout until
a new Make (or freeze deleted). Freeze logs
`evenFanout`, section count, target, `first`, and `max`. A mid-size book
shows a short `first` and a `max` near the target.

Work is claimed as a **set of indexes**. Each synthesis call is bound to one
index before the request and writes only `sections/NNNN.mp3` for that index.
`segments_json` is a map `{ index, path, status }` upserted by index — never
appended in completion order. `next_section_index` = lowest index not yet
claimed. Ready-count (progress / `current_section`) is a different number.
Concat walks `0..N-1`. A bad section is `retry`/`failed` for that index — it
does not `failJob` the whole book on the first miss. After the last index,
A failed section is claimed again immediately, lowest index first, ahead of later sections. The same-tick hole-retry pass only remains for retries the claim cap left behind. Assembly then requires **every** index
(`allIndexesReady`). A book with holes is published `failed`, not `ready`.
`error_message` is
`"${missing} of ${total} sections could not be narrated. Only ${done} … so it is not a complete audiobook. Retry to generate the rest."`
`PATCH` retry keeps every ready section and rewrites each `failed` segment to `retry` with `attempts` 0, so those holes are claimed again. A Kokoro runtime mismatch or an already-in-flight refusal does not write `failed`. The book waits 45s, queued, and the per-user slot is free. After 180s of that wait the book stops with a clear error and the finished sections stay. Retry starts the wait over.
`progress` stays under 100. `warning` is also set to
`"${holes} section(s) could not be narrated; the rest of the book is ready."`
That warning string is historical wording. The status is `failed`, so
library and download treat the book as unfinished. `download_url` is minted
only when `status === "ready"` (`src/lib/jobs/direct-download.ts`). Section
objects are not deleted.

The old rule accepted `mostIndexesReady` (more than half) or `doneCount > 0`.
That is how `job 75944dc9` shipped `ready` with 5 of 11 sections. Measured on
that job: wall clock about 32 s, because the allowance refused the pool
before any Modal request; the file that existed was about 510 s of audio
(about 8:30) against a source of about 1,069 s; the five successful sections
were byte-identical to older cached takes; the source text was about 17,021
characters and the refusal counted 17,022 requested against 492,425 already
used that day. The row was not rewritten by #247 or #248.

Auto-advance skips a missing section only when `job.status === "ready"`
(`nextIndexAfter` → `nextPlayableIndex` with `skipUnavailable`). A book this
code publishes as `failed` does not skip, so playback stops at the hole.
An older row that is already `ready` with a hole still skips, because its
status was not changed. While a book is `queued` or `processing`, order is
preserved and a section that is merely still rendering is not skipped.

The first take-home claim takes up to `min(fanout, TTS_SECTIONS_PER_TICK,
ceiling, remaining)` indexes starting at 0. Direct Fish uses the account
fan-out (4, or 5 when idle) and ceiling 5, so `TTS_SECTIONS_PER_TICK=8` does
not raise Fish past 5. An OmniVoice book claims one opening section at a
time, then a batch. Paradee uses `paradeeFanout()` (code default 3). Edge runs a
**rolling pool** instead of one batch per claim:
the tick's lanes claim the next claimable index (`nextClaimableIndex`, with
skips for in-memory claims) the moment a slot frees, so one stalled section
no longer parks the lanes behind it. Concurrency is
`TTS_EDGE_GOOGLE_SECTION_CONCURRENCY` (default 8, clamp 1–16). A 429 or 503
halves the in-flight count. With a tick
deadline the pool keeps claiming until the deadline (`shouldStop`); with no
deadline the per-tick claim budget stays at the provider fan-out so a
deadline-less worker cannot run away. Kokoro's pool width is
`sowellBookLanes()` (unset: the Contabo host in-flight cap on Modal; a
local server keeps its lane count, including when `KOKORO_RUNTIME` is
still `onnx`). The fair quota splits that cap among the
books running now. `SOWELL_BOOK_LANES` still lowers a Modal book to an
explicit value, clamped to the host cap. `TTS_SECTIONS_PER_TICK` does not size
it. The shared `kokoro` permit uses that host cap. Live width ramps from a
modest start and halves on a 429. A section store does not wait
for the live join. `extendLiveJoin` coalesces ready sections into one
copy-join of up to 16 files. `KOKORO_ISOLATE_IO` is off unless set to `1`. When it is on, `kokoroSkipsWorkerLiveJoin` skips that shared-worker rolling join for Kokoro books; section files still publish here and the end concat still runs. The default keeps the rolling join on the worker. Before the tick clears the lease,
`sealLiveJoinUploads` waits for a `full.mp3` PUT that has already started
and refuses one that has not, so the next claim cannot overwrite that
object. Joining ffmpeg is not part of that wait. If the rolling file does
not cover the book when the last section is stored, the worker supersedes
the queue and `materializeFullAudiobook` streams `full.mp3`. That decision
does not wait on the queue. A `#ECH-PARTS:section` playlist has no rolling
`live.mp3`; waiting for `syncLiveSectionPlaylist` or `awaitLiveJoin` there
is what left book `e06d56b9` on "Finishing" with no ffmpeg and no scratch
dir. The book is marked ready (`sectionsOnly`) before that flush. A rolling
flush that is still running is bounded by `LIVE_JOIN_AWAIT_MS` (default
20s). That wait returns a timeout sentinel. The tick then supersedes the
join and `sealLiveJoinUploads` finishes a `full.mp3` PUT that already
opened the gate before `materializeFullAudiobook` writes the same object.
`finalizeLiveJoin` opens that gate and checks `superseded` before its own
`full.mp3` upload, including after the chapter mux. When the reaper has already
cleared this process's lease, the take-home loop aborts the run and drops
the job from `inflight` so the row can be claimed again. Claims are in-memory. Finished sections share one coalesced
`segments_json` flush: a landed master is merged under that lock, so a
retry or failed row written during the playlist wait is not replaced, and
`next_section_index` only moves forward within the tick. That playlist wait
is bounded (`LIVE_PLAYLIST_WAIT_MS`, default 2s). The first section-0
publish copies the MP3 without a dest HEAD, and once this process has
written `live.m3u8` the first-audio gate trusts that write instead of
HEADing the playlist again. A local playlist rewrite writes a sibling
temp file and renames it over `live.m3u8`, so a reader never sees the
empty file `writeFile` leaves while it replaces the previous body.
Section 0 is listed as soon as its `live/0000.mp3` copy lands. The rest
of the unpublished contiguous prefix is copied onto immutable
`live/NNNN.mp3` keys with at most 16 copies or cold size HEADs in flight,
then the playlist is written once. A hole still
stops the prefix. The playlist object and the `/api/storage` response
both use `Cache-Control: no-store`. If `live.m3u8` is still
missing, section 0 is persisted as `mastering` with the stored playNow MP3
and no `rawPath`. The next tick promotes that row from the stored file,
repairs the playlist, and publishes section 0 `ready`. The flush exists
before the start-of-pass promotion, so a promoted section is stored before
a workspace-disabled master stops the book. A restarted worker
re-claims only the unfinished ones. Direct Fish keeps the batch barrier and uses `withFishSlot`.
An Edge 429
or 503 halves that in-flight cap for the rest of the process and the section
still uses the existing retry backoff. Each finished section is checked while
the rest of the wave continues. Kokoro CPU books and OmniVoice clone books do not
transcribe on the section path: no Whisper process, no whisper CPU task, and no transcript retry (OmniVoice queues its own
post-store QA in `src/lib/tts/omnivoice-qa.ts`). They retry one take on silence, on a duration more than 25% short of the calibrated
rate (a long take is kept), and (OmniVoice) on a truncated take. **Section 0 never runs transcript QA for any provider** (`skipsOpeningWhisperQa`: indexes 0 and 1 for `local`; index 0 for every provider — #516 kept it off the first-audio critical path; duration and silence checks still run). Edge and a Fish-pinned clone still
transcribe from index 2. Transcription for those engines defaults to self-hosted Whisper
(`TTS_QA_PROVIDER` unset or `local`, `scripts/whisper-qa.py`, `faster-whisper`
`base` int8 on CPU). `resolveSttProvider` maps an unrecognised value to
`local`, never to the paid endpoint. `TTS_QA_PROVIDER=deepgram` selects hosted
`deepgram/nova-3` through `OPENROUTER_API_KEY` (the old 5 s wall cap and the
DeepInfra price-route of `openai/whisper-large-v3-turbo` belong to that opt-in,
not to the default). `TTS_QA_PROVIDER=off` or `TTS_SECTION_QA_ENABLED=0` skips
the check. Local transcription is capped at `audioSeconds × 0.4` wall (10 s
floor, 180 s ceiling) via `TTS_QA_WHISPER_BUDGET_MS`. Duration is read from
the MP3 or WAV bytes in process. A repeated or missing run of 6+ words, word
error over 15%, or duration more than 25% off the calibrated rate regenerates
that section once, then splits at the nearest sentence and keeps the
lower-error take. A transcript error, or a wait past the cap, keeps the audio
and does not stop the book. When no transcriber can run, the worker logs the
reason once (`qa skipped: whisper sidecar missing` or
`qa skipped: deepgram needs OPENROUTER_API_KEY`) and finishes the book. The
old line `qa skipped: no provider` is not what the current selector logs.
An OmniVoice book never reaches this check. `/health` `concurrency` is the
orchestrator slot count (books in flight, `effectiveOrchestratorConcurrency`),
not this section fan-out.

### Parallel Fish

Starter account cap is **5** concurrent requests, shared with Live Listen /
Live Stream. Default take-home fan-out is **4**; **5** only when no live
request is in flight (`src/lib/tts/fish-slots.ts`). On **429**, honor
`Retry-After`. Never a sixth call. Model stays `s2.1-pro-free`. Whole-book
Fish **section 0** uses `latency: "balanced"` (TTFA); sections **1+** use
`latency: "normal"` (stable quality) with `chunk_length: 300`. Live stays
`balanced`. Direct Fish whenever `FISH_API_KEY` is set. Silence guard
(`isEmptyOrSilentAudio`) rejects empty/zero WAV; retry once without accent
direction, then fail that section.

Hash cache (`src/lib/tts/section-cache.ts`): sha256 of section text + voice +
model + latency + speed + chunk length + variant. The variant is
`takehomeCacheVariant` (`process-job.ts`). An OmniVoice clone uses
`omnivoiceCacheVariant`. A Fish clone uses `fish-plain-v1`, or
`fish-performance-v1` while `FISH_S2_PERFORMANCE` is on. The harness leaves the cache off unless `TTS_SECTION_CACHE=1`.
Production leaves it on. A retry of the same text, voice, latency, and recipe
hits. `normal` vs `balanced`, and two narration recipes, do not collide.
Existing cache objects were not deleted when the recipe id changed, so an
old key is simply a miss.

### `src/lib/tts/process-job.ts` — the heart

Env knobs (defaults):

| Env | Default | Meaning |
|-----|---------|---------|
| `TTS_LEASE_TTL_SECONDS` | 90 | Lease lifetime |
| `TTS_SECTIONS_PER_TICK` | 8 | Edge claim budget. Kokoro lanes ignore it. With a tick deadline the Edge pool keeps claiming until the deadline |
| `TTS_EDGE_GOOGLE_SECTION_CONCURRENCY` | 8 | Edge sections in flight. Clamp 1–16. Fish ignores it. Halves on 429/503. |
| `KOKORO_WORKER_INFLIGHT` | RAM/WAV budget | Caps in-flight Kokoro calls in this process. Modal `max_containers` stays unset. |
| `TTS_WORKER_WAVE_BUDGET_MS` | 240000 | Vercel fallback wave clock |
| `TTS_VM_WAVE_BUDGET_MS` | 900000 | Always-on VM wave clock |
| `TTS_TAKEHOME_FANOUT` | 4 or 5 | Fish/clone pin; else 4 if live in flight. Does not raise Edge. |
| `TTS_MAX_TICKS_PER_WAVE` | 40 | Safety cap |
| `TTS_CRON_JOBS_PER_RUN` | 3 | Fallback cron batch |
| `TTS_POLL_NUDGE_BUDGET_MS` | 0 | UI poll synth budget; `0` = read-only |
| `TTS_RETRY_BACKOFF_MS` | 1000 | Between section attempts |
| `TAKEHOME_MAX_INFLIGHT_PER_USER` | off | Live leases one user may hold. Unset or `0` is unlimited. A positive integer is enforced on claim, not only on the list |
| `TAKEHOME_GLOBAL_ACTIVE` | off | Cluster-wide live take-home leases. Unset or `0` is unlimited. Not a CPU or provider cap |
| `ORCH_CONCURRENCY` | 64 | Orchestrator slots when `CPU_RUNNER=modal` and `WORKER_CONCURRENCY` is unset. Not clamped |
| `CPU_DISPATCH_ACCEPT_MS` | 20000 | How long the orchestrator waits for the CPU HTTP accept. Not the task budget |
| `CPU_PLACEMENT_LEASE_S` | 180 | Lease written before the POST. A timeout keeps it. No second container until it expires without a heartbeat |
| `CPU_FUNCTION_TIMEOUT_S` | 900 | Master, whisper, extract child deadline |
| `CPU_CONCAT_TIMEOUT_S` | 3600 | Concat child deadline. The Modal function timeout is the max of this and the section budget |
| `CPU_YIELD_SEC` | 3 | How long a book waiting only on CPU stays off the drain |

| Function | Role |
|----------|------|
| `claimTakehomeLease(jobId)` | Atomic UPDATE to `processing` + new token **only if** no active lease. A successful claim also stamps `takehome_fairness.last_served_at` for that user |
| `heartbeatLease` | Extend expiry while holding token. After the wave deadline, renews while a section is inside its lifecycle cap (`shouldRenewTakehomeLease`): synth, retries, master, upload, segments write. Cap is every attempt budget plus `SECTION_MASTER_LEASE_MS` (3 min). Mastering narrows the window to that 3 min |
| `writeWithLease` | Progress UPDATE … AND token = ?; 0 rows → `LeaseLostError` |
| `releaseLease` | Clear token; set queued/failed |
| `releaseInFlightTakehomeLeases` | Shutdown: same UPDATE as `releaseLease` for tokens this process still holds, status `queued` |
| `processTakehomeTick` | Claim → heartbeat → `runClaimedTick` → cleanup |
| `runClaimedTick` | Load frozen `sections.json` (rebuild once if missing) → claim index set (a retry hole before any later section) → synth bound per index → one bad section is `retry`/`failed`, not an immediate `failJob` → assemble only when nothing is still claimable. Each contiguous mastered section is appended to `full.mp3` and to `live/NNNN.mp3` on the worker, using the book's `ttsOptions.crossfadeMs`. The published bytes are a prefix of the next join. The PUT is awaited, and aborted when the lease is gone, before the lease is released. When that file covers every section, finalize flushes the held tail, writes the EVENT playlist end, ID3 chapters, duration, and section timing, and skips the Modal concat. A book without that file still uses `materializeFullAudiobook`. Every index ready → `ready` at progress 100. Any hole → `failed`, progress under 100, audio kept |
| `synthesizeSection` | Fish script tags; cache lookup; section 0 `balanced`, later `normal` + `chunk_length` 300; 429 waits; reject silence. Each attempt passes `AbortSignal.timeout(sectionAttemptBudgetMs)`. Fish is ~10 chars/s plus 60s, and the signal is created after `withFishSlot` acquires the slot. Edge is `edgeSectionBudgetMs` (chunk waves plus `EDGE_SECTION_SLACK_MS`, no extra multiplier; inactivity 22s, per-chunk cap 45s–240s) |
| `runTakehomeWave` | Loop ticks until done/busy/error/budget/max ticks |
| `runTakehomeUntilSettled` | VM host: waves until terminal. After a wave, if another take-home is runnable, returns `yielded`. A book that is only waiting on CPU also returns `yielded` and sets `sched_not_before`, so the slot can run someone else. Local ffmpeg stays one slot. `CPU_RUNNER=modal` uses `ORCH_CONCURRENCY` (default 64, not clamped) when `WORKER_CONCURRENCY` is unset |
| `drainTakehomeQueue` | Fallback: release expired → list queued → waves |
| `listDrainableTakehomeJobs` | Queued + lease-expired processing, deduped. Users who have waited longer since their last claim come first; same-user ties stay `updated_at`. A user already at a positive `TAKEHOME_MAX_INFLIGHT_PER_USER` is skipped. Unset does not skip |
| `releaseExpiredTakehomeLeases` | Abandoned `processing` → `queued` |
| `nudgeStaleTakehomeJobs` / `nudgeStaleTakehomeJobIfNeeded` | Poll paths (lease sweep only when nudge=0) |

**Lease invariant:** two workers must never bill Fish for the same section.
Losing a lease mid-write abandons safely; successor resumes from the lowest
unready index (holes first). Ready files are not shifted.

### Queue hardening and CPU tasks

Local CPU still orchestrates one book. `WORKER_CONCURRENCY` above 1 is
clamped unless `WORKER_LOCAL_MULTIBOOK=1`. `CPU_RUNNER=modal` is the
horizontal path: several orchestrator slots, a cluster lease cap, and
CPU containers that scale to zero. An offline burst of 200 fake-provider
books finishes under a cap of two ticks at a time. A second test runs two
worker loops against one database with `TAKEHOME_GLOBAL_ACTIVE=2` and
finishes 8 books with overlapping synthesis at or under that cap. Neither
test is 200 simultaneous provider calls, and neither calls Modal. The
[CPU runbook](docs/cpu-modal-runbook.md#smoke) covers the separate manual
synthetic smoke after the Actions deploy.

What did land, so a second worker can be added later without double-creating
books or doubling provider calls:

- **Create identity.** `takehome_create_keys` (`src/lib/jobs/takehome-identity.ts`)
  reserves one live take-home per user, upload, provider, catalog voice, and
  provider voice. The insert is a single statement. Startup backfill points
  the key at the oldest live row and does not delete historical duplicates.
  A failed, cancelled, or deleted book does not hold the key. Deleting
  releases it. Retrying the same row, which queues it again, returns that
  row. A new create after a book that was left failed may insert.
  Overlapping creates that lose the race get `409` if the winner has
  not committed yet, otherwise the existing job id.
- **Kokoro can be served from this host instead of Modal.**
  `KOKORO_LOCAL=1` (`src/lib/tts/kokoro-local.ts`) points the four voice
  endpoints at a loopback server and, in `sowell-voice.ts`'s `sowellCallCap`,
  makes the `kokoro` provider-slot cap the server's lane count instead of
  containers × streams. It is also the only thing that lets `drew-`,
  `sowell-`, `arthur-`, and `heartEndpoint` accept 127.0.0.1 under `WORKER=1`.
  `scripts/kokoro/server.py` is a FastAPI wrapper over
  `scripts/kokoro/contract.py`, which reimplements `Speaker.speak`
  (`modal/sowell_worker.py`) rule for rule — same path, bearer header, body,
  status codes, `x-kokoro-*` / `x-sowell-*` headers, the mastered bundle, and
  the 429 `deferred` when a lane is busy. Speech is
  `onnx_engine.OnnxEngine.speak`, so the forward and the cache key do not
  change. `planKokoroBookLanes` splits the host in-flight cap. There is no
  audio-sized lane cap.
  `scripts/kokoro/test_contract.py`
  and `test_server.py` pin the contract offline against a fake engine;
  `src/lib/tts/kokoro-local.test.ts` pins the URL guard and the cap. See
  `docs/kokoro-local-runbook.md`. The daemon is a separate pm2 process, so
  `ecosystem.config.cjs` and `contract.py` read `KOKORO_LOCAL` from the
  process env or from `.env.worker`. Unset is opener mode (one lane, four
  threads). `KOKORO_LOCAL=1` is local-fleet mode (five lanes, one thread).
- **Section 0 can use that same daemon while Modal stays the fleet.**
  `KOKORO_LOCAL_OPENER_URL` (`src/lib/tts/kokoro-local-opener.ts`) is the
  origin of `scripts/kokoro/server.py`. Loopback is allowed without
  `KOKORO_LOCAL=1`, so the four voice URLs stay on Modal. The path is off
  when `KOKORO_LOCAL=1`, because every section is already local. The worker
  must be on `KOKORO_RUNTIME=onnx`: the local server is ONNX only. Arthur's
  default Track 8 may use the opener; his optional Prosody G
  (`ARTHUR_PROSODY_RULES=1`) stays on the L4, because the local ONNX server
  cannot apply the contour. Heart and Walter render stock and may use the
  opener. Drew
  stays on Modal, because Prosody G is a torch hook the local server
  refuses. `/health` must report the voice (`drew`, or
  `af_heart` / `arthur` / `am_sowell`). The opener bearer is
  `KOKORO_TOKEN` when set; otherwise it uses that voice's Modal token.
  Only section 0 is spoken there, and it does not take a `kokoro` provider
  slot. In that opener mode the Contabo daemon defaults to one lane and four
  ORT threads (`KOKORO_LOCAL_CONCURRENCY=1`, `KOKORO_ONNX_THREADS=4`).
  Sections 1+ start on Modal immediately. A down daemon, a timeout,
  a non-200, a 429, a missing pack, or a second book already holding the
  opener slot falls back to Modal. Cache keys, speed, pronunciation,
  runtime headers, and the optional container master recipe are the same
  as the Modal ONNX path. Every Kokoro book sends section 0 straight to
  the L4. That POST restores the GPU snapshot and returns section 0 audio.
  Later sections follow once this tick's first L4 reply has landed, and the local opener
  stays idle. A hard miss falls back to the local opener and the ONNX CPU fleet.
- **Shared permits.** `provider_slots` (`src/lib/tts/provider-slots.ts`) caps
  Fish take-home calls at 5. Edge sections use `TTS_EDGE_GOOGLE_SECTION_CONCURRENCY`
  (default 8, clamp 1–16), and a 429 or 503
  halves the in-flight count. A Modal Kokoro call cap is this process's
  host in-flight budget, so the `kokoro` permit uses that number. A busy
  container answers 429, which waits and then yields without spending a
  section attempt. A local Kokoro server
  still caps the `kokoro` permit at its lane count. Slot ids on
  `provider_slots` are `0 .. cap-1`. Acquire steals a row only after
  `expires_at`. When more than one job is waiting on a provider, the job
  that already holds more live slots leaves the next free one, and a job
  that has not yet taken its first two slots on that provider is served
  before a job with a backlog. The cap is unchanged. A job with nobody
  else waiting still takes every free slot. The local ffmpeg gate uses
  the same order, so one book's live join does not sit in front of
  another book's first sections. Release and renew require the owner token. Renew runs inside
  the existing lease heartbeat (one extra `UPDATE` per beat, not a poller).
  A full cap is tried once. Sections that already hold a slot finish and
  write `segments_json` before the book goes back to `queued`. The drain
  interval is the retry. The section is not failed, and nothing sleeps on
  the table. Shutdown deletes slots owned by the leases this process still
  holds, so a restart does not inherit them for the rest of the TTL.
  Paradee sections share `TTS_PARADEE_FANOUT` (default 3). Any other stock
  provider (OpenRouter, Gemini, Grok) shares a cap of 5.
- **The same permits cover the calls that used to skip them.**
  Live Fish (`beginLiveFish`) holds one of the five account permits until the body
  ends or the caller cancels, and renews both that permit and the
  `fish_inflight` row. A sixth live request throws. Saved previews stay
  storage reads. A preview or listen that has to synthesize holds the
  voice's permit for that request (`holdListenerSlot`); Edge, Paradee, and
  other stock streams hold one permit for the whole session and put the
  job back to `queued` if the cap is full, before any audio. A permit with
  no take-home lease renews itself every TTL/3 until release. Owner-mismatched
  release deletes nothing.
- **Edge 429.** This process still halves its own in-memory gate.
  `noteEdgeGoogleThrottle` also writes `provider_throttle` for 120 seconds.
  The next Edge tick sizes its wave from that row, and every Edge acquire
  uses `min(configured, shared)`. Another process does not have to see the
  429 itself. There is no poller. When the row expires, the configured cap
  returns.
- **CPU tasks.** `cpu_tasks` (`src/lib/cpu/tasks.ts`) is the queue for
  `master`, `whisper`, `concat`, `extract`, and `reference`. `reference`
  is the OmniVoice clone reference cut (`src/lib/cpu/reference-dispatch.ts`):
  the container writes scratch next to the clone, and the worker publishes
  the reference. Giving up on that wait cancels the row even while its
  lease is live, so the drain does not post it again. The id is
  `kind:subject[:index]`. Claim steals only an expired lease. Complete and
  fail require the owner token. A full host does not burn an attempt.
  Three failed attempts mark the task `failed`. Input and output are
  object keys, not a shared temp path. `placed_at`, `started_at`,
  `finished_at`, and `deadline_at` are the queue-wait and active-time
  columns. One log line per dispatch and per finished task is prefixed
  `[cpu]`. `CPU_RUNNER=local` (the default, including tests) claims and
  runs on this process. `CPU_RUNNER=modal` claims first, with
  `CPU_PLACEMENT_LEASE_S` (default 180) and `deadline_at` set to the
  kind's budget, then POSTs `{ taskId, ownerToken }` to `MODAL_CPU_URL`
  (host only, no path). The client waits `CPU_DISPATCH_ACCEPT_MS`
  (default 20s), not the container budget. A timeout, a reset, or a
  response that never completed leaves the lease live and returns
  `accepted`, so a late owner can still finish and a second caller does
  not POST. An extract that comes back `accepted` keeps reading that
  row at `CPU_ROW_POLL_MS` until it is `done`, `failed`, or `cancelled`,
  or until the upload itself is `ready` or `failed`, then runs the same
  extract-finished wake the local child uses
  (`queueWaitingAfterExtract`) and logs it. A past `deadline_at` with
  the task still open stops that watch, logs the reason, and leaves
  the book to the drain. A txt or markdown upload is claimed
  on the worker and read by the warm extract child instead, including
  when the runner is Modal. A PDF whose `pdftotext` output has more
  words than pages is read on that same child by the existing PDF
  parser, outline included. Poppler's own words are not the narration:
  they keep running heads and page numbers. A PDF with no more words
  than pages (a scan), or a missing or failed `pdftotext`, stays on the
  container. An EPUB is read on the warm child by the existing EPUB
  helpers; Modal is the fallback when that local read fails. A thrown upload lookup, a missing row,
  a missing path, or a thrown download is tried once more before that
  fallback, and the reason is logged (`[extract] <id> sent to modal: …`).
  The worker host needs `poppler-utils`
  for that check. The child's finish handler is the same wake.
  Inside the container, an extract does not spawn `node --import tsx`
  per task. One `cpu-once.ts --serve` process stays up, and
  `{"warm": true}` starts it. Master, concat, whisper, and the reference
  cut still spawn `cpu-once.ts <taskId>`. The container has to be
  redeployed before that process is the one production runs. A worker
  restart does not load it. `429`, `400`, and `401` release that placement. A connection
  that never opened (`ECONNREFUSED`, `ENOTFOUND`) releases it too. A
  `RemoteCallRefused` of `budget` or `cancelled` is the same release: the
  log is `result: deferred` with that code, and the row is not left
  claimed. `in_flight` keeps the lease. A
  completed HTTP error, including 404 and 500, is rejected: the attempt
  increment is undone, the row is `failed`, and it is not posted again.
  A body that says the workspace is disabled is not that rejection and
  not a cold GPU. The attempt is undone, the process stops posting for
  15 minutes, and the book is `failed` with the usage-stopped message.
  Spoken takes and `provider_pin` stay. Enqueue does not reopen a
  `failed` row or a row that already used its three attempts. A book
  with holes is not concatenated. Concat runs only when every section
  is ready. `scripts/repair-raw-masters.ts` remasters verified raw
  objects after a backup, and only with `--confirm-service-available`
  or `--approve-local`. It does not synthesize and does not call Modal.
  The container adopts `CPU_TASK_OWNER` and does not claim a second
  token.   The web endpoint returns 202 after `work.spawn`; the child runs
  in that spawned function, so cancelling the HTTP input does not cancel
  the stitch. The handler does not answer 429. A 202 extends
  `lease_expires_at` to the task budget so a spawn still waiting for a
  container is not posted a second time. An older image that answers 429
  still releases the placement and retries inside `CPU_DISPATCH_BUSY_MS`.
  `failCpuTask` and an expired lease stop at `CPU_TASK_MAX_ATTEMPTS`.
  `requeueCpuTask` undoes the attempt, so unreachable, 401, and 429 can
  be posted again; that loop already ran while `deadline_at` was in the
  future, because every claim rewrites that clock. The take-home drain (`WORKER_DRAIN_INTERVAL_MS`, default
  15s) redispatches `cpu_tasks` rows that are `queued` and under
  `CPU_TASK_MAX_ATTEMPTS`. A past `deadline_at` is the previous attempt's
  clock; claim replaces it. A claimed row is not posted again. A concat for a `ready` job whose `output_path` is already that job's `audio_storage_path`, and whose object is already stored, is marked done and is not posted. A null path, or a book that is still processing, is posted even when an older `full.mp3` is stored. When that concat writes `full.mp3`
  for a job already `ready` with a null `audio_storage_path`, it stores
  the path, fills `duration_seconds` when the row has none, and writes
  `#EXT-X-ENDLIST` on `live.m3u8`. Late `completeCpuTask` from
  any other token is a no-op. Section children are killed at
  `CPU_FUNCTION_TIMEOUT_S` (900). Concat uses `CPU_CONCAT_TIMEOUT_S`
  (3600). The Modal function timeout is the greater of those. The app
  name is `echomancer-cpu` (`modal/cpu_worker.py`). It is not the OmniVoice
  or Kokoro app, so a CPU deploy does not reset those autoscalers. The image's
  `python` is apt Python. Later Modal layers run `python -m pip` and, on
  builder 2024.10, `uv pip install --system`, neither of which passes a
  PEP 668 flag. `workers/cpu/Dockerfile` removes Debian's
  `EXTERNALLY-MANAGED` marker and sets `PIP_BREAK_SYSTEM_PACKAGES` and
  `UV_BREAK_SYSTEM_PACKAGES` so those layers install into the same
  interpreter as faster-whisper. The image proves that with a flagless
  `python3 -m pip install --dry-run` of the installed requests pin.
  `pip config get` is not that proof: it does not read the env var. A venv would miss the `--system` layer.
  `scripts/cpu/smoke-remote.ts` is the executable check before
  `CPU_RUNNER=modal` on the VM: one synthetic `cpusmoke…` job, two short
  tones, remote master, caller disconnect, single-flight, and concat.
  It deletes only that job's rows and `audiobooks/<id>/` keys.
  `min_containers=0`. There is no `CPU_MAX_CONTAINERS` ceiling.
  `CPU_FUNCTION_CPU` (default 2), `CPU_FUNCTION_MEMORY_MB` (default 4096),
  and `CPU_SCALEDOWN_SECONDS` (default 10) are the knobs. Cold start, idle
  before scaledown, and a burst of containers are the spend. No dollar
  figure is recorded here.
  **TTFA path (#516):** a brand-new book reuses the worker accept row instead
  of re-scanning orphan recovery; section 0 skips transcript QA for every
  provider; `repairLivePlaylist` called with `flush: true` does not await the
  rolling full-book join (the opening playlist write only needs the section-0
  copy); the section-0 playlist copy starts before the Turso segment flush so
  the two overlap (the flush still gates `first_section_at`); and telemetry
  writes do not sit in front of synth or publish. `first_synth_done_at` is
  stamped in a deferred write when the first synthesis lands;
  `first_section_published_at` and `first_section_at` are stamped on the
  first player-facing publish. A `[ttfa]` JSON line logs once per job.
- **Unmastered audio is not a ready section.** When mastering is on, the
  provider take is stored at `audiobooks/<jobId>/raw/NNNN.<ext>` and the
  section stays `mastering` until the master task writes
  `audiobooks/<jobId>/sections/NNNN.mp3`. A full host, a failed master,
  and a cancel do not copy the raw bytes onto that section key and do
  not set `status: ready`. The player only reads `ready` rows. A cancelled
  job cancels the task before publish.   Host permits are
  `cpu-host:<CPU_HOST_ID>:<kind>` (`src/lib/cpu/task-slot.ts`). Processes
  on one machine share that host's cap. Another machine has its own.
  ffmpeg and concat use the CPU count (`CPU_HOST_CONCURRENCY` overrides).
  Whisper, for engines that still transcribe, uses the host core count
  (`TTS_QA_WHISPER_CONCURRENCY` overrides). Extract uses
  `EXTRACT_NODE_CONCURRENCY` (default 1). A missing permit table
  still runs the work. A full Whisper cap defers the section instead of
  skipping the check and marking it ready. A transcript error or a
  missing sidecar still keeps the take. Provider account caps stay on
  their own slot names and are not the CPU queue.
- **Claim order.** `takehome_fairness` is the user clock. One library's own
  books still yield in `updated_at` order. Across users, the user served
  less recently goes first. There is no per-user processing cap until
  `TAKEHOME_MAX_INFLIGHT_PER_USER` is a positive integer. `0` disables it.
- **Cancel.** The route still clears the lease. The tick checks status and
  token before each new section. A flight with no call id (a Kokoro HTTP
  call) is aborted when the book fails, is retried, or is cancelled. A
  flight that already has a call id stays until drain cancels that id. A
  lease-conditioned write cannot set that row back to `processing` or
  `ready`.

Cache keys, `provider_pin`, object paths, narration recipe, allowances, and
`min_containers=0` are unchanged. There is still no app character cap.
Drama 3 is still not called. Snapshot compile stays off the book path.

Deleting a take-home calls `releaseTakehomeCreateForJob` after
`deleted_at` is set, so the next create can insert. A retry that queues the
same failed row is what the next create returns; it does not insert a second
book. A crash between insert and commit still commits the existing live row
instead of opening another.

Cost of the queue writes, on one worker: one key write per take-home create,
one fairness write per successful claim, one slot insert and delete per Fish
section, Edge section, Paradee section, other stock section, clone lane,
per-section Modal call, and warm clone preview. A live Fish request, a stock
preview, and a live stream add one slot plus a renew `UPDATE` about every
30 seconds until release. An Edge 429 adds one throttle upsert, and each
Edge tick reads that row once. Each local CPU task adds a claim, a
heartbeat about every 15 seconds, and a complete. A master also writes the
raw object and the section object. The drain's user-cap subquery is
bounded by its existing `LIMIT` (50 on the VM, 3 on the cron fallback).
Modal CPU spend starts only after the app is deployed and `CPU_RUNNER=modal`.
The knobs are in `docs/cpu-modal-runbook.md`. This change did not call Modal
or a paid speech API, and it does not state a measured dollar cost.

Section storage: `audiobooks/<jobId>/sections/NNNN.<ext>`. Progress uses
ready-count, capped at 99 until final ready.

Helpers: `src/lib/tts/section-index.ts` (claim set, map upsert, concat
transcript). Required test: five dummy synths with random sleeps; concat
order is always `0,1,2,3,4`.

---

## 20. Download & concatenation

### `src/lib/tts/concat-audio.ts`

| Function | Role |
|----------|------|
| `readySegmentsSorted` | Ready segments by index |
| `concatReadySegments` | In-memory fallback (tests, Vercel without ffmpeg, custom remux). WAV → PCM crossfade; MP3/Ogg → ffmpeg remux. **Never** `Buffer.concat` compressed frames. Missing ffmpeg fails assemble or ships `sections.zip` |
| `materializeFullAudiobook` | When ffmpeg is available and there is no custom remux/enhance, `stream-finalize.ts` builds `full.mp3` on disk and uploads it as a stream. The in-memory path remains for hosts without ffmpeg |
| `isSectionStoragePath` | Detect `/sections/` vs full artifact |
| `crossfade-audio.ts` | `CROSSFADE_MS_DEFAULT` **120** (clamp 80–150). `TTS_CONCAT_CROSSFADE_MS=0` disables. Live Listen never joins. |

Production finalize (`src/lib/tts/stream-finalize.ts`) never holds the
book. Each section is downloaded into `ECHOMANCER_SCRATCH_DIR/<jobId>`
(default `os.tmpdir()/echomancer/<jobId>`), decoded to 44.1 kHz mono
s16 WAV, then deleted. Edge silence (320 ms cap, 225 ms kept on a
sentence join, 300 ms on a paragraph or chapter join) and the
equal-power crossfade (120 ms paragraph, limited to the silence on both
edges, 12 ms mid-paragraph) run on those edge windows only. ffmpeg's concat demuxer streams the bodies
plus the tiny mix WAVs through the same podcast chain. `full.mp3` is
uploaded with `uploadFileFromPath` (PutObject stream under 8 MB,
multipart 8 MB parts above that). The scratch dir is removed in
`finally`. A failed stream returns null and does not fall back into a
whole-book PCM buffer. Startup and a periodic sweep delete scratch
dirs older than `ECHOMANCER_SCRATCH_MAX_AGE_HOURS` (default 24).

Disk during finalize is about **320 MB per hour** of 44.1 kHz mono s16
(the section WAVs) plus the output MP3. Peak RSS stays in the low
hundreds of MB. DeepFilter opt-in writes `joined.wav` first (another
~320 MB/hour) and then the chunked DFN pass. ffmpeg 4.4+ is required
(`deesser`, `loudnorm`, concat demuxer); Ubuntu 24.04 apt is 6.1.

The in-memory path remains for tests and for Vercel (no ffmpeg). It
uses the same trim and equal-power crossfade on a PCM buffer. Byte-glue
is disabled. Live Listen / Live Stream never concatenate stored sections.

### Whole-book mastering (VM worker)

After concat, `full.*` is uploaded. The job is marked **ready** only when
every section index is ready. A partial assembly is marked **failed** and
does not receive `download_url`. Multi-section MP3/Ogg already carries the
delivery chain, so
`applyFullBookMastering` (`src/lib/tts/mastering.ts`) skips a second
encode. It still runs for a raw single section, a WAV join, or DeepFilter
opt-in, and may overwrite the same object — never per section, never on
Live Listen / preview / clone POST. Make→ready does not wait on that
second pass. Cue tags are already applied at speakable freeze; this pass
does not retag.

| | |
|--|--|
| Recipe | Two chains, chosen in `prepareSectionForStorage` (`src/lib/tts/section-master.ts`). **Stock (Edge), Fish, and Paradee**: `masterPodcastFiltersAf` — highpass 80 Hz (2 poles), wide −1.8 dB at 280 Hz, +1.6 dB at 3.4 kHz, light `deesser` (i=0.4), then `loudnorm` `I=-16` `TP=-1.5` `LRA=11` (`MASTER_LOUDNORM_*`). An OmniVoice take without `premastered` still uses that same podcast chain. A container take that already fast-encoded is published as-is. The graph inserts `voiceEqStageAf()` (`src/lib/tts/voice-eq.ts`) immediately before that loudnorm: resample to 44.1 kHz in the same graph, then lowshelf/equalizer/highshelf (63 Hz −4, 125 −2, 250 omitted, 500 +1, 1 kHz +2, 2 kHz +3, 4 kHz +1, 8 kHz −3, 16 kHz −4). `TTS_VOICE_EQ=0` omits the stage and leaves the previous chain. Kokoro sections (Drew, Esther, Walter, and Arthur) skip that loudnorm chain: the container, the local opener, the L4, and the take-home worker measure gated integrated loudness, apply one gain toward about −16.7 LUFS (clamped to ±12 dB so near-silence is not blown up), and limit true peak to −1.5 dBTP in the same single-pass 44.1 kHz mono 128 kbps MP3 encode (`scripts/sowell/master.py`, `src/lib/tts/kokoro-fast-encode.ts`). Drew, Esther, and Walter measure the raw WAV, and their cache key gains `-fastMp3`. Arthur's recipe adds `chain: "arthur"`. The encode runs the light curve before that gain, measures loudness after the curve, then appends the approved low-end boost (`lowshelf=f=180:g=3,alimiter=limit=0.82`), and returns `x-kokoro-master: arthur-light-v3`. Arthur's cache key gains `-fastMp3-alight3`. A stale `fast-encode`, `arthur-light-v1`, `arthur-light-v2`, or `arthur-loudness-v1` MP3 is dropped and the WAV is encoded here. Fish, Edge, and Paradee still use the podcast or Arthur loudnorm chains above. OmniVoice uses that podcast chain only when the worker response omitted `premastered`. The join does not run it again. The loudnorm pass is measured and applied linearly when the section is at least 3 seconds (`SHORT_SECTION_MASTER_SECONDS`). Under that, ffmpeg 5.1's linear loudnorm lands near −32 LUFS and 6.1/7.1 still sit about 2–3 LU quiet of the target, so a podcast section runs the spectral chain and voice curve, measures `integratedLufs`, and applies one `volume` gain clamped to ±24 dB plus `alimiter=level=false` at the −1.5 dBTP ceiling. An Arthur short clip resamples to 44.1 kHz, skips those filters, and uses the same measured gain with no limiter. If that lift would clip, the gain is reduced. A clip too short to measure, or one whose duration cannot be read, keeps one-pass loudnorm with `linear` unset. ffmpeg and ffprobe are asynchronous, and ffmpeg in flight is capped at the CPU count, so one section does not freeze the other sections' QA. Encode **44.1 kHz mono 128 kbps** MP3 (`-reservoir 0` so a later cut can land on a frame). Finish downloads the mastered sections together and packet-copies those files. The splice search stops once a frame is comfortably quiet, and those short ffmpeg calls are not held behind the section-master CPU cap. Each join re-encodes only the crossfade window (the fade plus a short lead-in, under about two seconds) and byte-appends it; the section bodies are `-c copy`. A splice is kept when its sample step stays under seven times the p99 beside it. 128 kbps mono is the clean spoken-word rate; 64 kbps smears the presence lift. A section without `mastered`, or any mix with an older section, still takes the full-book encode. If the sections were already mastered and the join fails, finish encodes the crossfade with no second loudnorm. Frame positions are read from the MP3 headers (a per-section ffprobe crowd timed out a 1,297-section book at 60s). A section under four seconds is re-encoded with the same crossfade into the next section, or into the previous section at the end of the book, and the rest of that neighbor is still packet-copied, so one heading does not send the book through the full encode. The fallback encode is capped to the decoded sample count, and a full file that already uploaded is not marked failed when the lease is gone. `TTS_SECTION_MASTER=0` forces the full encode. DeepFilter opt-in does too. |
| DeepFilter | **Off by default.** Opt in with `TTS_MASTER_DFN=1` (wet `MASTER_BLEND_ENHANCED` 0.4) and/or `TTS_MASTER_DFN_WET>0`. Explicit `TTS_MASTER_DFN_WET=0` skips DFN even if `TTS_MASTER_DFN=1`. Missing `deep-filter` still runs the ffmpeg chain. Long books are DFN-chunked (`MASTER_DFN_CHUNK_SECONDS`) only when DFN runs. |
| Host | Always-on VM (`WORKER=1`). `VERCEL=1` always skips. Enabled when `WORKER=1`, `TTS_MASTER_FULL_BOOK=1`, or `DEEP_FILTER_BIN` is set. |
| Binaries | Ubuntu `ffmpeg` (required) on the take-home VM. The Modal CPU image (`workers/cpu/Dockerfile`) replaces the bookworm 5.1 `ffmpeg` and `ffprobe` binaries with the FFmpeg-Builds n8.1 GPL static build `ffmpeg-n8.1.3-1018-g945159fc5b-linux64-gpl-8.1.tar.xz` from the month-end autobuild `autobuild-2026-11-30-12-45` (kept for two years; the floating `latest` asset and `BtbN/FFmpeg-Builds` return 404). The layer checks that release's `checksums.sha256` line for this asset against the pinned SHA-256 `3bd3f0fbc19de29dc1ab395ca8539cd4f202d6a95be6a7ff7a8e2ddb966f92da`, then runs `sha256sum -c`, and refuses a version below 6.1. Apt ffmpeg stays installed so PyAV keeps its libraries. Rust `deep-filter` 0.5.6 stays installed on Ampere (`aarch64-unknown-linux-gnu`, SHA-256 pinned in `install-oracle.sh`) for the opt-in path. The take-home Dockerfile keeps the same musl pin. |
| Worker | `src/lib/tts/mastering-worker.ts` — `child_process` spawn only; dynamic `webpackIgnore` import |
| Fail-open | DFN/ffmpeg errors log and ship the dry concat. A finished book never fails because enhance crashed. |
| Skip | Tiny duration (`MASTER_MIN_DURATION_SECONDS`), `alreadyMastered`, `TTS_MASTER_SKIP=1` |

Vercel `GET /api/jobs/[id]/download` backfill calls `materializeFullAudiobook`
without the VM host flag, so it uploads dry concat if it has to.

### Derived chapter overlay — `src/lib/tts/chapter-overlay.ts`, `chapter-anchors.ts`

`audiobooks/<jobId>/chapter-overlay.json` is a **derived, non-destructive**
artifact written by the always-on worker after concat returns
(`refreshChapterOverlayForJob`) and never overwrites `chapters.json`,
`playback-chapters.json`, `section-starts.json`, or the ID3 tags. The Modal
concat container exits when its task ends, so it only clears a stale overlay.

- Trigger: only when `OPENROUTER_API_KEY` (or `OPEN_ROUTER_API_KEY`) is set and
  `CHAPTER_ANCHOR_ENABLED` is not `0`/`false`/`no` (`chapterAnchorConfig`).
  The worker drain retries a ready book whose overlay is missing. Packet
  batches run with concurrency 4. A skip or failure is logged. An overlay
  with fewer than two chapters is not written.
- Model call (`detectChapterAnchors`): OpenRouter chat completions against the
  default `CHAPTER_ANCHOR_MODEL` = **`qwen/qwen4-35b-a3b`** (since #517),
  `temperature: 0`, strict `json_schema` with fallback to `json_object` on 400,
  one retry on 429/5xx after `CHAPTER_ANCHOR_RETRY_MS` (default 1500).
  `CHAPTER_ANCHOR_TIMEOUT_MS` default 30000 (500–120000),
  `CHAPTER_ANCHOR_PACKET_CHARS` default 18000 (1000–80000).
- What the model sees: compact per-section packets (`sectionIndex`,
  `charStart`, `charEnd`, a 320-character opening snippet, up to 6
  heading-shaped lines; cataloging and contents lines already dropped). It
  returns **anchors only** — `{ title, sectionIndex, matchQuote, kind }` — and
  is told never to guess timestamps. `kind` is one of the
  `CHAPTER_ANCHOR_KINDS`; only `chapter`, `part`, `subchapter`, `prologue`,
  `interlude`, `epilogue` are accepted (`contents`, `copyright`,
  `running_header`, `page_number`, `index`, `footnote`, `noise`, `other` are
  dropped). Titles cap at 120 chars, quotes at 500, anchors at 400.
- If **any** packet batch fails (null response), the whole overlay falls back
  to null so stored chapters remain the source; partial batches cannot drop
  chapters. A quote is located inside its own section (folded, whitespace-
  insensitive; title retried when the quote misses); order is enforced and
  near-duplicates are folded (`DEDUPE_SAME_SPOT_CHARS` 120,
  `DEDUPE_SAME_TITLE_CHARS` 5000).
- Timestamps are **deterministic** (`resolveAnchorTimes`): the measured
  finalize clock (`sectionStarts` + `totalSeconds`) wins when present;
  otherwise measured per-section `durationSeconds` are composed with the real
  concat crossfade/join math (`sectionStartsFromDurations`, minus
  `resolveJoinFadeMs` overlap at each join, linearly scaled to `totalSeconds`
  when known). Within a section the heading offset uses the shared speakable
  heading placement (`headingOffsetSeconds`). Optional QA/ASR alignment points
  snap an anchor within 80 chars / 20 s. Levels map to `part=1`,
  `chapter=(hasPart?2:1)`, `subchapter=(hasPart?3:2)`.
- Shape: `{ version: 1, source: "openrouter", model, generatedAt, chapters:
  TimedChapter[], anchors?, totalSeconds }`. `parseChapterOverlay` rejects
  unexpected version/source/empty chapters; `readChapterOverlay` caches hits
  for 5 minutes and misses for 30 s (64-job LRU) so polls do not GET storage.
  `overlayPlaybackChapters` is checked first by `GET /api/jobs/[id]` chapters;
  invalid/missing overlay falls through to `playback-chapters.json` →
  `section-starts.json` → `playbackChaptersFromSections`.

### Direct download link — `src/lib/jobs/direct-download.ts`

`GET /api/jobs` and `GET /api/jobs/[id]` add `download_url` to a **ready** job
whose `audio_storage_path` is a full file (not a section): a presigned R2 URL
that answers `Content-Disposition: attachment; filename="<title>.mp3"` and
`application/octet-stream` itself. Library and player pass it to
`startAudiobookDownload`, so a 50 MB–3 GB book saves straight from R2 without
a Vercel function. It is a direct cross-origin link, not a redirect (the
redirect is what browsers dropped in PR #92); browsers ignore the `download`
attribute cross-origin but honour the attachment header. No `download_url`
(still generating, local dev, kill switch, presign error) keeps the route
below.

### `GET /api/jobs/[id]/download`

Fallback when a job has no `download_url`. Owned. When `full.*` (or another non-section artifact) exists, the handler
**streams that object as 200** with `Content-Disposition: attachment` and
`Content-Type: application/octet-stream`. It does not 307 and it does not
buffer the file (`openDownloadBody`). Desktop Chrome, Edge, and Firefox
ignore `<a download>` when the response is a redirect, so a redirect never
starts a Save As. Else concat on the fly with `Content-Length` and the same
attachment headers; optional async backfill if a ready job still points at
a section path.

### `src/lib/download-client.ts`

`startAudiobookDownload` clicks an `<a download>` inside the tap (the R2
`download_url` when it still has more than a minute left, else the same-origin
download route). An expired signature is not sent through that route: the
function time limit would cut a multi-GB file. The library and the player
refresh `download_url` when the tab returns and every 30 minutes, and a
refused click asks for another tap after that refresh.
It does not `fetch` the book into a blob. Desktop leaves `target` empty so
the browser saves the attachment in this window. iOS sets `target="_blank"`
so Safari can open the attachment and offer Share → Save to Files. Library
and player show no toast for it; on iOS a quiet line under the title says to
save from the share menu. Job status and action errors (start, retry, cancel,
delete, playback) are likewise shown inline on the book, never as toasts.

---

## 21. Pricing & ETA

### `src/lib/tts/pricing.ts`

- COGS: `usdPerAudioHour` **or** `usdPerMillionChars` **or** fallback $15/M
- Retail: `cogsUsd * FX * markup + fixedEur`, floor `TTS_MIN_PRICE_EUR`, round to .49/.99
- `streamMaxChars()` from `STREAM_MAX_AUDIO_SECONDS` × chars/min (~54k default)

### `src/lib/tts/eta.ts`

`computeJobEta(input, prev?)` → `{ seconds, label, state }`. The live rate is
**this job's** sections finished since `first_section_at` (written on the first
ready segment; `last_section_at` on every one), so queue and warm-up are not
mistaken for throughput. Parallelism is implicit in that rate; the heuristic
fallback divides by an explicit `fanout` (default 1) — never an assumed 4.
Remaining work is section count, or character-weighted when per-section sizes
are known. Every ETA adds a finalize estimate (15s + 2s per 10 finished
sections, capped 10 min), so a fully narrated job shows `finalizing` with a
non-zero value while concat/mastering runs. Silence past 2× the mean section
interval adds the excess (capped 30 min) so stalls grow the estimate instead of
freezing it. `Estimating…` until 3 sections and 30s of measured throughput.
`prev` counts the previous value down by elapsed time, blends at α 0.3, then
clamps the change to ±25%. `serializeJob` exposes `eta_seconds`, `eta_label` and
`eta_state`; the library card and the player both render that server label
(`etaLabelSuffix`) and compute no ETA of their own. Stream jobs carry no section
ETA.

### Plans & Stripe billing — `src/lib/billing/`

Coins and per-plan clone limits were removed (#410). Subscriptions are modeled
as data in `src/lib/billing/plans.ts` (`PLANS`) and sold via Stripe:

| Plan id | Monthly hours | Studio | Price |
|---------|---------------|--------|-------|
| `standard` (default) | 25 | No | Free |
| `go` | 120 | No | €8 / $8 |
| `premium` | Unlimited (`null`) | Yes (when `NEXT_PUBLIC_STUDIO_ENABLED=true`) | €16 / $16 |

- `resolvePlan()` returns the active plan from `users.plan_id` /
  `users.plan_renews_at`, falling back to `standard` when missing or expired.
- `CHARS_PER_AUDIO_HOUR = 54_000`. `refusalForBook()`
  (`src/lib/billing/guard.ts`) checks the month's book and reader hours plus live reader and book holds
  before inserting a job row and refuses with `PLAN_HOURS_EXHAUSTED` if
  exceeded. An unfinished extract has no stored size yet; that create is
  still refused when the month is already full. `monthlyUsage` counts
  `takehome_complete` and `reader_generated`, including rows whose `month_key` was missing,
  and first attaches older book completion rows to ready books before inserting
  a missing one. Matching does not use `updated_at`, so a rename cannot
  count the same book twice. A leftover row attaches only in the same
  month, and only when the character count matches the ready book, so a
  deleted book's row or another book's row is not stolen. Clone section logs stay
  telemetry and are not added on top of the finished book.
- `POST /api/billing/checkout`, `POST /api/billing/portal`, and
  `POST /api/billing/webhook` (`src/lib/billing/stripe.ts`,
  `src/lib/billing/stripe-events.ts`) handle Stripe Checkout creation,
  customer portal sessions, and subscription lifecycle webhooks. Checkout
  stores a Stripe customer (`cus_…`) before opening a session and reuses one
  checkout attempt per reservation. A stored customer with no live stored
  status (including a paid row with no status and a customer left by an
  abandoned Checkout) is offered Checkout again; Checkout reuses that Stripe
  customer and redirects to the portal when Stripe reports a live
  subscription. Clearing a missing or previous-provider customer moves an
  existing plan into empty grant columns before the customer row is reset
  (ending at the earlier of renewal and scheduled cancellation), so opening
  Checkout or the portal does not erase an existing entitlement; the webhook
  verifies Stripe's signature,
  ignores other-mode events, deduplicates event ids in `billing_events`, and
  maps the configured price ids to plans. Handled events are
  `checkout.session.completed`, `customer.subscription.created|updated|deleted|paused|resumed`,
  `invoice.paid`, `invoice.payment_succeeded`, `invoice.payment_failed`, and
  `invoice.payment_action_required`.
  `/pricing` shows plan cards only and makes no provider call: a live
  subscriber changes plan from a card, and a single Manage billing link on
  the account page (shown only when a stored Stripe customer id stands behind
  the account) opens the portal for payment methods, invoices, and
  cancellation. A stored customer id that is not `cus_…` (a Polar-era UUID)
  is stale: pricing offers checkout, the portal answers `NO_BILLING_ACCOUNT`
  without calling Stripe, and a new Stripe subscription replaces a non-`sub_…`
  stored subscription id as previous-provider state.
  Snapshot ordering (`applySubscriptionState`) uses the Stripe event's
  one-second `created` clock in `billing_event_at`. At an equal clock a
  lifecycle rank breaks the tie — terminal clear, then invoice-confirmed or
  resumed set, then a clean active snapshot, then payment failure, then
  scheduled cancellation/paused — so a same-second recovery or uncancel lands
  and a stale degraded snapshot delivered after it cannot regress it. The
  checkout reservation, customer generation, retired customer/subscription
  guards, manual grants, and invoice-confirmed renewal rules are retained from
  the Stripe implementation.

### `src/lib/tts/premium.ts`

`isHdVoice` is true for a model containing `minimax`, `speech-01`, or `speech-02`, or a tag `hd`. Those voices are refused. There is no enable flag.

---

## 22. Frontend surfaces

### Studio — player panel

Studio is off unless `NEXT_PUBLIC_STUDIO_ENABLED=true` (`src/lib/features/studio.ts`).
While it is off, nav, the account menu entry, the player sheet,
`/dashboard/studio` (redirects to Library), and Studio-only APIs (which return
404 via `studioUnavailableResponse()` in `src/lib/features/studio-gate.ts`)
stay hidden. `/pricing` does not mention Studio.
Normal book download is unchanged. The implementation stays in the tree so the
flag can turn it back on.

A take-home player shows **Studio** beside Transcript. Studio opens as the
same full-height side sheet as Chapters: no dimmed backdrop, a serif
heading, and text tabs. `/dashboard/studio` opens on the Studio workspace:
a one-line explanation, a book picker, and the five tools. `?book=<id>`
pre-selects a finished audiobook and loads its controls in place. The
player still opens the same tools as a side sheet.
Casting, section, and export choices use the
monochrome slider and an inline listbox. Premium is required to save; a
reader without it still sees chapters and speakers, and **See plans**
goes to `/pricing`. The panel reads
`GET /api/jobs/[id]/studio` and writes casting, pauses, speed, and volume
through `PUT`. Opening the sheet does not PUT. The player prefetches that Studio payload on mount so the
sheet opens with the tabs already filled. Selecting a section seeks the
book to that section’s start, and Studio opens on the section now playing.
The casting tab shows `Will re-render N sections` only when a voice change
would actually re-speak sections. Casting and Sections
can audition a short clip (`POST /api/jobs/[id]/studio/preview`, Premium,
about 250 characters) without saving. That preview is not stored, so it
does not apply the take-home cache-identity check: a Vercel function with
`KOKORO_RUNTIME` unset can still play an ONNX Drew take. A failed preview
returns a structured `{ error, code }` body and logs the underlying provider
error via `console.error` in `synthesizeStudioPreview`
(`src/lib/tts/studio-preview.ts`, #461). Speed and volume alone replay the
stored section with playback rate and gain. The Music tab can preview the
narration against the bed (`GET /api/jobs/[id]/studio/music/audio`) and
the bed slider changes that gain live. Dialogue turns can take a
character voice; a section whose turns resolve to more than one voice is
spoken turn by turn on the worker and stitched with a 200 ms pause.
A single resolved voice keeps the one-pass section path. Pronunciation
can test a draft respelling and offers deterministic proper-noun
suggestions from the book. Voice lists group Cloned and Catalog.
The read-along transcript can regenerate a section, play a stored take,
and open take history. Export
(`GET /api/jobs/[id]/export`) offers MP3 or WAV, a full-book file or a
per-chapter ZIP, and SRT. `format=srt` downloads subtitles alone;
`format=mp3&pack=file&srt=1` returns a ZIP of the MP3 and the SRT.
A save while the book is `processing` returns 409 and leaves the lease
alone. Delay and volume remaster without GPU; a missing speed and `1` are
the same pace. ffmpeg remaster, WAV encode, and music mix run on the
Contabo worker when the request lands on Vercel. Dialogue detection runs
after Section 0 or when Studio is opened; it never blocks first audio.

### Landing — `src/app/page.tsx`

Client format/size check → `uploadBookFile` (`src/lib/upload-client.ts`:
presign JSON → PUT to R2 → complete) **or** paste →
`POST /api/text/upload` → redirect. Document extract keeps running on
the Node worker, with Cloudflare then Vercel as fallbacks; landing does **not**
wait for `ready`. Voice pick and sample play are available as soon as the
upload id exists. One `waitForUploadExtract` poller runs on the voice step
(`UX.preparingText`) and retries a dead poll with backoff. **Make audiobook**
`POST /api/jobs` queues a take-home while extract is still running and opens
the player. A stream still requires `uploads.status = ready`
(`TEXT_NOT_READY` 409 while extracting).

Moving between Home, Library, Voices, and a player does not wait on a
server render of the viewer. Those shells are client pages. The first paint
reads a non-HttpOnly `ec_signed_in` hint (`1` or `0`)
that the proxy sets from the already-verified session, and `ec_name`
(display name only: no email, no id). Google and email-link success set
the name beside the session cookie. Sign-out clears it with the hint.
`GET /api/viewer` sets it when a signed-in visitor is missing it or the
stored name changed, so an existing session picks it up without signing
in again. A parser-blocking script at the end of `<body>` reads those
cookies and sets `html[data-auth]` and the display name with
`textContent`, so the first paint shows the name. The pages stay static:
the root layout does not call `cookies()`. Hydration does not render
`data-auth`, and a layout effect puts the attribute and the name back
before paint if that pass clears them. The client snapshot then keeps
the same name until the viewer replaces it. The name is validated before
it is written. It is not written with `innerHTML`. A literal percent in
a name (`100%`) is kept; a broken `%` escape is dropped.
Sign in shows for a signed-out visitor without `GET /api/viewer`. A
signed-in visitor with a name sees that name; without one the header
still says Account until the viewer returns. The viewer replaces the
label. A slower response cannot paint
an earlier person's name. The header slot keeps its size. Unknown stays
blank until the viewer answers. `GET /api/viewer`
(`src/app/api/viewer/route.ts`) is a session check and a `users` select
(`lookupUserById`). It does not run `ensureTtsJobColumns`. Markup uses
that same row. A missing user row is still signed in, with a blank name.
A database error is 503 and is not stored as signed out. The payload
includes a `key` (a hash of the
session id). When that key changes, the tab drops its screen cache.
`src/components/navigation-warmup.tsx` starts only that viewer read. Jobs
are warmed from Home and the dashboard chrome. Voices are warmed from the
Voices page and from a hover or focus on the Voices link, because
`GET /api/tts/voices` can start a GPU restore. `src/lib/nav/screen-cache.ts`
paints the last payload immediately. A page mount always revalidates. The
20s window only skips a second warmup. Editing the list locally does not
refresh that timestamp. Creating, deleting, cancelling, or retrying a book
drops the jobs entry, and a fresh list removes books that left it. A
library row is enough to paint the player title and, for a take-home, to
start the file already listed. A later 401, 403, or 404 clears that row
and shows the error. A network or 5xx failure keeps the row and shows a
notice. The detail request still loads chapters. The player reads its id
from the pathname, so it does not suspend on `use(params)` into a spinner.
The plus is a prefetched `Link` to `/` and is not rendered on Home.
Library rows use the default prefetch. Voices and the player do not use
`useSearchParams` around the whole screen, which had suspended into a
spinner. The query string is read on the client (`useSyncExternalStore`).
History updates notify on a microtask, because Next writes the URL in an
insertion effect after the new page renders, and that includes
`replaceState` for the clone tab. `GET /api/jobs` releases expired
take-home leases when the list contains one that is queued, waiting, or
processing. Failed and cancelled books do not sweep, and the sweep shares
the 30s poll throttle. The write runs in `after()` so it does not hold the
JSON. Sign-in still reads `getViewerIdentity()` so a signed-in visitor is
redirected before the form. Account uses the same viewer payload as the
header. That helper no longer runs the jobs schema migrator first. The
viewer revalidates on focus and when the tab becomes visible, and a
BroadcastChannel message asks other tabs to do the same.

The page ground is the root background (`src/app/globals.css` on `body`).
A seamless SVG tile — `public/patterns/hatch-dots-dark.svg` in the default
dark theme, `public/patterns/hatch-dots-light.svg` under `.light` — repeats
a sparse field of hand-hatched dots. Light mode draws them in a cool
grey-blue a little darker than the cream; dark mode draws them a little
lighter than the near-black, both at a low opacity so the field stays quiet.
The tile is 800px square. Below 768px it is drawn at 640px, so the dots are
slightly smaller. It does not animate. `forced-colors` drops the image.
Full-page shells are transparent so the tile shows on every route. Cards
(`bg-card`), the landing composer, the sticky header, the mobile tab bar,
menus, player sheets, and the read-along overlay keep an opaque fill, so
type on those surfaces is unchanged.

Landing chrome is quiet: native buttons, inputs, and a thin underline tab.
Copy lives in `LANDING` (`src/lib/ux-copy.ts`): title, Upload / Paste,
Text / URL, primary CTA. No hero essay, format tip, feature grid, or
privacy blurb: the wordmark and the composer are the page. The `/privacy`
page carries the anonymous-cookie disclosure, and no other surface does
(`ux-copy.ts` records that). `/terms` still falls through to
`src/app/not-found.tsx`. Public pages (`/`, `/pricing`, `/about`, `/privacy`,
and the `{pdf,epub,kindle}-to-audiobook` landings) share `PublicFooter`
(`src/components/public-footer.tsx`) and `publicPageMetadata`
(`src/lib/seo.ts`): canonical/OG/Twitter tags on `https://sonalit.io` with
the static `public/og-image.png`, plus `sitemap.ts`/`robots.ts`. The app and
player pages never render the footer. Voices, Library, and Studio are not in the
bar. Sign in opens a menu that lists them, and a signed-in name opens the
same destinations. Home does not
show a cookie or “books will move” sentence, or the plus. That plus
stays in the dashboard chrome (Library, Voices, player) as an icon whose
name is `NAV.newBook`; it is absent wherever the page already opens a book
upload, which today is `/` only (`showHeaderNewBook`). `/sign-in` is the
title and the Google / email controls, with no password or cookie explanation.
Library, Voices, and the emailed
confirm page do not repeat them. An empty signed-out library is just empty.
A disabled Choose a voice says why (`LANDING.needBook`, `needLink`, or the
50-character paste floor). Make audiobook requires sign-in; a signed-out tap goes to `/sign-in`. `src/app/not-found.tsx` is the dark screen for
an unknown address, and it does not invent terms.

```
/dashboard/voice?pdfPath=…&pdfName=…&uploadId=…&charCount=…
/dashboard/voice?…&path=standard|clone
```

### Voice — `src/app/dashboard/voice/page.tsx`

- The Voices tab lists Drew, Ava, Libby, and Arthur when configured until Esther is configured, and Drew, Esther, and Arthur after that, plus Walter when that endpoint is set; a voice whose endpoint is not ready is dropped. The heading is
  **Voice**. Each row’s preview plays with one tap, with or without an upload.
  A tap, or **Make audiobook** with no book, writes `ec_stock_voice_pick`,
  including a `clone:` id. After upload or paste that id stays selected when
  it is still in this person's clone list. An unavailable account pick needs
  a new explicit choice, not an automatic switch to the stock default.
  `POST /api/jobs` rejects an unknown or unowned
  `clone:` id with `CLONE_NOT_FOUND` instead of inserting the default voice. **Clone a voice** is a row under the stock list
  (`?path=clone`, `src/lib/voice-path.ts`). It opens the clone form on the
  same screen. Saved clones (`clone:<uuid>`) are also rows in that main list,
  on the Voices page and on the new-book step, marked **Your clone**
  (`voicesForMainList`). They stay selectable when the clone panel is closed.
  The panel's **Your voices** list is the same set. Opening the panel does not
  change the selected voice (`voiceIdAfterPathChange`). A chosen clone is not
  replaced by the first stock row (`selectionOnStandardPath`). YouTube clipping for an anonymous
  session says to sign in (`GET /api/clips` `reason: "sign-in"`). The upload
  control is the one on this page.
- When extract finishes the Standard list shows immediately. There is no
  suggestion call, no waiting line, and no `narrator.json`: the person picks a
  voice, and the list stays whatever they last chose.
- Standard: slim stock only. Until Esther is configured the list is Drew, Ava, and Libby, plus Arthur and Walter when those endpoints are set. After that it is Drew, Esther, and Arthur, plus Walter. Drew is catalog id `drew`. Esther is Kokoro `af_heart` (catalog id `heart`, customer name `HEART_DISPLAY_NAME`). Arthur is stock Kokoro-82M with a denoised British pack (`arthur`). Walter's id is still `sowell`. Echomancer Andrew (`echomancer-andrew`, Paradee), Andrew (`standard`), Ryan, Clara, Randolph, and Michelle are not listed. A stored Ava or Libby book still resolves on Edge; a new request or saved pick that names either uses Esther only once that endpoint is set. A new request or saved pick that names Ryan uses Arthur only once that endpoint is set. A stored Echomancer Andrew book still resolves; a new request or saved pick that names that id uses Drew. Each listed name is one tappable preview. Narration delivery prefs are not shown here.
- Clone: name, accent (American / British / Australian / Irish; default
  American), and sample. Quality-gate *errors* stay (fail blocks
  **Make audiobook**; warn does not).
  A chosen file is pending until that control clones it. That press does not
  start take-home with whichever saved clone was auto-selected. It uploads
  the sample, pins the new `catalogVoiceId`, then starts the book when
  `pdfPath` is present. With no book, the label is **Clone voice** and it
  clones and selects only. Remove clears the pending file so an existing
  clone can be used again.
- Each narrator line is the preview control (short stock
  demo — not the uploaded book). Hairline rows (not boxed cards). The
  check marks the delivery that line just previewed. Clone delete stays
  a separate control. Tapping a line dismisses a pending sample.
  After a narrator is selected, **Make audiobook**
  (or **Clone voice** while a sample is pending and no book is loaded)
  is the only continue.
  Extra bottom padding keeps it above the mobile Voices/Library/Studio tabs.
  No per-voice copper CTAs, no € / ETA chips on this step. No Live
  Stream / Live Listen labels, no listen-vs-full tabs, no page-level
  Preview that streams the document.
- `GET /api/tts/voices?charCount=`
- Play control: short sample. The listed stock voices (Drew, Esther/`heart`, Arthur, Walter, and Ava/Libby while Esther is unset) play their committed `public/voice-previews/<id>.mp3` (preloaded). Fish catalog voices / leftover Fish clones use `GET /api/tts/live`. A saved clone with `previewUrl` plays that signed URL the way a stock voice plays its file. The selected clone preloads as metadata. On 4G that card may use `preload=auto` and every visible clone card preloads as metadata. Save-data, 2G, 3G, and a browser with no network hint (mobile Safari) do not preload the list. Selecting a clone does not POST `/api/capacity/warm`. The list remembers a key, or a ten-minute miss, so the next list does not stat storage. Otherwise it asks `GET /api/tts/clones/[id]/preview`, which streams a remembered key and walks fish v2, then the legacy engine-free key, then an older s2-pro take only when that key is missing. "Preparing preview…" is shown only after `202`. **A new clone has a local `omni:` id: Play serves its stored sample and the worker is never asked to bake** (`#500`). A **leftover Fish-id** clone with no stored take still enqueues one Fish bake of the standard line on the worker and answers `202 PREVIEW_PREPARING` (`?poll=1` only reads the ledger). The picker polls storage and does not enqueue again. A failure is `409 PREVIEW_BAKE_FAILED`; the row shows Try again, and Retry waits out a backoff before one more Fish call. The bake uses this clone's Fish `reference_id` and writes only the fish v2 key. It does not call OmniVoice or any S2 pool. Creating a clone enqueues no preview bake. Re-playing a saved voice is a storage read. `src/lib/preview-audio.ts` owns the audio element: one element for every row, and a `play()` rejected by our own `pause()` resolves as `"interrupted"` rather than a toast, which is what produced the `AbortError` message "The play() request was interrupted by a call to pause()".
- Clone sample: `uploadCloneVoice` (presign JSON → PUT R2 → `POST /api/tts/clones`)
- Next (**Make audiobook**): pending clone sample → `uploadCloneVoice`, then
  `startStockBook` (`src/lib/stock-job-create.ts`) — one `POST /api/jobs`
  bounded by 20s. The button does not wait for extract. It replaces the
  voice page with the player. A double tap returns the same queued,
  processing, or ready take-home. The match is reserved in
  `takehome_create_keys` before the job row is inserted, so two overlapping
  requests cannot both create. A failed or cancelled book can be created again.

### Library — `src/app/dashboard/queue/page.tsx`

- `GET /api/jobs` while any job is queued/processing **and** the tab is visible:
  5s, ×1.5 per poll where no book's status/progress/sections moved, capped at
  30s, back to 5s on a change or when the tab returns (each poll is a Vercel
  invocation)
- Cards are real links/buttons; progressbars + live regions
- Folders (`GET/POST /api/library/folders`, `jobs.library_folder_id`) group
  books alongside unfiled rows, with folder actions behind a three-dot menu (#394, #428, #447)
- `GET /api/jobs` still lists every title when `folderId` is omitted. The
  Library root asks for `folderId=unfiled`, and an open folder asks for
  `folderId=<id>`. Pagination (`page` / `limit` / `totalPages`) is counted
  inside that view, so a folder whose books sit behind the newest page of
  the whole library still opens with those titles. A folder id that is not
  this user's is 404. `"This folder is empty."` waits until that folder
  list has loaded and no older page remains. An unfiled root with every
  title in a folder shows `"All titles are in folders."`; `"No audiobooks
  yet"` waits until folders have loaded and none of them hold a book.
  The unfiled list does not prune `job:` player cache entries for filed
  books. Folder page-1 responses are cached under `jobs:folder:<id>` and
  still seed `peekJob`.
- Actions: cancel / retry / delete / download / listen URL selection by kind

### Player — `src/app/dashboard/player/[id]/page.tsx`

| Mode | Audio `src` |
|------|-------------|
| Stream | `/api/jobs/<id>/stream` (no seek; reconnect with `?t=` if budget remains) |
| Segments | `/api/storage/…/sections/NNNN…` (auto-advance) |
| Ready | `job.audio_url` |

Whole-book audio is `job.audio_url` → `/api/storage/audiobooks/<jobId>/full.mp3`,
which 302s to a presigned R2 URL (§11), so playback bytes come from R2. The
`<audio>` element lives in the **root-layout playback shell**
(`src/components/playback-provider.tsx`), not on this page: a route change
must not unmount it. That shell also keeps the stored playhead moving while
no player page is mounted (`src/lib/player/shell-resume.ts`, every 5s and on
`pagehide`), because otherwise the position froze at the moment of
navigation and closing a tab from the mini player reopened the book there.
It sets no `crossOrigin` and is not routed through Web
Audio (a cross-origin source would make Web Audio output silence; R2 CORS is
not required for element playback). Any AudioContext the app does open is
tracked by `src/lib/player/audio-graph.ts` and resumed before a shell Play,
so a suspended graph cannot mute a resumed listen. The job poll is
a `setTimeout` loop: streams every 10s; a generating book at 2s, ×1.5 while
nothing changes up to 20s, back to 2s on a change. A hidden tab does not poll
unless audio is playing or the player is waiting on the next section, and it
polls immediately on return. A media error on a storage URL calls `load()`
once so the same-origin path can mint a new signature, then seeks back. The element
stays mounted for the life of that URL; ±10s and the scrubber set
`currentTime` on it. `preload="auto"` lets the browser keep a forward buffer
so a short skip often does not wait on the network. A multi-minute jump is one
byte-range fetch.

**Play never trusts `audio.play()` alone.** `play()` is silent in the two
element states that actually broke the transport in production: source
selection failed (`error` set, `networkState` `NO_SOURCE`) rejects forever, and
a stalled load leaves the promise pending with no `play`/`canplay`/`error`
event. Either way the icon stayed on Play over a 0:00 clock with no notice
until a Parts row was tapped, because a row replaces `src` (or resets the
playhead) and that is what makes the browser select the resource again.
`src/lib/player/audio-start.ts` owns the decision and
`src/hooks/use-audio-start.ts` applies it: a failed element is reloaded once
and then played, a start that produces nothing audible within
`START_WATCHDOG_MS` (6 s) is reloaded once the same way, and a start that still
cannot run shows `Couldn't start this part. Try again.` instead of leaving the
button dead. `playing` — not `play` — settles the request, since `play` fires
when `paused` flips, before a byte is decoded. Our own pause or a newer load
still resolves as an interruption and shows nothing.

**A just-created book starts itself.** The voice page marks the new job in
session storage (`src/lib/player/autoplay-intent.ts`, keyed by job id) before
replacing to the player — every voice, clones included, goes through that one
create. The player consumes the mark once for that id and arms the same
`playAfterLoad` canplay start a tap would use, so the first section (or the
live window, which counts the pending start as play intent) begins playing
when it lands, with no muted-start trick. Library opens never mark, so they
stay paused. A pause, a failed book, or leaving the page before the first
audio cancels the pending start, and the attempt flag makes it fire at most
once. If the browser blocks that automatic `play()` (`NotAllowedError`), the
blocked notice is swapped for "Your audiobook is ready. Tap play to listen."
and the Play transport is emphasized until playback actually starts.

A queued take-home whose upload is not ready yet shows **Reading your book**
(`waiting_for_text` from `GET /api/jobs/[id]`, which also calls
`advanceStuckExtract`). Sparse chrome: Cormorant title, muted one-line status
(`Preparing audio…` / `Generating`), play with thin pause bars, ±10s skip
icons, a thin-line seek
scrubber with a ~20px thumb, a quiet **Transcript** toggle, and a speed control that starts at
the **remembered rate** (1× until the listener picks one): tap the compact
label to cycle, or a small chevron to pick any rate from **0.8×** to
**2×** in **0.05** steps. That rate is one `localStorage` key
(`ec-player-speed`) for every book and survives a reload and the next book;
a stored value that is not a preset snaps to the nearest one. One
`max-w-2xl` column: transport spacing and play size
step up at `md`, and the cluster is vertically centered on desktop so it
does not read as a stretched phone. The speed list opens up on mobile
(above the tab bar) and down on desktop. Mobile uses a solid overlay so
the title does not bleed through the compact menu; desktop keeps the
player visible because the list sits below the control. No elapsed/ETA card,
volume row, or sleep timer. Extra controls stay hidden until audio
exists. Stream skip/seek is disabled. Every book also has a **Precise seek**
disclosure — a quiet `Precise seek ⌄` chevron under the clocks, closed by
default in both the inline player and focus mode. Opening it shows the
two-minute window around the playhead (`fineSeekBounds`). It never opens
itself: not on load, not for a long book, not on a scrub or a keyboard step,
which is what the old thirty-minute always-on rule did. The choice is
remembered (`ec-player-precise-seek` in `localStorage`, through
`player-prefs.ts`) and shared by both modes, so it follows the listener from
the inline bar into focus mode and back.
The window follows the playhead on a half-minute grid (`fineSeekAnchor`),
so a seek always lands inside it and playback slides it at most once a
minute; a held precise drag pins the window so the thumb cannot slip away
under the finger. The pin (and the page's drag-freeze flag) lifts on any
drag end — pointer-up, lost capture, pointercancel, or commit — because
Radix only fires `onValueCommit` when the value actually changed,
so a stationary tap or a drag that lands exactly where it started never
commits and must not leave the window or playhead frozen. There is no
blur release: Radix focuses the pressed thumb, so the other slider blurs
mid-gesture and a blur handler would wipe the state the drag just set.
The main bar is unchanged whether the disclosure is open or shut.
Polls detail every 350 ms until audio is playable, then every 2 s after a
change and ×1.5 up to 20 s while nothing moves (`src/lib/player/poll-schedule.ts`;
hidden tabs skip polling unless audio is playing or the next section is
expected). While a whole book is generating, the list under the transport is
numbered synthesis sections (`Section ready`). When the job is `ready` and the frozen pack has chapter
titles, `GET /api/jobs/[id]` adds `chapters`. Finalize measures each
section's real audio length while assembling `full.mp3` (frame-indexed for
the packet-copy join, planned from the mix pieces for a full encode) and
writes `playback-chapters.json` with `startSeconds` / `endSeconds`. The mix
slice starts on a run of frames that share sample rate and samples per
frame; a two-header coincidence inside the first real frame is not a cut,
and a candidate whose mix ffmpeg rejects is skipped. A rolling `full.mp3`
that already covers every section is the book: finalize does not place the
Modal concat and does not wait `CPU_DISPATCH_ACCEPT_MS`. When `OPENROUTER_API_KEY` is set, the always-on worker
refreshes the derived `chapter-overlay.json` after concat returns (see §20),
and `GET /api/jobs/[id]` prefers a valid overlay over
`playback-chapters.json`. Without a usable overlay the route uses
`playback-chapters.json`, and the player seeks those seconds directly.
A heading absorbed into a longer section is placed at that section's start
plus the speakable fraction of the section up to the heading.
Cue tags and stripped markup are not counted as speech. A `[long-break]`
(or a paragraph break the synth turns into one) is 700 ms, a `[break]` is
300 ms, and a tone cue such as `[soft tone]` is 400 ms. A heading within
40 characters of its paragraph start (`HEADING_SNAP_CHARS`) snaps to that
start; a topic phrase deeper in a paragraph keeps its own offset. Packed
section `charStart`/`charEnd` omit the paragraph breaks between sections,
while chapter trees are anchored in `speakable.txt`, so finalize loads
`speakable.txt` and relocates the sections into it (`relocateSections`)
before timing. If that fails it keeps the outline offsets. The same file also stores
`section-starts.json` (`sectionStarts`, `totalSeconds`) from that measured
join. `GET /api/jobs/[id]` prefers a valid `chapter-overlay.json`; without
one, it prefers `playback-chapters.json`. When that file is missing
and `section-starts.json` is present, it times the outline from those
starts. Without either, the route falls back to `playbackChaptersFromSections`
(one row per titled chapter, as a fraction of the file: cumulative section
duration when every window has one, otherwise the heading's character offset,
which the player multiplies by the audio element's duration). That list
replaces the section list and seeks the finished file. A book with no
chapter titles keeps the section list. Stored rows may also carry an
optional `subtitle`, a `level` (`2` and deeper follow the previous
shallower row), or a `children` array of the same shape. The route passes
those fields through; a flat list is unchanged.

When a ready book has two or more places to skip, the player shows a quiet
line under the title (`Part Four · 4 of 9 · 1 h 12 m left in chapter`, or
`Part Two · The Revolution · 22 m left` inside a sub-chapter). Before the
first chapter has started the line is `Chapters · 9` (the part count), so
the list can still be opened. The line carries a small chevron and a
hairline underline. The chevron turns down while the list is open.
`aria-controls` is set only while the list is mounted, and closing the
list returns focus to that line. Tapping it opens the chapter list and
the choice is remembered on this browser. The list is a full-height sheet
on a phone, stopping at the tab bar, and a dialog there (`role="dialog"`,
`aria-modal`, labelled Chapters). Tab stays inside that dialog. From `md` up it is a
side panel, and while that panel is open the player column sits in the
space beside it. It is one scroll, not a nested box. It opens on
the current row, focuses that row, and expands only the part that holds
the playhead; other parts stay collapsed behind a 48px control. Rows are
at least 48px, titles wrap to two lines, a subtitle sits under the title
when one was stored, and the start and length sit on the right. The
current row is a heavier weight and a hairline. Previous and next sit
beside the ten-second skips. Previous returns to the current chapter when
the playhead is more than three seconds in, otherwise to the previous
chapter — a sub-chapter when the part has them. `[` and `]` do the same on
a wide screen. The scrubber draws a hairline at each top-level start and
shows the chapter name while it is dragged. A book with fewer than two
skip points shows none of this. Media Session carries the book title, the
chapter as artist, the voice as album, `icon-512.png` as artwork, the
playhead (`setPositionState`), and play, pause, seekbackward,
seekforward, seekto, and chapter skip. The page reports that state and its
own transport to the shell (`reportSession`); the shell installs the
handlers once in the root layout, so they outlive the page. See
`docs/mobile-background-playback.md` for what each browser allows.
The Capacitor APK cannot use that browser Media Session: Android WebView
does not publish it to the lock screen. `PlaybackProvider` therefore also
mirrors metadata, playback state, and the playhead onto
`window.EchomancerNative` (`src/lib/player/native-media-session.ts`:
`setMediaMetadata` / `setMediaPlaybackState` / `setMediaPositionState` /
`clearMediaSession`; position throttled to one push per second or on
second/rate/duration change). `PlaybackKeepAliveService` owns a
`MediaSessionCompat` and a MediaStyle notification ordered
rewind(-10s), previous, play/pause, next, forward(+10s) (#512) with Material
numbered 10-second icons. Audio focus stays with the WebView player (the
service does not request `AUDIOFOCUS_GAIN`). A paused book keeps that card
until Close, swipe-dismiss, or Stop. The downloaded MP3 carries the same
chapters as ID3v2.3 CHAP frames: finalize muxes an ffmetadata1 chapter file
in with `-c copy` (one fast pass, no extra encode); a mux failure ships the
plain file.
An optional **Transcript** control opens a book-styled read-along
(`ReadAlongTranscript`). It fetches `GET /api/jobs/[id]/transcript` once.
That route only reads `content.txt` or the already frozen `sections.json`
and strips cue tags for display. It does not pack, tag, or synthesize.
Highlight follows the measured section clock (`section-starts.json`, the
same MP3-frame clock chapters use) with sentence-weighted timing inside
each section — speakable characters plus paragraph-break pauses, snapped to
sentence starts — falling back to scaled hint durations, the stream cursor
on a listening job, or time through the readable text.

**Anchored follow-along (#518).** While the transcript is open on a
take-home book, `useTranscriptTiming` asks `GET /api/jobs/[id]/transcript/timing?section=N`
for the section currently under the playhead and one ahead (the worker
returns `202` while it aligns; the hook retries with backoff). Playback is
tracked against the real document: `playbackDoc` is the stream clock, or
`withSectionPartsClock` for a `#ECH-PARTS:section` live playlist (parts are
the complete section files), or the transcript itself; `sectionAtPlayback`
maps the current mode/time to a `TranscriptSection`. For a `ready` segment
whose timing is cached, `timedTranscript` attaches `section.timing` (`cues:
[{ start, seconds }]` — readable UTF-16 sentence offsets and local audio
onsets). `anchoredSentenceStarts` (`src/lib/player/read-along.ts`) keeps
exact cue times for anchored sentences and fills gaps between anchors by
sentence weight, so highlight and seek share one clock; `timingQuality` is
`"audio"` only when every sentence in the active section has a cue and the
element is playing that section file, otherwise `"estimate"` (or
`"unavailable"` for failed/cancelled/untimed books). Published live copies
keep estimated cues because a live part can retain an older take; direct
live streams use measured window durations. A transcript seek
(`seekToChar`) resolves the target section, releases or re-attaches the
live session as needed (a target outside the live parts opens the ready
section file instead), and passes a `stillSeeking` guard so a later tap
wins. A `transcriptFallbackRef` keeps an explicitly chosen section from
being overwritten by the automatic ready handoff before its pending seek
lands. The timing sidecar is disposable R2 JSON under
`audiobooks/<jobId>/transcript-timing/` (see §17); a cached miss returns
`404`, never a blank timing.

**Follow** (`src/lib/player/read-along-follow.ts`) is on by default: the
active sentence (not just the surrounding paragraph) is centred whenever it
leaves the middle band (`followScrollDelta`, 25–75% of the viewer). A manual
wheel, touch drag, or keyboard scroll pauses following and shows a quiet
**Back to now** control in the transcript toolbar; the control and 8 s of
quiet (`FOLLOW_IDLE_RESUME_MS`) both resume it. The header Follow/Pause
toggle was removed in #519; a stored `ec-read-along-follow=false` preference
still pauses until **Back to now** resumes it, and tapping a passage turns
following back on and writes `ec-read-along-follow`. The focus overlay writes
`ec-read-along-fullscreen`; both go through `player-prefs.ts`, mirrored in
memory so a refused `localStorage` write still holds for the visit, and read
with `useSyncExternalStore` so the server render never disagrees with
storage. The precise-seek disclosure (`ec-player-precise-seek`) uses the
same store, which is why its position carries from the inline player bar
into focus mode.

Only a slice of a long book is mounted (`initialWindow` / `windowCovering`:
40 passages behind, 160 ahead). Following appends as the playhead nears the
end so the rows above it never move; a playhead outside the slice gets a
fresh window. A paused reader extends the slice 60 rows at a time near
either edge, and prepending restores the scroll offset. Rows are memoized on
primitives, so the 4 Hz timeupdate re-renders only the passage that changed.
The active sentence is a `<mark data-active-sentence>`; the follow scroll
measures that sentence, not the paragraph box. The inline transcript has
no rounded card/toolbar chrome (`#519`): a `65ch` reading column with a
hairline toolbar above it only when **Back to now** or **Focus** is shown,
and an inline max height of `min(88vh, 60rem)`; the tightened chrome (#520)
uses compact `min-h-9` toolbar controls, `py-3`/`md:py-4` reading padding,
and a smaller gap under the player transport when the transcript panel is
open. The inline Precise seek toggle is `min-h-9` (#520).

A tap seeks to the **word under the finger** (`tapCharIndex` → the existing
char → time clock), not the paragraph start, which keeps it within about a
second on a long paragraph. A drag-selection is not a seek. Text is set on a
`65ch` measure in Cormorant with past passages dimmed, the active sentence
on a soft tint, upcoming ones at normal weight.

**Focus mode** (`read-along-focus.tsx`, `useReadAlongFocus`) expands the
read-along to the viewport: a header with only **Exit** (book title, status
line, chapter title, and generation subtitle were removed in #519), the
transcript, and a slim bottom bar — scrubber, ±10 s skip, play/pause, speed,
and the bookmark control at the right beside speed (#520 moved it off its own
center row). The tightened chrome (#520) uses `min-h-9` Exit, `min-h-10`
transport buttons, smaller icons, and narrower side padding to give text
more room. It asks the Fullscreen API, but the
overlay is always `fixed inset-0` with `100dvh`, because iOS has no element
fullscreen and a request can be refused — so the CSS path alone is
complete. The Exit control closes it. Esc closes it too, except an open bookmark
list takes that key: the list closes and focus stays, including when the browser
used Esc to leave element fullscreen. An open speed list is dismissed first.
Leaving browser fullscreen by any other path closes focus. A saved preference
reopens it on the next visit. Scrolling is
`behavior: smooth` unless `prefers-reduced-motion` is set, in which case
placement is immediate.

**Resume.** The player used to open every file at 0: the `<audio>` element
has no memory, and nothing stored a playhead. `playback_positions`
(`user_id`, `job_id`, `position_seconds`, `section_index`, `updated_at`)
keeps the last place for that listener and that book. The page also writes
`localStorage` key `ec-resume:<jobId>` so the first paint and a signed-out
browser restore before the server answers. The device the listener is
actively using wins. An idle tab, and a tab that has not applied the
server row yet, does not overwrite another device. A strictly newer
`updated_at` wins until the listener seeks. The same timestamp does not
rewind a playhead that has already passed that row. Pressing play before
that row arrives does
not discard it: the page seeks there and keeps playing. Writes happen
about every 5 seconds while audio is playing and the tab is visible, and
immediately on pause, seek, track change, and when the tab hides.
Becoming visible re-reads `GET /api/jobs/[id]/position` and, when this tab
is not playing, adopts a newer row. It does not write on its own, and a
position that has not moved is not written again. A source change resets
the element to 0 and pauses it; that 0 is the load, so it is not stored. A
pending book time is stored instead. A pending seek stays until the
file can apply it. The 12 second expiry starts once metadata is available
and the seek still has not landed. It does not run while the element is
HAVE_NOTHING, so a slow file still seeks when its metadata arrives. If
that expiry drops a target, the page does not store the start of the file
until the listener seeks or playback moves forward from a position this
tab already confirmed. Nothing is written until the job
response has merged the server row, or that request has failed, and the
unrestored playhead is not written under the server's clock.
`PUT /api/jobs/[id]/position` sends the `updated_at` this tab last read.
The server updates the row only when that value still matches, or when
the write is a seek or a part change. A stale write gets 409 with the
current row. The tab takes that `updated_at` as its new base. If it is
playing, or the listener has seeked since the last confirmed write, it
retries the live playhead once. If it is idle, it seeks to the returned
row. A rejected position is not stored as the winner. A timestamp a 200
has confirmed is never replaced by an older one. A section file stores
the part index and the offset inside that file. Library and a reload
turn that pair into book time from the lengths measured then, so filling
a hole does not move the saved audio. A ready part after a hole uses the
average length of the parts already measured for the on-screen clock, so
the clock is book time and not the file's own 0:00. That start stays
pinned only while the part plays. The pin is not what is stored. An older
save with no part index is still a book-clock second. Skip, the scrubber,
focus mode, and the lock screen use the same on-screen clock. A finished book within 10
seconds of the end is stored as 0. A book still generating clamps to the
audio that exists. A failed book does not restore. Reopening seeks to that
time and does not press play. An explicit seek is kept. The library line
is `Resume at 33:12` when that time is worth
returning to. Sign-in copies the anonymous rows onto the durable user and
keeps the later one. `GET /api/jobs` and `GET /api/jobs/[id]` include
`resume_position_seconds`, `resume_section_index`, and
`resume_updated_at`. The detail read creates the table first, and a
position read that fails still returns the job with those fields null.

**Bookmarks.** The same one-tap control sits beside playback speed on the
main player and under the scrubber in focus mode. A tap stores the current
book-clock timestamp for this listener and this book
(`POST /api/jobs/[id]/bookmarks`) and the status says `Bookmarked 33:12`.
The chevron opens a short list sorted by that clock. Each row is the
timestamp. A tap seeks there; a remove control deletes the row. There is
no note field and no snippet. A new mark within 2 seconds of an existing
one on the same clock is that mark, including a second tap while the first
request is still in flight. The icon fills for a new mark. The status says
`Already bookmarked` when the server (or that second tap) reports the
existing mark, and it stays up for 2 seconds. Older rows that stored a
part-local time and a label still play: the label is kept in the table and
hidden, and the part time is placed on the book clock when that part's
duration is known. Anonymous bookmarks and resume positions move with the
rest of that browser's library on sign-in. The table is `bookmarks`
(`user_id`, `job_id`, `position_seconds`, `section_index`, `label`).
Another person's book is 404. The lock-screen session seeks on the same
book clock as the scrubber. Read-along stays on the file's own clock.

Stream jobs can `POST …/takehome`. Operator Fish markup is a separate
page (`/dashboard/player/[id]/markup`). The link is rendered only for a
session on `ECHO_OPERATOR_EMAILS` / `ECHO_OPERATOR_USER_IDS` while
`ECHO_OPERATOR_TOOLS=1` (or outside production). Other signed-in owners
do not see it. The operator can open markup for any job id.

### `src/hooks/useAudioProcessor.ts`

No Web Audio. Audio plays from a cross-origin R2 URL, and
`createMediaElementSource` on a cross-origin element outputs silence. The old
graph only applied a fixed 0.75 gain, now `audio.volume = 0.75`. Speed via
`playbackRate`, read from the shared preference store
(`src/hooks/use-playback-speed.ts` → `SPEED_PREF_KEY`, one key for every book),
so a reload and the next book keep the chosen 0.8×–2× rate. A stored value
that is not a preset is snapped to the nearest one
(`normalizePlaybackSpeed`). Same hook API as before.

### Playback shell — `src/components/playback-provider.tsx`

One `<audio>` in the root layout. While a take-home book is still being
read, a cold open uses `sections/NNNN.mp3` even after the worker has
published `full.mp3`. That file is the published prefix and it ends.
The page points the element at a Media Source only when `audio/mpeg` can
be appended (Managed Media Source on iOS, else MediaSource). Safari, whose
`canPlayType("application/vnd.apple.mpegurl")` is non-empty, is assigned
`live.m3u8` once section 0 has a path. The playlist is
the one written when the first section is mastered; the page does not
wait for `full.mp3`, and it does not fetch the playlist before that
section exists. A 404 leaves the section file, so the first audio
is not held. Chrome and Firefox append that playlist into one Media
Source. A playhead past the short prefix starts at the section that
contains it, and the buffer is placed at that section's book time, so
the scrubber and the clock are the book stream rather than one part.
The shell does not load the next section file while that session is
attached. The scrubber length is the published EVENT playlist, not only
the Media Source buffer, so a book whose playlist has grown past the
~30 s append window still shows that published length. `timeupdate`
reads `live.m3u8` again on the job poll interval even when the buffer
already covers the last known playlist, so a section mastered after the
player page unmounts still joins the same element. The playlist is
stored and served with `Cache-Control: no-store`. If the element is already the rolling snapshot, the end of that
file maps the playhead onto the section that continues past the prefix
and keeps playing. The playlist URL is a page path. Segment fetches resolve it against the
document; a path is not a URL base, and the throw used to reload the
section from 0:00 on every poll. A playlist that 404s, or a segment that
does not append, puts that section back at the same playhead and keeps
playing, and the next poll tries the live element again. When the book is ready, a section listen and a
snapshot listen both move onto the finished file at the same book time
and keep playing. A listener already playing a section is
handed over at that section's offset plus the element's current time, and
stays playing. A Parts tap or a scrub seeks inside the bytes already appended.
Sequence mode reports `duration` as Infinity, so the scrubber uses the
buffered end. A later poll keeps a section file when the listener just
chose it, and when the book time is past the buffer they left. Book time
alone does not keep the file. When a chosen file ends and the playlist
does not yet cover that time, the next ready part starts and keeps
playing. If the playlist does cover it, playback joins the live element
there instead of pausing at 0:00. Play pressed at the end of the bytes already
appended stays on that end. The append window stays a short
stretch ahead of the playhead and grows on `timeupdate`. A segment fetch
or `appendBuffer` that does not finish is aborted, and one hung job poll
does not cancel the next. A tick does not store a playhead that jumped
backward from the last confirmed book time. A reload keeps that pending
seek until the element reports it, including a second try on `canplay`
and `seeked`, so a pause at the start of the part does not replace the
saved book time and the page resumes where the listener was. A second poll does not append a segment
that is already reserved. Ready does not change that source. A fresh load
of a finished book uses `full.mp3`. A resume or seek past the buffered
prefix waits until the buffer covers it, including across `durationchange`.
The same-path playhead restore runs on `loadedmetadata` and again on
`canplay`. There is no second audio element for the next section. The player page points it at a source
(`setSource`), reports the book clock and its transport (`reportSession`), and
on unmount only calls `detachSession` — the element, `src`, metadata, and
action handlers all stay. `src` is released by exactly three things: the mini
player's Close, a different book's source, and a book that may no longer play
(`releaseForJob`). A pause, a hidden tab, `pagehide`, and `beforeunload` never
release it; recording the position on those events is unchanged
(`use-playback-resume.ts`).

The mini player is a labelled `<section>` above the mobile tab bar with a
spacer of its own height, so it never covers a page. It appears only once the
listener has actually started the book (`started`) and the route no longer
matches it (`playerIdFromPathname`). It reads the playhead from the element
itself, so a 4 Hz clock never re-renders the page under it. A skip or seek
re-reads that clock immediately, including on `seeked`, so the timestamp
does not wait for the next `timeupdate`. Its transport is
labelled ±10s skip, play/pause, and close, its progress bar is a native range
input with `aria-valuetext`, and its title links back to the player.

**Play/pause is the element's, not the page's.** The page renders
`usePlayback().playing`, which the shell derives from the one element's own
`play` / `playing` / `pause` / `ended` / `emptied` / `loadedmetadata` events
(`elementIsPlaying`). A page-local `useState(false)` was wrong in both
directions: navigating away unmounts the page while the element keeps
playing, and a book that never stopped fires no `play` event, so re-entry
showed Play over playing audio and its tap called `play()` on an
already-playing element — which resolves without doing anything. The tap
handler reads the element again at tap time for the same reason, and so do
seek and skip: a handler closed over an older render must not start a book
the listener has paused. `ended`, and a decode `error`, are not playing
(`play()` on either does nothing useful). The page report carries the book
clock and the transport (`reportSession`) but not `playing`; only the element
can say that.

Re-entry adopts the live element rather than the stored row: the same file
(ignoring a cache-busting `?r=` and an absolute origin), its part from
`partIndexForSrc`, its playhead and a finite duration. A playhead that is
already playing, past the start, or on a later part is not moved to a stored
or server row, and the page does not re-point `src` or reload. Paused at the
start of that same file still takes the stored resume, on the URL the element
already holds.

### Shell

`dashboard/layout.tsx`: Voices / Library in the header and mobile tab bar
(plus Studio when `NEXT_PUBLIC_STUDIO_ENABLED=true`; default off).
Signed-out chrome shows **Sign in**
(provider-agnostic), which opens a small menu: Sign in, Voices
(`/dashboard/voice`, browsable without a book), Library, and (when enabled)
Studio (`/dashboard/studio`). The account
settings page keeps a plain Sign in link. Signed-in chrome shows the
visitor’s name; **Sign out is not a top-right control** — it lives inside
that name menu with Settings (`/dashboard/account`), Voices, Library,
(when enabled) Studio (`/dashboard/studio`), Plans and billing (`/pricing`),
and Dark mode (`src/components/auth-controls.tsx`). The signed-in list sits on
`bg-background` with a hairline border. Landing has no top-left
wordmark and no standalone Library / Sign out links — only the centered
formal serif logo and the account control. Other pages use that same
Cormorant wordmark in the top left: the letter E on a phone, and the
full name from the `md` breakpoint up. The pricing page uses that
wordmark and a visible serif “Plans” heading, then three open columns.
Player / Voice primary controls are
ghost text, not filled discs. There is no How it works page. No broken
`/player` nav item. Customer UI does not name Live Stream / Live Listen.
`ux-copy.ts` maps internal terms to customer language everywhere.

---

## 23. Errors & UX copy

### `src/lib/errors.ts`

`AppError(code, message, status)` + `handleApiError` (AppError / Zod / opaque 500).

### `src/lib/errors-ui.ts`

`userFriendlyError(raw)` maps provider/DB strings to safe copy (credits, DRM,
budget, HD gate, silence, cancel, timeouts, …). Long leaky strings → generic.

### `src/lib/ux-copy.ts`

Single place for voice-step play **Preview** (sample) / **Make
audiobook**, library status labels, plus `LANDING` verbs and `VOICE_PATH`
(Standard vs Clone). Action screens stay free of explanatory essays.

---

## 24. Testing

### `src/test/setup-env.ts`

Forces in-memory Turso, temp `STORAGE_PATH`, test secrets, `TTS_POLL_NUDGE_BUDGET_MS=0`,
clears R2/OpenRouter so tests stay offline.

### `src/test/harness.ts`

Real route handlers + real DB + real FS + **fake** TTS provider.
`seedUpload` / `seedJob` / `sessionCookieFor` / `buildRequest`.

| Suite | Proves |
|-------|--------|
| `ownership.test.ts` | Cross-session 404/401; storage proxy; upload binding; worker secrets |
| `auth.test.ts` / `google.test.ts` | `user_*` tokens; Google link/merge; CSRF; sign-out remint |
| `api/auth-app-handoff.test.ts` / `auth/app-handoff.test.ts` / `auth/app-sign-in-native.test.ts` | Capacitor PKCE handoff: safe `next`, one-time code consumption, challenge match, native bridge call, cookie preservation |
| `twa-assets.test.ts` / `proxy.test.ts` | `/.well-known/assetlinks.json` is a static no-session file; maskable icon in the manifest |
| `tts/chapter-anchors.test.ts` | Packets, strict schema, noise-kind filtering, quote location, crossfade clock math, alignment snap, fallback on any failed batch |
| `tts/chapter-overlay.test.ts` | Overlay shape/cache, write/clear, fallback to stored chapters, Qwen4 model default |
| `tts/process-job-ttfa.test.ts` | TTFA markers (`upload_ready_at`, `first_claim_at`, `first_synth_done_at`, `first_section_published_at`), `[ttfa]` log once, section-0 playlist overlap |
| `player/read-along-sync.test.ts` + `tts/stt/transcript-timing.test.ts` + `worker/transcript-timing.test.ts` + `api/jobs/[id]/transcript/timing/route.test.ts` + `components/read-along-transcript.dom.test.tsx` | Anchored sentence alignment, cached timing sidecar, pending/ready/unavailable states, `useTranscriptTiming` validation, focus/inline transcript UI |
| `player/native-media-session.test.ts` / `playback-provider.dom.test.tsx` | Native bridge metadata/state/position throttling, 10-second skip, mini-player clock |
| `tts/arthur-voice.test.ts` + `scripts/sowell/test_arthur.py` + `scripts/kokoro/test_contract.py` | Arthur catalog/thresholds, Track 8 default, optional Prosody G, cache identity, stock weights and denoised pack |
| `pipeline.test.ts` | Upload → job → worker → download; resume; silence fail; HD gate |
| `pdf/upload.test.ts` | Presign JSON, reject over ceiling / multipart, extract off the Vercel body |
| `process-job.test.ts` | Lease races, heartbeat, reclaim, skip ready sections, index-stable fan-out; normalized fallback text and engine ceiling in actual synthesis calls; Edge rolling pool claims over a stalled section and the no-deadline claim budget |
| `section-index.test.ts` | Five dummy synths; concat transcript always 0,1,2,3,4; `nextClaimableIndex` skips in-flight claims; rolling pool claims over a hung slot and honors `shouldStop` |
| `trigger-takehome.test.ts` | create / retry / takehome wake the VM worker; a failed POST stays queued; production without `WORKER_URL` is 503; extract does not leave the worker path |
| `takehome-dispatch.test.ts` / `takehome-worker-client.test.ts` | Worker POST; failed POST stays with the caller; production 503 without `WORKER_URL`; dispatch source never imports another host; HTTP retries |
| `worker/takehome-loop.test.ts` / `takehome-http.test.ts` | Per-job inflight + concurrency; health / auth / enqueue |
| `dispatch-extract.test.ts` | Extract Worker URL POSTs Cloudflare; local/tests extract inline |
| `mastering.test.ts` | default DFN wet 0 / podcast chain + 44.1 kHz mono 128 kbps loudnorm; Arthur gentle loudnorm −1.0 dBTP with no spectral EQ; fail-open; skip tiny / already-mastered |
| `mastering-loudness.test.ts` | ffmpeg smoke: delivery chain near −16 LUFS, true peak ≤ −1 dBTP |
| `voice-eq.test.ts` | shared curve before loudnorm; Arthur bypasses the curve; band centres within 1 dB; loudness and true peak unchanged; join stays filter-free |
| `fish-s2-cues.test.ts` | Official S2 allowlist strips unknown tags; length-scaled cap; reject prose rewrite |
| `concat-audio.test.ts` | `full.mp3` still uploads when enhance is skipped or throws; WAV sections crossfade |
| `crossfade-audio.test.ts` | 120ms equal-power overlap; 12ms mid-paragraph fade; edge-silence trim; clamp 80–150 |
| `normalize-speakable.test.ts` | Asterisks, editorial brackets, ALL-CAPS title, Roman section line; number / abbreviation backstop and idempotence |
| `mastering-isolation.test.ts` | No ffmpeg/torch/`mastering-worker` import from `src/app/api/**` |
| `stream-session.test.ts` | Cursor only after audible; concurrent reader; budget; small-engine ceiling in provider calls |
| `speakable-text.test.ts` | Attention page-1 + glued 4-page extract: emails/URLs/grants gone, Abstract+Introduction kept as their own paragraphs, no conference-to-EOF wipe |
| `narration-script.test.ts` | Fish `[long-break]` / `[break]` on headings and dense prose; tags for Fish / Edge; mid-comma decision; seminar prefix retired |
| `ssml-pauses.test.ts` | Fish pause tags → Edge-safe breaths (no `<break>`); XML escape; sparse/normal placement |
| `edge-tts.test.ts` | Edge SSML envelope has no custom `<break>` for Fish pause IR; silent socket after audio throws `Edge TTS stalled`; section chunk split presses sentence/paragraph boundaries, concatenates parallel chunk turns and strips inner ID3 tags, and re-speaks only the failed chunk |
| `schema-migrate.test.ts` | Second `ensureTtsJobColumns` on a current schema is `"hot"` |
| `document-formats.test.ts` | Charset/alias PDF MIME; magic-byte sniff; octet-stream presign allowed |
| `providers/index.test.ts` | A stored Google voice is refused; adapter resolution keeps stored legacy rows on their original engine |
| `stream-session.test.ts` | Cursor only after audible; concurrent reader; budget; Live resolves delivery pauses / titles / prefix |
| `narration-pace.test.ts` | 194 speech WPM → ~0.78; pause_ratio 0.13 does not force 1.0; clone/academic first section < 1 |
| `clone-sample-audio.test.ts` | Tiny WAV: high-pass / gate / normalize; mp3 passthrough |
| `clone-sample-quality.test.ts` | Injected metrics: phone fail, Wolfe/studio2 pass; threshold edges |
| `clone-sample-quality-metrics.test.ts` | Synthetic dry/wet PCM: RT60 + reverb proxy; WAV analyze vs mp3 null |
| Unit suites | pricing, audio-guard, catalog, session, rate-limit, … |
| `remote/remote-call-close.test.ts` / `remote-call-scale.test.ts` / `remote-invariants.test.ts` / `remote-book-path.test.ts` | Partial-index close and 14-day retention; event-sink outcomes; one flight per provider/book/section; a cancelled book makes zero new calls; drain restores with min 0; stale `s2-clone` rows settle locally |
| `capacity/warm.test.ts` / `api/capacity/warm/route.test.ts` | Pool mapping and holds; the route rejects a request with no session, does nothing on a proxy-header-only session, and accepts a guest cookie without synthesizing |

**Commands and scope (Implemented in `package.json`):** `npm test` / `npm run
test:run` (Vitest; at this refresh the tree has 370 `*.test.ts` files, 387
`*.test.ts/tsx/mjs` files under `src`, `scripts`, `e2e`), `npm run typecheck`,
`npm run lint`, Playwright specs under `e2e/` (`clip-slider`, `player-seek`,
`transcript`, `voice-flow`, `book-upload`, `live-generating`, `name-hint`,
`youtube-clip-picker`), plus `pytest` under `modal/` (10 top-level
`test_*.py` files, offline by `modal/no_live_modal.py`) and `scripts/kokoro`
(offline contract/server tests). CI (`.github/workflows/ci.yml`) runs
typecheck, lint, `test:run`, build, then the name-hint Playwright spec against
`next start`; `modal-tests.yml` runs modal pytest on changes to `modal/**`;
`android-apk.yml` builds a signed or debug APK under
`mobile/capacitor-android/`. Google Cloud TTS is never called. This audit
did not run any of them.

---

## 25. Environment & deployment knobs

### Required

```
SESSION_SECRET            # or INTERNAL_JOB_SECRET fallback
INTERNAL_JOB_SECRET
CRON_SECRET               # if you hit /api/cron/process-jobs
TURSO_DATABASE_URL
TURSO_AUTH_TOKEN
R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY
R2_BUCKET_NAME
NEXT_PUBLIC_APP_URL
WORKER_URL / WORKER_SECRET  # Production: https://worker.echomancer.xyz (take-home and extract)
EXTRACT_WORKER_URL / EXTRACT_WORKER_SECRET  # Cloudflare extract fallback when the VM POST fails
```

### Important optionals

```
FISH_API_KEY               # Clara, clones, leftover fish-narrator
EXTRACT_NODE_CONCURRENCY=1 # Warm VM extract children. Not a TTS slot. Default 1.
# EXTRACT_NODE_HANDOFF_SECONDS=75
# EXTRACT_CF_RESEND_SECONDS=45
# EXTRACT_NODE_HEARTBEAT_STALE_SECONDS=180
# EXTRACT_NODE_HARD_CAP_SECONDS=1200
# EXTRACT_MAX_ATTEMPTS=4 # Node, Cloudflare, and Vercel share this counter
# EXTRACT_CHILD_MEMORY_MB= # Optional old-space cap. Parent execArgv heap flags are kept.
# EXTRACT_CHILD_RECYCLE_MB=1024
# EXTRACT_CHILD_TIMEOUT_MS=600000 # Kill one hung extract and recycle the child. Stall poll owns the retry.
# Google Cloud TTS keys are unused. Stored Randolph books play saved audio.
# Clone generation has no character allowance.
# OMNIVOICE_TTS_URL / OMNIVOICE_TOKEN  # default clone engine when both are set
# TTS_QA_PROVIDER=local     # default. deepgram is opt-in. off skips QA.
OPENROUTER_API_KEY         # leftover catalog, opt-in deepgram QA, and the derived chapter overlay (same key on the VM)
# CHAPTER_ANCHOR_ENABLED=0          # opt out of chapter-overlay.json even when the key is set
# CHAPTER_ANCHOR_MODEL=qwen/qwen4-35b-a3b  # OpenRouter model for anchored chapter detection (#517)
# CHAPTER_ANCHOR_TIMEOUT_MS=30000   # 500–120000
# CHAPTER_ANCHOR_RETRY_MS=1500      # 0–30000, one retry on 429/5xx
# CHAPTER_ANCHOR_PACKET_CHARS=18000 # 1000–80000
# Overlay runs on the worker after concat; the drain retries a ready book with none.
# Wrangler vars for the Cloudflare extract Worker: WORKER_URL + WORKER_SECRET (or INTERNAL_JOB_SECRET)
#   → best-effort POST $WORKER_URL/drain after a read releases waiting take-homes (#516)
ECHO_OPERATOR_TOOLS=1      # production master switch for Fish markup
ECHO_OPERATOR_USER_IDS=    # preferred. user_* ids. Operator can read any job's markup.
ECHO_OPERATOR_EMAILS=      # only if users.email_verified = 1. Empty allowlist denies.
TTS_MASTER_SKIP=1            # disable full-book remaster
TTS_SECTION_MASTER=0         # packet-copy finish off; full loudnorm encode instead
TTS_MASTER_FULL_BOOK=1       # local opt-in when not on Vercel; pm2 sets this
TTS_MASTER_DFN=1             # opt-in DeepFilterNet3 (wet 0.4 unless TTS_MASTER_DFN_WET is set)
TTS_MASTER_DFN_WET           # default 0 = ffmpeg-only remaster; >0 enables DFN mix (0–1)
DEEP_FILTER_BIN              # set on the VM (`/usr/local/bin/deep-filter`); unused unless DFN is opted in
FFMPEG_PATH                  # Ubuntu apt on the VM
TTS_CONCAT_CROSSFADE_MS      # default 120; clamp 80–150; 0 = hard concat
TTS_MASTER_TIMEOUT_MS        # default 50 minutes
ECHOMANCER_SCRATCH_DIR       # default os.tmpdir()/echomancer; per-job finalize scratch
ECHOMANCER_SCRATCH_MAX_AGE_HOURS  # default 24; sweep deletes older job dirs
ECHOMANCER_SCRATCH_SWEEP_MS  # default 15 min (minimum 60s)
TTS_FINALIZE_TIMEOUT_MS      # default 6 hours; kills a stuck ffmpeg
AUTH_GOOGLE_ID / AUTH_GOOGLE_SECRET / AUTH_URL
MAX_UPLOAD_MB / NEXT_PUBLIC_MAX_UPLOAD_MB   # default 512
TTS_POLL_NUDGE_BUDGET_MS   # 0 in production (VM worker runs generation)
TTS_VM_WAVE_BUDGET_MS / TTS_TAKEHOME_FANOUT
TTS_* worker knobs (see §19)
TTS_PRICE_* / STREAM_MAX_AUDIO_SECONDS
NEXT_PUBLIC_STUDIO_ENABLED   # "true" enables Studio UI and APIs; unset/false keeps it hidden
KOKORO_GPU_URL / KOKORO_GPU_TOKEN / KOKORO_GPU_SCALEDOWN_SECONDS
KOKORO_GPU=0                 # Rollback: keep every Kokoro section on the CPU path
KOKORO_LOCAL_OPENER_URL      # Optional local ONNX daemon URL for Kokoro section 0 opener
KOKORO_TOKEN                 # Opener bearer when set; otherwise that voice's Modal token
ARTHUR_ENABLED=1 / ARTHUR_URL / ARTHUR_TOKEN     # British male Kokoro voice (stock weights, denoised pack)
ARTHUR_PROSODY_RULES=1       # Opt Arthur into Prosody G on torch; unset/0 leaves him on Track 8 (Drew stays on G)
OMNIVOICE_TTS_URL / OMNIVOICE_TOKEN              # Default clone GPU when both set
OMNIVOICE_SECTION_QA=0       # Turns off OmniVoice post-store transcript QA
STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET / STRIPE_PRICE_GO / STRIPE_PRICE_PREMIUM / STRIPE_AUTOMATIC_TAX
```

### Deploy notes

- `.gitignore` must **not** use a bare `auth` pattern — that hid `src/lib/auth/`
  and broke Vercel builds (`Module not found`). Use `/auth` for root SQLite only.
- `vercel.json` is the bare schema with no `crons`. Whole book is the VM worker
  behind Caddy (`WORKER_URL` → `src/worker/takehome-server.ts` on
  `127.0.0.1:8788`; the hostname in `AGENTS.md` is the operator's). Polls are read-only.
- `.github/workflows/deploy-contabo.yml` auto-deploys `echomancer-takehome` on
  pushes to `main`: it waits up to 20 minutes for `inflight=0` and
  `extractInflight=0`, refuses non-fast-forward remote states, updates `main`,
  runs `npm ci --omit=dev` when lockfiles change, restarts pm2, and verifies
  `/health` (#455).
- Android: `.github/workflows/android-apk.yml` builds `mobile/capacitor-android`
  on changes/pushes to that folder or manual dispatch (`npm ci` → `npx cap sync
  android` → Gradle release when `ANDROID_KEYSTORE_BASE64` is set, otherwise
  debug) and uploads the APK artifact. The Capacitor shell targets
  `https://echomancer.xyz`, package `xyz.echomancer.app` (v1.0.3); the older TWA
  `xyz.echomancer.twa` is separate. `public/.well-known/assetlinks.json` lists
  both packages and the proxy skips `/.well-known/`.
- [Service deploys](DEPLOYMENT.md#service-deploys) use GitHub Actions for
  Cloudflare Extract and the Modal CPU, Sowell, OmniVoice, and Kokoro GPU
  apps. The workflows run on `main` after successful push CI or by manual
  dispatch. Dispatch defaults to dry-run: offline pytest and bundle checks,
  plus private pack verification for selected builds that need it. A dry run
  starts no live services. Sowell deploys ONNX with four streams and leaves
  `DREW_ONNX_DIR` and `ARTHUR_ONNX_DIR` unset. Remote CPU synthetic smoke
  remains an operator step.
- Procedures live in `DEPLOYMENT.md` (Vercel + Turso + R2, service deploys, and
  the tagged operator fallback), `WORKER.md` (pm2
  worker, deploy and rollback), `mobile/capacitor-android/README.md` (APK), and
  `docs/*-runbook.md` (`cpu-modal`, `drew-walter-voice`, `heart-voice`,
  `sowell-voice`, `kokoro-local`, `kokoro-onnx`). This doc does not duplicate them.

### Observability (Implemented)

There is no third-party telemetry dependency in `package.json` (no Sentry or
OpenTelemetry). What exists:

- `GET /api/health` (`src/app/api/health/route.ts`): `healthy` (200) when
  Turso answers `SELECT 1` and R2 is configured, else `degraded` (503). It
  returns no per-service detail.
- Worker `GET /health` (inflight, concurrency, uptime, extract inflight) and
  `GET /ready` (200/503) on the take-home worker.
- `POST /api/log`: browser error reports, rate-limited and fail-open.
- `remote_calls` rows: every remote flight and its outcome is persisted by
  the event sink in `src/lib/remote/reconcile.ts` → `persistRemoteEvent`
  (`src/lib/remote/store.ts`); open calls are re-hydrated on worker start.
  Closing an open row writes both `status` and `outcome`, so a later close
  reads the partial open indexes (`ended_at IS NULL`) instead of every
  historical `started` row. Join rows store `ended_at`. Worker reconcile
  repairs leftover closed-`started` rows and stale joins in batches, then
  deletes terminal rows older than 14 days in bounded batches. Open calls
  stay.
- `usage_logs`: telemetry, one `takehome_complete` row per finished book and one
  `reader_generated` row per generated reader chunk. Billing migration adds a
  unique partial index on `(user_id, reader_key)` where `reader_key` is the
  serialized pair of opaque session and chunk IDs. Reader rows leave `job_id` null.
  `reserveReaderChunk` checks the effective plan and the account reconciliation marker,
  then one write batch removes expired holds, conditionally inserts a
  `reader_reserved` row against booked + held characters, and returns the
  decision. On refusal, retry a sentence prefix fitting `remainingChars` or
  stop with `PLAN_HOURS_EXHAUSTED` and `/pricing`. Premium has no ceiling.
  `renewReaderChunk` extends the shared TTS lease. `completeReaderChunk`
  changes the held row in place, keeping its UTC admission month and storing
  measured fractional seconds separately from character-based quota. A false
  result means no new commit: check for replay before delivery. Release deletes
  only the caller's uncommitted token. No provider call runs inside a transaction.
- The web guard is a preflight. `reserveBookUsage` makes the final decision on
  frozen text before synthesis. A single write batch checks the worker lease,
  removes only that job's old hold, and reserves the full book against the
  same generated + held character total as readers. A completed job never
  pays twice. All limits come from the effective plan, including Premium.
  Database time governs expiration. A heartbeat extends a live hold; yielding
  keeps the last expiry. Reclaim or another wave checks the current UTC month
  again. A wave crossing midnight without re-admission still settles in its
  admission month. A stale month or invalidated reconciliation marker during
  admission fails closed. Retry after refreshing the ledger.
- Billing migration installs job triggers: failure, cancellation and soft
  deletion release `takehome_reserved`; the first ready update converts it
  to `takehome_complete` atomically, even for sections-only publication.
  A failed conversion rolls back the ready update. `usage_reconciled` avoids
  historical book scans on each reader sentence. The first account use repairs
  missing legacy completions; imports, unmetered ready transitions and owner
  changes invalidate that marker.
- Server logs are `console.*` lines with `[takehome-worker]`, `[remote]`,
  `[section-master]`-style prefixes, read through pm2 logs on the VM and
  Vercel function logs.
- Generate secrets with any CSPRNG (`openssl rand -hex 32` or PowerShell
  equivalent); they are not vendor API keys.

---

## 26. Invariants checklist

1. **Identity is server-minted.** Cookie/header always re-verified with HMAC.
2. **Wrong owner → 404** on jobs/storage (not 403).
3. **Job create never synthesizes.** The VPS worker does. Polls do not synthesize.
4. **Lease token gates all take-home progress writes.**
5. **Silence is failure.** Preview / sections / stream windows all guard.
6. **Stream cursor advances only after audible bytes.**
7. **Shared PDF folders survive** until the last sibling job is deleted.
8. **Accent variants are Gemini-only;** style prompts only for vendors that honor them.
9. **OpenRouter `pricing.prompt` is untrusted** without override / plausibility window.
10. **`/api/storage` is the only browser file path** — ownership checked every time. A playback `Range` is a same-origin 206, capped at 256 KiB when the request is open-ended or larger. A later range stays on that URL; redirecting it makes Chrome raise a network error and the player returns to 0:00. `full.mp3` playback is served after a leading ID3 tag so a seek to zero does not read the chapter tag; the stored object is unchanged. A request with no `Range`, and a named download, 302 to a presigned R2 URL. Finished-book downloads use a presigned `download_url` minted on the owned job routes.
11. **Document bytes never enter a Vercel function body.** Browser PUTs to R2. Extract runs on the VM child first, then Cloudflare, then Vercel.
12. **ffmpeg / torch / deep-filter stay off the Vercel hot path.** Whole-book remux / crossfade / podcast delivery chain run on the VPS worker (fail-open). DeepFilter is env opt-in. The clone GPU is Modal, not the VM and not Vercel.
13. **`WORKER_CONCURRENCY=1`** until a full book masters without the OOM killer.
14. **`ready` means every section index.** A hole is `failed`, progress under 100, audio kept. `download_url` is ready-only.
15. **No app character allowance on clones.** Usage accounting cannot refuse a book. Provider auth, quota, and billing errors still can.
16. **Clone cache identity includes the engine variant.** An OmniVoice take is not stored under a Fish key.
17. **A clone book does not change narrator.** Drama 3 is not called. Fish is a primary engine (`CLONE_TTS_PROVIDER=fish` or a stored `fish` pin), not a fallback. A book pinned to the removed engine whose sections are all stored still assembles. A retry or failed section that still has its stored take is remastered. A book that still needs a section spoken fails without rewriting `provider_pin`, and retry of that unfinished book is refused on the same rule.

---

## 27. Glossary

| Term | Meaning |
|------|---------|
| Catalog voice | Our card id (`or:model:voice[:locale]`) |
| Provider voice | Upstream voice id sent to TTS |
| Directed input | Accent instruction embedded in Gemini `input` text |
| Tick | One leased synthesis pass (N sections) |
| Wave | Several ticks inside one function invocation |
| Lease | `processing_lease_token` + expiry claiming a take-home job |
| Nudge | At budget 0: library list may release expired leases; the player poll does not. Neither synthesizes. A non-zero budget is the old path that also runs a short wave. |
| Segment | One stored take-home section in `segments_json` (map by index) |
| Frozen script | `audiobooks/<jobId>/speakable.txt` + `sections.json` written once per take-home job |
| Fan-out | Parallel section calls. Direct Fish is capped at 4 or 5. An OmniVoice book sends the opening sections alone, then a batch. |
| Stream budget | Char/time cap for live listen |
| HD gate | Soft block for MiniMax-class voices |

---

## 28. Cost, scaling & prewarm

Nothing in code keeps a container running. Every Modal app is declared with
`min_containers: 0` (`modalAppRegistry`; `modal/omnivoice_contract.py`,
`modal/sowell_worker.py`,
`modal/kokoro_gpu_worker.py`, `modal/cpu_worker.py`). A warm
container exists only while a request, a book, or a short warm hold is using
it, and then scales to zero after its scaledown window.

### Fleet caps (Code default)

| App | Min | Max | Scaledown | Notes |
|-----|-----|-----|-----------|-------|
| `echomancer-omnivoice` (L4 default, A10G allowed) | 0 | workspace account limit | `OMNIVOICE_SCALEDOWN_SECONDS`, default 10 s (clamp 2–10) | Default clone GPU when configured. Live autoscaler is not verified here. |
| `echomancer-sowell` (CPU Kokoro) | 0 | workspace account limit | default 5 s (clamp 2–1200) | Drew, Arthur, Walter, Esther (opener + CPU fleet). |
| `echomancer-kokoro-gpu` (L4 GPU Kokoro) | 0 | workspace account limit | `KOKORO_GPU_SCALEDOWN_SECONDS`, default 5 s (clamp 2–1200) | Optional L4 fp32 handoff for every Kokoro book when `kokoroGpuEnabled()` is true. Section 0 is the first POST and restores the snapshot (`modal/kokoro_gpu_worker.py`, #440, #452, #453). |
| `echomancer-cpu` (CPU) | 0 | workspace account limit | 10 s | Mastering, Whisper for engines that still transcribe, join, extract, and OmniVoice clone reference cutting (`reference`, #426) when `CPU_RUNNER=modal`. The five-minute New Book warm is a worker keepalive when the worker is told this window. |

### Remote calls — `src/lib/remote/layer.ts` (Implemented)

Calls to the paid remotes go through the remote-call layer. It tracks one
flight per provider, book, and section (`remote_calls`) so a restart can
rejoin a call that is still running and so Stop can cancel it. It does
not price a call and it does not refuse one for spend or elapsed time.
A second start of the same section joins the running call. A stopped book
is refused. The Stop button (`POST /api/jobs/[id]/cancel`) and
`DELETE /api/jobs/[id]` call `stopBookRemotely` (`src/lib/remote/stop.ts`),
which refuses new remote calls for that book in this process and asks the
worker to drain the calls it holds (`requestBookDrain`). Per-book Kokoro
lane fair-share (`planKokoroBookLanes`) is isolation, not a spend cap.
Per-call HTTP waits, function timeouts, and retry ceilings stay.

### Prewarm and capacity warm (Implemented)

- **Capacity warm** — `POST /api/capacity/warm` (`src/app/api/capacity/warm/route.ts`,
  client `src/lib/capacity/client.ts`, policy `src/lib/capacity/warm.ts`).
  Requires an existing `ec_session` cookie. `poolsForWarm` maps the reason:
  a voice page with a `clone:` voice → nothing (a preview is a stored MP3;
  a clone GPU warm is not called); a Kokoro voice → `kokoro`; book
  create → `cpu` (plus `kokoro` for a Kokoro voice). A saved clone still
  posts that create warm, and a clone id on create warms only `cpu`.
  The shared pools do not warm OmniVoice. A saved clone uses
  `POST /api/capacity/omnivoice-warm` (`src/lib/tts/omnivoice-prewarm.ts`):
  Vercel posts the take-home worker (`WORKER_URL` or `TAKEHOME_WORKER_URL`,
  plus `WORKER_SECRET`, `TAKEHOME_WORKER_SECRET`, or `INTERNAL_JOB_SECRET`).
  It does not read `OMNIVOICE_TTS_URL` or `OMNIVOICE_TOKEN`, and those stay
  on the worker. `unconfigured` is only a missing worker address, logged as
  `hasWorkerUrl` and `hasWorkerSecret`. The worker then posts one
  `{warm:true}` on `OMNIVOICE_TTS_URL`. A page open pings for 60s after
  the container answers; an explicit select, upload, or Make pings for
  2.5 minutes. Hiding or closing the tab stops those pings. One claim per
  person per 3 minutes. The warm `remote_calls` row stores `call_id` when
  Modal sends it. A probe that does not answer keeps that claim. An 8s
  dispatch timeout still drops it so the next warm is not blocked.
  Stock and other no-op requests do not use the 4-per-10-minute budget.
  The route and the worker log `[omnivoice-warm]`, and the Modal POST is a
  `remote_calls` row with `path` `warm` (provider `omnivoice`; `est_cost_usd` is not used to price or refuse it).
  If the book starts and this process has no live browser warm, it does
  not post a separate `{warm:true}`: section 0 restores the GPU. An
  in-flight or still-ready browser warm is joined. It does not post a
  second while that one is open.
  `scaledown_window` stays at most 10s and `min_containers` stays 0.
  A clone book does not gain a stock-voice warm from create.
  Each clone stores one aligned OmniVoice reference. It runs from the first
  transcribed word to the last sentence end (. ? !) within 20 s, plus the speaker's
  own pause up to the next word. With no sentence end in that window it ends
  on the last word that fits and its pause; a sample that ends inside the cap
  is used whole up to its last sentence end. The transcript is exactly the
  words in the cut, and no rule depends on the sample being 20 s. The worker
  keeps upstream's prompt preprocessing on. Pace is one number per clone,
  `cloned_voices.omnivoice_pace`: the worker's duration estimator on the clip
  against the estimator on the whole sample, preprocessed alike, measured once
  at reference build by the worker's pace call. A whole-sample cut is pace 1
  with no call. The request `speed` is that pace, clamped to 0.75-1.0. A
  missing pace rebuilds the row, and a failed measurement is not stored. A
  book does no pace work. Alignment
  allows 120s and one retry; a miss uses the proportional silence trim
  and logs a warning instead of failing the book. Audio is decoded to
  WAV before Cohere Transcribe 2 Nano. The
  stored 0.85 clone default is not applied. A different stored
  speed is a choice and can only slow that pace. The value is named
  in `omnivoiceCacheVariant` (`-trim-ref6-pe-...-spd`). `omnivoiceTakehomeSectionCacheKey`
  is the key the wave writes and the per-section publish reads, so a stored
  0.85 or 1.0 cannot miss that take. The body is the frozen section
  passed through `normalizeNumbersAndAbbreviations`
  (`omnivoiceSpokenSection`). Fish performance tags are not included,
  and the cache key uses that string. Transcript QA is
  `enqueueOmniVoiceSectionQa` after the section row is stored. It is a
  process-wide queue of one or two local Whisper jobs, shared by every
  book. A full queue logs `qa skipped: queue` and does not wait. The
  stock `TTS_SECTION_QA_ENABLED` flag does not apply;
  `OMNIVOICE_SECTION_QA=0` turns it off. A failed section is rendered
  once more. `takehomeLeaseHeld` is checked before `synthesizeOmniVoiceBatch`
  and again before the upload. The section object is written only while
  that token still matches, and the same write sets `durationSeconds` on
  the section plus `updated_at`. A lost lease returns without uploading.
  A 429 (`OmniVoiceBusyError`) waits and posts again, up to three times
  (`OMNIVOICE_QA_BUSY_BACKOFF_MS`, default 30s); that wait does not mark
  the section retried. `isEmptyOrSilentAudio` and `durationDrift` run on
  the replacement. A long OmniVoice take is accepted. A rolling
  `full.mp3` whose join count already includes the section, or a ready
  book whose `audio_storage_path` is `full.mp3`, is not rewritten. The
  file is replaced when `playback_positions` has not reached that index.
  `echomancer-omnivoice` must be
  redeployed before `generate(speed=)` runs; the aligned reference does
  not need that redeploy. Cancel and drain abort the book's in-flight
  fetches. A follow-up that then finds the lease gone is caught on that
  job, so the worker process stays up.
  Every OmniVoice call carries one page of sections. The head dispatch —
  the one that renders the lowest missing index, the section the listener
  is waiting on — goes alone, whatever that index is. It is not "section
  0": when section 0 is already stored, the next tick's head is
  section 1, and batching it with 2–6 stalled playback right after the
  ~7.8 s opening on `job 252d55ad` (a batch returns only when every row
  finishes). Every later dispatch sends `OMNIVOICE_BATCH_SIZE` rows
  (default 6, max 8, the container's `BATCH_MAX`) in one `generate`, which
  upstream decodes as one batch across rows — the parallel path that a
  per-section POST loop was paying for one at a time (85 s across five
  sections on that job). By then the head section is already rendering or
  stored, so a full section is buffered behind the playhead. The chain
  counts GPU batches, not stage calls, because a cache-only stage call
  never touches the GPU. Each of the first `OMNIVOICE_OPENING_SOLO_SECTIONS`
  (2) files is playable as soon as it is stored. The container pause-caps
  and fast-encodes a single delivery MP3 and returns `premastered` +
  `pauses_capped` + recipe `omnivoice-fp16-step16-trim-p15-25j0.1-t-edge55`
  + `edge_trim: "edge55"` (#485, #508): internal gaps capped at −40 dB,
  edges trimmed at −55 dB RMS with 50 ms lead / 200 ms release, a single
  44.1 kHz mono 128 kbps loudnorm-compatible lift and −1.5 dBTP limiter.
  Those takes are published as-is on the worker (no Contabo pause-cap or
  podcast chain). A **pause-capped** take whose recipe and edge-trim marker
  both miss that name is refused rather than stored under `-edge55`; a take
  the worker pause-caps itself (older container) is still stored. A response
  without `premastered` falls back to local `masterSectionBuffer` (podcast
  chain) on the opening sections. A WAV opening that cannot be mastered stays
  on the CPU master queue. Later sections master on the CPU path unless the
  take is `premastered`. A cached take has a sidecar
  `tts-cache/<key>.premastered` that lets it skip mastering; batch cache
  writes run together. The container keeps a small LRU of
  `create_voice_clone_prompt` results keyed by reference bytes + transcript,
  and the pace call warms the same LRU key section 0 reads (#491). Section 0
  packs at 300 characters (`OMNIVOICE_OPENING_SECTION_CHARS`), section 1 at
  700 (`OMNIVOICE_SECOND_SECTION_CHARS`), later sections at
  `omnivoiceSectionChars`.
  The reference download and
  the GPU warm start together at the beginning of the tick. Prepared
  reference bytes stay in a small in-process cache keyed by the stored
  clip, so a later book for the same clone does not download that MP3
  again. The reference log times `ref_ms` and `warm_ms` on separate
  clocks. A restore that is already in flight is joined immediately
  before the section POST, including after the tab hid, so the head
  section uses that container. The next call starts once the previous body has been read
  and the rows are audio, before pause capping and the cache write. The
  download is not overlapped: `@modal.concurrent(max_inputs=1)` is still
  that input until the body arrives, and a second POST then opens another
  container, so batching is what widens a call.

  A long row is split by this worker, not upstream. Upstream's long-form
  path is wrong for a book on both ends: `chunk_text_punctuation` treats
  `.,;:!?` — commas included — as split points, and `cross_fade_chunks`
  ramps each piece's tail to **zero**, inserts 0.1 s of digital zeros
  (`silence/3` of its 0.3 s default), then ramps back in. That is the
  0.09–0.12 s / −180 dB dip heard 11–14 times per section on `job 252d55ad`.
  Rendering the row as one pass instead is worse: the same payload and seed
  measured **0.981** Whisper similarity with upstream's chunking and
  **0.013** as a single 172 s pass. So `_render` plans pieces at **sentence**
  boundaries (`plan_pieces`) with `PIECE_TARGET_S` 15 s and `PIECE_MAX_S`
  25 s, sized from the model's own duration estimate so the window follows
  the reference's pace. Pieces go out as rows of the same `generate` (in
  pages of `BATCH_MAX` when a section splits wider than that), and
  `join_pieces` joins them with an equal-power `cos`/`sin` crossfade
  (`crossfade_gains`) over the same 0.1 s window, so the boundary sums
  instead of dipping. Per-piece `fade_duration`/`pad_duration` are passed as
  0 so a piece arrives at full level. A non-final piece loses the breath
  after its last word (`trim_trailing_tail`, suffix `-t`): the 0.3–0.45 s
  breath at 4–8 dB under speech is found by frame RMS (90th percentile =
  speech level, median of last 0.5 s = tail) and cut to one 0.1 s crossfade,
  never the final piece. One 8 ms de-click fade covers the joined row's
  outer edges (#508 — an earlier 0.1 s outer fade ramped through live
  speech). The 0.1 s join window is unchanged. Upstream's gate (`audio_chunk_threshold`) is derived per call
  from the longest piece (`_no_split_threshold`), because its estimate is
  relative to the reference and a fixed value could let a piece reach its
  comma splitter. The piece recipe is `omnivoiceCacheVariant`'s
  `-p15-25j0.1-t-edge55`, so a take from the stitched, single-pass, or
  `-edge55`-less recipes is not replayed. Publishing
  still runs beside that one follow-up. A master or the final concat that
  times out at CPU accept is watched for about 12s (`CPU_LATE_OBJECT_MS`),
  including an accept that has not heartbeated yet. It is published when
  `sections/NNNN.mp3` or `full.mp3` was written after that attempt's
  `started_at`. A new claim clears `started_at`, so a file from the
  previous take does not match. A file left by an earlier take stays
  `mastering`. A cold CPU
  pool masters one section at a time. `live/NNNN.mp3` is one playlist
  entry per section. Those writes share the live-join queue, and a folded
  join does not run once that playlist exists. An OmniVoice attempt updates
  the row it started (`ended_at`, `call_id`) instead of inserting a 0ms
  success sibling.
  Holds are short:
  `cpu` 300 s and `kokoro` 25 s, and `KOKORO_WARM_CONTAINERS` is 1.
  The worker's `/capacity-warm` route sends a warm request for cpu/kokoro.
  A hold does not change `min_containers`.
  Opening `/` or `/dashboard/voice` with a stock Kokoro voice also posts
  `/api/capacity/kokoro-warm`. The worker holds that one container for
  `KOKORO_WARM_HOLD_MS` with tab-scoped pings (`/kokoro-warm`,
  `/kokoro-warm-stop`). A clone does not use this route.
- **Clone pool prewarm on catalog** — `/api/tts/voices` does not prewarm a
  clone pool. Preview Play does not either. The catalog does not start a GPU
  restore.

A clone preview plays a stored Fish-baked file once it exists, or the stored
sample for a local `omni:` id. It does not start the GPU (§1.3).

### Not verified

Real per-call prices, live scaledown windows, and current monthly spend are not
in this repo.

---

## 29. Known limitations

- **One take-home worker.** Whole-book generation, extract, and
  drain all run in one pm2 process (`src/worker/takehome-server.ts`). If it is
  down, books queue and no generation runs. Restart and rollback are in `WORKER.md`.
- **OmniVoice books share the configured GPU fleet.** A cold container pays
  snapshot restore time. Snapshot coverage of the live image was not verified.
- **Edge TTS is unofficial.** Stored Andrew/Ava/Libby/Ryan/Michelle books use
  the Edge Read Aloud websocket (`src/lib/tts/edge-tts.ts`), which has no SLA
  and can break when Microsoft changes the handshake.
- **Paradee is kept for one stored id.** Only a stored `echomancer-andrew`
  book reaches `src/lib/tts/providers/paradee.ts`.
- **Vercel body size.** Uploads go straight to R2 by presigned PUT, so the
  ~4.5MB function body limit applies only to JSON routes.
- **Fixed-window rate limits.** `rate_limits` counters allow a burst at a
  window edge; `storage-read` and `client-log` fail open when Turso fails.
- **Guest library is cookie-bound.** An `anon_*` library lives only in this
  browser's `ec_session` cookie (1 year). Signing in merges it into the
  account (`mergeAnonymousOwnership`); clearing cookies or signing out before
  that loses access to it.
- **Incomplete books fail.** A book with any missing section is published
  `failed` with its sections kept; job `75944dc9` was not regenerated.

---

## Remote calls

Fish, Kokoro (Drew, Esther, Walter, Arthur), the Kokoro L4, OmniVoice,
Modal CPU, and clone previews enter through `src/lib/remote/layer.ts`.
One flight per provider, book, and section: a second start joins the
running call or is refused while that call is still live. Stop and
`DELETE /api/jobs/[id]` call `stopBookRemotely`, which refuses new remote
calls for that book and asks the worker to drain the calls it holds.
OmniVoice fetches are aborted in this process. Leftover `s2-clone` flight
rows are still readable and are settled locally. The worker does not call
a removed clone control endpoint.

Startup reloads an open flight only when it started inside the existing
per-call kill. A Kokoro or CPU row with no function-call id is not
reloaded: that HTTP call died with the process. Nothing in that window
refuses a call for spend or elapsed time. `est_cost_usd` stays on the
table and new rows write null.

The registry (`modalAppRegistry`) describes the Kokoro and Modal CPU apps.
Each has `min_containers: 0`. Startup and the hourly pass load the newest
row per `flight_key`.

## Related reading order (first week in the codebase)

1. `src/proxy.ts` → `lib/auth/session.ts` → `lib/auth/guard.ts`
2. `app/api/pdf/upload/route.ts` → `lib/jobs/dispatch-extract.ts` → `workers/extract`
3. `app/api/jobs/route.ts` → `lib/jobs/takehome-dispatch.ts` → `lib/jobs/serialize.ts`
4. `lib/tts/catalog/*` → `lib/tts/providers/{sowell,drew,arthur,heart,omnivoice,fish,edge,paradee}.ts` (Edge and Paradee are legacy)
5. `lib/tts/stream-session.ts` + `app/api/jobs/[id]/stream/route.ts`
6. `src/worker/takehome-server.ts` + `WORKER.md` + `lib/tts/process-job.ts` (claim → frozen-script → synthesizeSection → remux)
7. `modal/omnivoice_contract.py` for the default clone app. A stored `modal` pin remasters a section that still has its stored take, and fails an unfinished book only when a section has no stored audio left.
8. `app/dashboard/{voice,queue,player}` with `lib/ux-copy.ts` open beside them
9. `src/test/harness.ts` + `src/test/acceptance/book-path.acceptance.test.ts`

*Document tracks Echomancer v2 source as of 2026-12-28 (`d790899a`, #520):
Next.js on Vercel, Turso + R2, the pm2 take-home worker behind Caddy
(auto-deployed from `main` via `deploy-contabo.yml`), Stripe subscriptions
(Standard / Go / Premium), Library folders, flag-gated Studio
(`NEXT_PUBLIC_STUDIO_ENABLED`, default off), the Capacitor Android app
(`mobile/capacitor-android`, v1.0.3) and TWA asset links, Modal apps
`echomancer-omnivoice` (default clone GPU when configured, min 0 / no
app-side max), `echomancer-sowell` (CPU Kokoro, min 0 / no app-side max),
`echomancer-kokoro-gpu` (L4 GPU Kokoro, min 0 / no app-side max), and
`echomancer-cpu` (CPU, min 0 / no app-side max), derived OpenRouter chapter
overlay (`chapter-overlay.json`, Qwen4), anchored read-along timing, and Fish
for leftover Fish-id clone previews and stored Clara books. Drew, Esther
(`heart`), Arthur (`arthur`, stock Kokoro, denoised pack) and Walter (`sowell`) are the four
Kokoro voices; George is retired. Edge serves stored legacy books (and
Ava/Libby until Esther is configured); Paradee serves stored Echomancer
Andrew books only. Live deploy overrides and unverified gaps are in "How to
read claims" at the top. Job `75944dc9` was not regenerated.*

### Browser reader playback (Manifest V3)

`extension/build.ts` bundles four UI/runtime entry points and the local PDF
worker. On an explicit PDF request the service worker gets the active tab URL,
checks file access and passes it only to the offscreen document. Page one (or
the requested page) begins playback before the next page is requested.
The content script owns
DOM ranges and the closed shadow dock. The popup supplies toolbar actions,
permission disclosure and account controls. The worker uses the exact identity
callback, PKCE S256 and rotating credentials, restricts local storage to trusted
contexts, and only supplies access tokens to the popup and offscreen document.
One AUDIO_PLAYBACK document owns playback across navigation and service-worker
restarts. It splits with `sentenceSpans`, POSTs the opening sentence with a
UUID, then sends original offsets and text to `/seek` on demand. Multipart
payloads use byte lengths, not text scanning. Only the current read retains
clips; the queue targets one successor plus measured synthesis latency at the
selected playback rate. See `extension/README.md` for testing and limitations.

On pause, the extension saves the sentence index and element playhead before
publishing paused state. `checkpoint.ts` keeps only the current read in
extension-origin IndexedDB, using Web Crypto AES-GCM with a fresh IV per
record and a session-only key. The offscreen document rebuilds the source,
voice, server session, playback rate and clips on its first command after
eviction. The worker broadcasts only an opaque ID. Content scripts request
text only while visible and discard stale responses on visibility changes.
Disconnect invalidates earlier rotations and clears credentials locally before
attempting remote revocation; failure is disclosed in the popup.
