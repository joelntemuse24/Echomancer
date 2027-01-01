# Echomancer Deployment Guide

Documents → audiobook on **Vercel** + **Turso** + **Cloudflare R2**. All TTS goes through **OpenRouter**.

## Architecture

```
Browser → Vercel (Next.js)
            ├── Turso (jobs, uploads, usage, rate limits)
            ├── R2 (uploaded text + audio sections + full book)
            ├── Fish Audio (Live Listen / Live Stream)
            └── Always-on VM worker (Whole book)
                    ├── same Turso + R2 + FISH keys
                    └── POST /jobs → runTakehomeUntilSettled
```

| Path | Flow |
|------|------|
| Live Listen | Vercel `GET/POST /api/tts/live` → Fish HTTP chunked |
| Live Stream | `POST /api/jobs` → player → `GET /api/jobs/[id]/stream` (Vercel) |
| Whole book | `POST /api/jobs` (enqueue + `POST $WORKER_URL/jobs`) → VM `runTakehomeUntilSettled` → sections on R2 → `full.*` |

Job creation never synthesizes. The VM worker is the durable host. Vercel
`/api/cron/process-jobs` and `/api/jobs/[id]/process` remain operator
fallbacks. Document extract is `POST $WORKER_URL/extract` on that same VM.
Cloudflare is the fallback when the VM is unreachable. See [WORKER.md](WORKER.md).

## Prerequisites

1. Vercel account
2. Turso database (`TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`)
3. Cloudflare R2 bucket + API tokens
4. OpenRouter API key with speech model access

## Environment variables

### Required

```bash
SESSION_SECRET=...               # Signs session cookies — see "Sessions" below
AUTH_SECRET=...                  # Optional; Auth.js reuses SESSION_SECRET
AUTH_GOOGLE_ID=...               # Google OAuth client id
AUTH_GOOGLE_SECRET=...           # Google OAuth client secret
AUTH_URL=https://echomancer.xyz  # Canonical origin for Auth.js callbacks and emailed links
RESEND_API_KEY=...               # Optional: email sign-in links (with AUTH_EMAIL_FROM)
AUTH_EMAIL_FROM=...              # e.g. Echomancer <login@echomancer.xyz>, Resend-verified domain
INTERNAL_JOB_SECRET=...          # Protects /api/jobs/[id]/process
CRON_SECRET=...                  # Protects /api/cron/process-jobs
OPENROUTER_API_KEY=...           # VM worker: section transcript QA (deepgram provider only)
FISH_API_KEY=...                 # Clones, Live Listen, direct Fish take-home
WORKER_URL=https://worker.example.com  # Always-on Whole-book VM
WORKER_SECRET=...                # Shared with the VM (or reuse INTERNAL_JOB_SECRET)
TURSO_DATABASE_URL=libsql://...
TURSO_AUTH_TOKEN=...
R2_ACCOUNT_ID=...
R2_ACCESS_KEY_ID=...
R2_SECRET_ACCESS_KEY=...
R2_BUCKET_NAME=echomancer-audio
NEXT_PUBLIC_APP_URL=https://your-domain.com
```

Generate the secrets with `openssl rand -hex 32`.

### Optional

```bash
GEMINI_API_KEY=...
XAI_API_KEY=...

# Uploads (keep both in sync — the second is what the UI can read)
MAX_UPLOAD_MB=512
NEXT_PUBLIC_MAX_UPLOAD_MB=512

# Workers
# TTS_SECTIONS_PER_TICK=8        # Edge claim budget. Kokoro lanes ignore it.
TTS_WORKER_WAVE_BUDGET_MS=240000
TTS_VM_WAVE_BUDGET_MS=900000
TTS_CRON_JOBS_PER_RUN=3
TTS_LEASE_TTL_SECONDS=90
TTS_POLL_NUDGE_BUDGET_MS=0        # Production: polls are read-only (hard-capped at 45s if set)

# Always-on VM (Whole book) — see WORKER.md
WORKER_URL=https://worker.example.com
WORKER_SECRET=...

# Stream + pricing
STREAM_MAX_AUDIO_SECONDS=3600
TTS_PRICE_MARKUP=2.0
TTS_PRICE_FIXED_EUR=0.5
TTS_USD_TO_EUR=0.92
TTS_MIN_PRICE_EUR=1.99

# Storage (local only when R2 unset)
STORAGE_PATH=./data/storage
R2_PUBLIC_URL=...
```

### Subscriptions (Stripe)

Signed-in users buy Go or Premium in Stripe-hosted Checkout and manage their
subscription in the hosted Customer Portal. Signed webhooks sync the plan to
their Echomancer account.

#### Stripe Dashboard setup (test and live)

- **Products:** create separate Go and Premium products with one recurring EUR
  monthly price each: Go €8, Premium €16. Copy the `price_…` IDs; leave the free
  Standard plan in Echomancer. Set up both Stripe modes independently.
- **Business and Checkout:** set the public business name, support details,
  terms URL, and privacy URL. Enable cards and the wallets you want to offer
  (Apple Pay / Google Pay appear on eligible devices). Configure Stripe's
  customer emails for receipts, failed payments, and card authentication.
- **Billing recovery:** choose Smart Retries or a custom retry schedule and set
  the final subscription action when retries are exhausted. Verify the payment
  recovery emails and final status in test mode.
- **Customer Portal:** enable payment method updates, invoice history, and
  cancellation (choose immediate or end of period). Enable subscription
  updates and allow both Go and Premium prices. Choose and test the proration
  policy for upgrades and downgrades, including when credits or charges apply.
  Pricing's “Change plan” and “Manage subscription” buttons open this portal.
- **Optional Stripe Tax:** set the business origin/address to Ireland and add
  the tax registrations that apply to your business and sales. Set each price's
  tax behavior explicitly: inclusive keeps the advertised amount tax-inclusive;
  exclusive adds applicable tax on top. Match this choice to the prices shown
  in Echomancer, then test Checkout totals before enabling automatic tax.

#### Vercel environment and webhooks

```bash
STRIPE_SECRET_KEY=...           # API secret key for the target Stripe mode
STRIPE_WEBHOOK_SECRET=...      # Signing secret for this mode's endpoint
STRIPE_PRICE_GO=price_...      # Go, EUR monthly
STRIPE_PRICE_PREMIUM=price_... # Premium, EUR monthly
# STRIPE_AUTOMATIC_TAX=1       # Optional; off when unset
```

Use a consistent set of keys and price IDs per environment. The webhook maps
prices to plans using the configured IDs. Keep secrets in Vercel and keep
Preview on test mode with separate billing data: Stripe customer IDs stored by
Echomancer are mode-specific. Set `AUTH_URL` (or `NEXT_PUBLIC_APP_URL`)
to the deployment’s canonical app origin for all Stripe return URLs. Local
development defaults to `http://localhost:3000` when neither is set.

Create a Stripe webhook destination at
`https://sonalit.io/api/billing/webhook` for Production, and use the target
test deployment's origin plus `/api/billing/webhook` for test deliveries. Use
an endpoint reachable by Stripe, pin its API version, and subscribe to:

- `checkout.session.completed`
- `customer.subscription.created`, `customer.subscription.updated`,
  `customer.subscription.deleted`, `customer.subscription.paused`,
  `customer.subscription.resumed`
- `invoice.paid`, `invoice.payment_succeeded`, `invoice.payment_failed`,
  `invoice.payment_action_required`

Use each destination's own signing secret. Monitor delivery failures and alert
on `[billing] NO_MATCH`: Stripe can receive a 2xx even when an event could not
be applied to an account. Correct the customer-to-user mapping and resend an
unmatched event from Stripe; the app does not mark it as processed.

Stored customer ids must start with `cus_` and subscriptions with `sub_`. A
leftover customer or subscription id from the Polar period (UUIDs) is treated
as stale: pricing offers a new Stripe Checkout instead of a portal session, the
portal returns `NO_BILLING_ACCOUNT` without sending the id to Stripe, and a new
Stripe subscription replaces the stale rows. An existing paid plan or manual
grant already stored on the account keeps its entitlement until its own expiry
while the new Checkout is open. Before
cutover, check the records of any known manual grants on accounts with
previous customer, subscription, or event history. If a grant is
independently confirmed, record its plan and expiry in `billing_grant_plan_id`
and `billing_grant_renews_at` after the billing schema is initialized. Do not
infer manual grants from billing-owned plan fields alone.

#### Post-merge QA (test mode)

1. On a test-configured deployment of the merged build, sign in with a test
   account. Start Checkout from `/pricing`, back out, and confirm the account
   stays on Standard. Complete a new test Checkout and confirm the return to
   the dashboard, successful webhook delivery, and the plan and quota on the
   dashboard and pricing page after refresh.
2. Open the Customer Portal, update the card, view the invoice, switch Go ↔
   Premium, and confirm the expected proration and plan in Echomancer. Cancel
   and check that access returns to Standard when the subscription ends.
3. Exercise an authentication-required payment and a failed renewal with Stripe
   test payment methods. Check retry/recovery behavior and confirm a failed
   initial payment grants no paid access. If tax is enabled, check the displayed
   tax and total. Review webhook deliveries and billing logs.

#### Manual go-live (Joel only)

1. Activate the Stripe account, finish verification, and confirm payout bank
   details and payout settings. Set up the live products, prices, business and
   billing settings, portal, webhook, and tax configuration as above.
2. Switch only the Vercel **Production** Stripe environment values to the live
   set and redeploy the same build. The cutover is env-only; Preview stays in
   test mode. Use a fresh live billing account for the smoke test so stored test
   customer IDs do not carry over.
3. Joel alone makes a real purchase and verifies the receipt, invoice, webhook,
   and plan in Echomancer. Joel then cancels the smoke-test subscription to stop
   renewals and issues the refund in Stripe.

## Sessions

Every job, upload and audio object belongs to a signed session so one visitor
cannot read or delete another's book. Signed-out visitors get an `anon_*`
identity; Google sign-in upgrades the same `ec_session` cookie to a durable
`user_*` stored in Turso `users`. `SESSION_SECRET` (falling back to
`INTERNAL_JOB_SECRET`) signs those cookies. Auth.js uses `AUTH_SECRET` when set,
otherwise the same `SESSION_SECRET`.

**Production refuses to sign sessions without a secret** — uploads return 503 and
owned routes return 401 — rather than inventing a per-instance key, which would
give each serverless instance a different notion of identity and lose people
their libraries at random.

Google sign-in additionally requires `AUTH_GOOGLE_ID` and `AUTH_GOOGLE_SECRET`.
If they are missing, starting sign-in returns 503 (`GOOGLE_AUTH_NOT_CONFIGURED`);
anonymous upload and Live Listen still work.

Email sign-in (no password) sends a one-time link through
[Resend](https://resend.com) and needs `RESEND_API_KEY` and `AUTH_EMAIL_FROM`
(for example `Echomancer <login@echomancer.xyz>`, on a domain verified in
Resend). `AUTH_URL` must be set in production: the emailed link is built from
it, never from the request `Host`. If either Resend variable is missing, the
email option is hidden and `POST /api/auth/email` returns 503
(`EMAIL_LOGIN_NOT_CONFIGURED`); Google and anonymous use are unaffected. The
same verified address reaches the same account by email or Google.

Authorized redirect URIs in Google Cloud:

- `https://echomancer.xyz/api/auth/callback/google`
- `http://localhost:3000/api/auth/callback/google`

Rotating the secret invalidates every existing session: those visitors keep their
rows in the database but can no longer see them. Treat it as permanent.

## maxDuration

| Route | `maxDuration` | Why |
|-------|---------------|-----|
| `/api/cron/process-jobs` | 300 | Longest worker pass; drains several jobs |
| `/api/jobs/[id]/process` | 300 | One job, many ticks |
| `/api/jobs/[id]/stream` | 300 | Live audio pipe until the player reconnects |
| `/api/jobs/[id]/download` | 300 | Concatenating a full book |
| `/api/storage/[[...path]]` | 300 | Progressive playback; seeks are short ranges |
| `/api/jobs`, `/api/jobs/[id]`, `/api/jobs/[id]/takehome` | 60 | User-facing; must not block on synthesis |
| `/api/pdf/upload` | 30 | Presign only (tiny JSON) |
| `/api/pdf/upload/[id]` | 60 | Complete / poll; extraction is Worker or Vercel `after()` |
| `/api/tts/preview` | 30 | One short line |

Worker waves stop `TTS_WORKER_WAVE_BUDGET_MS` (default 240s) into a 300s limit so
there is room to persist progress before the platform kills the invocation.

## Always-on VM (Whole book)

Host: an Ubuntu 22.04/24.04 VPS (x86_64 or aarch64) + **pm2**. Full
runbook: [WORKER.md](WORKER.md).

1. On the VM: `git clone` → `cp env.worker.example .env.worker` (Turso /
   R2 / TTS / `WORKER_SECRET`) → `bash scripts/oracle/install-oracle.sh`
   → `pm2 start scripts/oracle/ecosystem.config.cjs`.
2. Confirm `bash scripts/oracle/smoke-worker.sh`.
3. Put TLS in front of `127.0.0.1:8788` (Caddy). Set Vercel Production `WORKER_URL` (https) + the same
   `WORKER_SECRET`.
4. `install-oracle.sh` installs debian `ffmpeg` and the arch-correct rust
   `deep-filter` 0.5.6 binary (DeepFilterNet3, SHA-pinned — not
   Python+torch). pm2 sets `WORKER=1` + `DEEP_FILTER_BIN`. Default Whole-book
   remaster is ffmpeg-only; DFN is opt-in via `TTS_MASTER_DFN=1` /
   `TTS_MASTER_DFN_WET>0`. Vercel never gets those binaries.
5. Restart the worker after this change (`pm2 restart echomancer-takehome --update-env`)
   so `POST /extract` exists. Do not point `EXTRACT_WORKER_URL` at the VM;
   that URL stays the Cloudflare fallback.

## Cloudflare Worker (extract fallback)

The Node worker parses every document. `workers/extract` lets a VM outage
still read a small file. A large PDF can exceed the Free-plan CPU limit;
the status route then marks the upload failed. The Worker bundles shared
extract code, including `src/lib/text-extraction.ts` (DOCX via mammoth).
GitHub Actions is the default rollout path for extract changes; see
[Service deploys](#service-deploys).

1. Set Worker secrets in Wrangler: `EXTRACT_WORKER_SECRET`,
   `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`. `wrangler.toml` binds `BOOKS` to
   `echomancer-audio`. The alternative is `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`,
   `R2_SECRET_ACCESS_KEY`, and `R2_BUCKET_NAME`.
2. On Vercel set `EXTRACT_WORKER_URL` to the Worker URL and the same
   `EXTRACT_WORKER_SECRET` (or reuse `INTERNAL_JOB_SECRET`).
3. Until those env vars are set, production complete extracts small
   documents in-request (≤ 8MB) and uses Next `after()` for larger files
   (GET re-nudges if `after()` does not run).

Stay on **`s2.1-pro-free`**. Fan-out is 4 (5 only when no Live Listen / Live
Stream is using the same Fish key). Playlist order is section index, never
completion order.

`TTS_POLL_NUDGE_BUDGET_MS=0` in production so Library polls do not 504 and do
not synthesize.

## Service deploys

Use GitHub Actions **deploy services** (`.github/workflows/deploy-services.yml`)
for Cloudflare Extract, Modal CPU, Sowell (Kokoro CPU), OmniVoice, and Kokoro
GPU. It runs on `main` only: after successful CI for a push to `main`, or by
manual dispatch with `main` as the selected ref. Automatic runs deploy the
affected targets from the tested commit without a second approval gate. Joel’s
PR review is the approval point for automatic releases. For manual releases,
review the dry-run job summary before dispatching a live run.

- `dry_run` defaults to `true` on dispatch. Validation is limited to offline
  Modal pytest and Cloudflare bundle checks where applicable, plus retrieval
  and SHA-256 verification of the private pack for selected targets that need
  it. Planning can read deployment metadata. A dry run does not deploy,
  start live CPU/GPU containers, or call serving endpoints.
- `app: changed` is the default selection. `app: all` checks every app's
  deployed baseline; add `force: true` to select all targets even when their
  inputs are unchanged. Choosing a named app from the table below selects
  just that app and overrides change detection. For a live dispatch, also
  set `dry_run: false` explicitly after reviewing the dry run. The final
  baseline check can still skip a run if a newer commit is already deployed.
- Modal jobs install `modal/requirements-deploy.txt` (`modal==1.6.1`,
  `fastapi[standard]==0.115.6`, `numpy==1.26.4`) before planning or deploying.
  `modal deploy` imports the worker module on the runner, so the CPU, Sowell,
  and Kokoro GPU workers need `fastapi` and OmniVoice needs `numpy` there, not
  just inside the Modal image. A deploy that Modal reports as skipped because
  nothing changed keeps the live version (its tag is not rewritten) and still
  parses the regional `<label>.<region>.modal.run` endpoint for the smoke test.
- Sowell production uses `KOKORO_RUNTIME=onnx` and `KOKORO_STREAMS=4`.
  Leave `DREW_ONNX_DIR` and `ARTHUR_ONNX_DIR` unset in production so the
  app reads its default export locations. The client runtime and stream
  count must match; see the [Kokoro ONNX runbook](docs/kokoro-onnx-runbook.md).
- The [CPU synthetic smoke](docs/cpu-modal-runbook.md#smoke) is an explicit
  operator check after deployment and before enabling remote CPU placement.
  It writes temporary rows and objects and can cold-start a CPU container.

| Target | Production name | Runtime bearer |
| --- | --- | --- |
| Cloudflare Extract | `echomancer-extract` | `EXTRACT_WORKER_SECRET` |
| Modal CPU | `echomancer-cpu` | `MODAL_CPU_TOKEN` |
| Sowell / Kokoro CPU | `echomancer-sowell` | `SOWELL_TOKEN` |
| OmniVoice | `echomancer-omnivoice` | `OMNIVOICE_TOKEN` |
| Kokoro GPU | `echomancer-kokoro-gpu` | `SOWELL_TOKEN` (shared Kokoro secret) |

Set GitHub Actions deploy credentials `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET`
for the target Modal workspace, and `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID` for the account that owns `echomancer-extract`. Set
`MODAL_CPU_TOKEN`, `SOWELL_TOKEN`, and `OMNIVOICE_TOKEN` as GitHub Actions
secrets for authenticated post-deploy checks. Each value must match the
corresponding bearer in the existing Modal secret (`echomancer-cpu`,
`echomancer-sowell`, or `echomancer-omnivoice`) and in caller configuration.
Use repository Actions secrets so both the plan and deploy jobs can read
provider metadata. As an opt-in fallback, set the repository variable
`DEPLOY_MODAL_AUTH_ONLY=true` to use unauthenticated HTTP 401 checks for
CPU, Kokoro GPU, and OmniVoice. This still cold-starts a container. Sowell
always needs `SOWELL_TOKEN` to verify the ONNX runtime. Cloudflare Worker
runtime secrets stay in Wrangler. Keep credential values out of git and logs.

### Private deployment assets

Sowell and Kokoro GPU share a Docker build that copies the gitignored Walter
voice pack. Provision it once from a trusted copy in the target Modal
workspace, using the private `echomancer-deploy-assets` Volume. From the
checkout root in Bash, verify the local file against the checked-in manifest
before uploading it (requires Python 3 and `sha256sum`):

```bash
pack=/absolute/path/to/am_sowell_avg.pt
expected=$(python3 -c 'import json; print(json.load(open("voices/sowell/manifest.json"))["sha256"])')
set -o pipefail
printf '%s  %s\n' "$expected" "$pack" | sha256sum --check - && \
  modal volume create echomancer-deploy-assets && \
  modal volume put echomancer-deploy-assets "$pack" voices/sowell/am_sowell_avg.pt
```

If the volume already exists, repeat the SHA-256 check and run only the
`modal volume put` step on success. The path inside the Volume is exactly
`voices/sowell/am_sowell_avg.pt`. Selected Actions jobs stage the verified
pack at that same path in the checkout for the build. The pack belongs in
private storage; Drew's checkpoints and ONNX exports stay on their own
runtime volume.

### Recover from a failed deploy

A provider can switch live traffic before verification. A failed metadata
check or smoke marks the job red and does not roll back automatically. This
leaves the operator in control when a check fails because of propagation,
credentials, or a concurrent manual release. The job summary records the
previous live version when available. If the job itself times out, check
provider history directly.

1. Confirm the version serving traffic in `modal app history <app> --json`
   or `wrangler deployments list --json` from `workers/extract`. Check if a
   newer healthy release superseded the failed deployment before reverting.
2. If the active version is unhealthy, have the authorized operator restore
   the previous known-good version in the provider dashboard or with
   `modal app rollback <app> <vN>` for Modal, or
   `npx --no-install wrangler rollback <version-id>` from `workers/extract`
   for Cloudflare. A Modal rollback creates a new history entry. If restoring
   that version is unavailable, use the tagged fallback below.
3. Confirm the active version and repeat the affected service’s normal smoke
   check. Fix the issue before retrying the failed release.

Metadata verification allows up to one minute for propagation. Extract smoke
allows up to 45 seconds per method; Modal smoke allows up to ten minutes for
startup and busy responses. Jobs have separate overall time limits so a stalled
provider command also releases its deploy slot.

### Operator fallback (tagged release)

Use this only if Actions cannot deploy the target or a rollback requires a
known-good release. Use an approved tag in a clean checkout and confirm the
Cloudflare account or Modal workspace, app name, runtime, secrets, and
volumes before running **only** the command for the affected target. Keep
any runtime settings compatible with the selected tag and its callers.

```bash
git switch --detach "${RELEASE_TAG:?Set RELEASE_TAG to the approved release tag}"
```

For Sowell or Kokoro GPU, first stage and verify the tag's private pack:

```bash
pack=voices/sowell/am_sowell_avg.pt
modal volume get echomancer-deploy-assets "$pack" "$pack" && \
  expected=$(python3 -c 'import json; print(json.load(open("voices/sowell/manifest.json"))["sha256"])') && \
  printf '%s  %s\n' "$expected" "$pack" | sha256sum --check -
```

Continue only after verification passes. Run the appropriate fallback:

```bash
sha=$(git rev-parse HEAD)

# Cloudflare Extract (with the Cloudflare deploy credentials above)
npm ci && npm ci --prefix workers/extract && npm run extract:deploy -- --tag "$sha" --message "$sha"

# Modal (every target below imports fastapi and/or numpy on this machine)
python -m pip install -r modal/requirements-deploy.txt

# Modal CPU
modal deploy modal/cpu_worker.py --tag "$sha"

# Sowell / Kokoro CPU (production ONNX)
(unset DREW_ONNX_DIR ARTHUR_ONNX_DIR; KOKORO_RUNTIME=onnx KOKORO_STREAMS=4 modal deploy modal/sowell_worker.py --tag "$sha")

# OmniVoice
modal deploy modal/omnivoice_worker.py --tag "$sha"

# Kokoro GPU
modal deploy modal/kokoro_gpu_worker.py --tag "$sha"
```

Use the matching runbook's rollout checks. GPU deploys are live operations
and may allocate GPU capacity; leave them to the authorized operator.

## Cron (Vercel fallback)

**Hobby note:** Vercel Hobby rejects any cron that runs more than once per day.
This repo ships **no** `crons` entry in `vercel.json`. Whole book does not
depend on Vercel cron.

Operator fallback:

```bash
curl -H "Authorization: Bearer $CRON_SECRET" https://your-domain.com/api/cron/process-jobs
```

Concurrent drains are safe — every job is lease-claimed before any synthesis.

## Deploy to Vercel

```bash
npm i -g vercel
vercel login
vercel link
vercel env add SESSION_SECRET
vercel env add AUTH_GOOGLE_ID
vercel env add AUTH_GOOGLE_SECRET
vercel env add AUTH_URL
# AUTH_SECRET is optional — Auth.js reuses SESSION_SECRET when unset
vercel env add OPENROUTER_API_KEY
# …add the rest…
vercel --prod
```

Or connect the GitHub repo in the Vercel dashboard and set env vars there.
Production deploys from `main`.

## Database

The app migrates itself: `ensureTtsJobColumns()` runs on request paths and is
additive only. To pre-create the schema:

```bash
turso db shell <db-name> < migrate-turso.sql
```

`migrate-turso.sql` is safe to re-run against a live database — it contains no
`DROP`. New columns belong in the `JOB_COLUMNS` list in
`src/lib/tts/schema-migrate.ts`, not in the SQL file.

## Verify

1. Open `/` — “Sign in” is in the header (name menu when signed in)
2. Open `/dashboard/voice` — catalog loads
2. Preview a voice — short audio plays
3. Upload a small document → Try a chapter → stream plays
4. Whole book → job appears `queued`, section 0 plays after one Fish call, generation continues after the tab is closed
5. VM `pm2 logs echomancer-takehome` shows the job accepted / settled
6. Open a job URL in a private window — it must 404, not render

## Troubleshooting

| Issue | Check |
|-------|--------|
| Uploads return 503 | `SESSION_SECRET` is not set |
| Library empty after deploy | Secret rotated → old sessions invalidated |
| Jobs sit at `queued` | `WORKER_URL` unreachable, VM down, or Turso/R2/TTS secrets missing on the VM |
| `GET /api/jobs` 504 | Nudge budget must be `0` in production so polls never synthesize |
| Audio 404s in the player | Session cookie missing, or object belongs to another session |
| Everything 429s | A costly limiter is failing closed — check Turso reachability |
| Empty / silent preview | Provider returned silence; see TDD §13 and the audio guard |
| Process 401 | `INTERNAL_JOB_SECRET` must match the `x-internal-secret` header |
| R2 upload fails | Bucket CORS + credentials |

## Docs

- `TECHNICAL_DESIGN.md` — architecture (update when you change behavior)
- `AGENTS.md` — agent / env quick reference
- `WORKER.md` — always-on Whole-book VM
- `TURSO_R2_SETUP.md` — Turso + R2 details
- `README.md` — product overview
