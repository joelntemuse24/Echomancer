# Echomancer v2

Transform documents into audiobooks with stock narrators — **Drew** (default),
**Esther** (`heart`), **Arthur**, and **Walter** — plus optional voice cloning.

**Live app:** [echomancer.xyz](https://echomancer.xyz)

---

## How it works

Upload a document (PDF, EPUB, DOCX/DOC, TXT, RTF, MOBI/AZW/AZW3) or paste
text. Pick a narrator from committed preview samples, then generate the book.
Ready sections begin playing while the rest of the audiobook is still being
made.

A whole-book run freezes sections, synthesizes them on the TTS fleet, masters
and joins the audio, and stores `full.mp3` with ID3 chapters in R2. A derived
chapter overlay and anchored read-along transcript timing are added when
available. Jobs are owned by the signed-in account; generation requires
sign-in, while upload and preview are available to anonymous sessions.

---

## Architecture

```
Client       Next.js 16 (React 19, TypeScript, Tailwind 4) on Vercel
             Capacitor Android app in mobile/capacitor-android
Database     Turso (libSQL)
Storage      Cloudflare R2
Stock TTS    Kokoro-82M via Modal echomancer-sowell (CPU)
             + Modal echomancer-kokoro-gpu (L4 handoff)
             + optional local ONNX Kokoro opener on the worker host
Clone TTS    Modal echomancer-omnivoice (L4/A10G)
             Direct Fish only for leftover Fish-id clones and Clara
CPU tasks    Always-on VM worker (default) or Modal echomancer-cpu
Worker       Ubuntu VPS + pm2, HTTPS via Caddy at worker.echomancer.xyz
```

```
Browser → POST /api/jobs                         (enqueue only)
  upload  → VM extract child (Cloudflare fallback, Vercel last)
  book    → freeze sections → synthesize → master → join full.mp3
          → ID3 chapters + optional chapter overlay → R2
```

Stock Kokoro voices run on `echomancer-sowell` with an L4 `echomancer-kokoro-gpu`
handoff that starts with section 0. Arthur defaults to Track 8 (the ONNX-capable
forward); set `ARTHUR_PROSODY_RULES=1` to opt him into Prosody G on torch.
Heart and Walter render stock. Drew stays on Prosody G. Clone synthesis defaults to
OmniVoice when `OMNIVOICE_TTS_URL` and `OMNIVOICE_TOKEN` are set; new clones
store an `omni:` id and do not call Fish or need `FISH_API_KEY`. Delivery is
44.1 kHz mono MP3 at 128 kbps with a 120 ms section crossfade; DeepFilterNet is
opt-in (`TTS_MASTER_DFN=1`).

An always-on VPS worker (pm2) runs whole-book synthesis so a book finishes with
the tab closed. Live Listen and Live Stream stay on Vercel. Document extract
runs on the VM worker; the Cloudflare Worker is the fallback. See
[WORKER.md](WORKER.md).

### Voices

| Voice | Id | Notes |
|-------|----|-------|
| Drew | `drew` | Default. Fine-tuned Kokoro-82M on the shared GPU/CPU fleet |
| Esther | `heart` | Stock Kokoro `af_heart`, American |
| Arthur | `arthur` | Stock Kokoro-82M with a denoised British pack |
| Walter | `sowell` | Kokoro pack |
| Clones | `omni:<id>` | User-recorded samples; OmniVoice clone engine |

George is retired. Andrew, Echomancer Andrew, Ryan, Clara, Randolph, and
Michelle are unlisted legacy voices; existing books keep their stored audio.
Each card appears only when its voice endpoint is configured.

### Accounts and ownership

Signed-out visitors get a signed anonymous session cookie; Google sign-in or an
emailed one-time link (Resend) upgrades that cookie to a durable `user_*` so a
library survives devices. A job belonging to another session responds 404.
`SESSION_SECRET` is required in production. Google sign-in also needs
`AUTH_GOOGLE_ID` and `AUTH_GOOGLE_SECRET`; email sign-in needs
`RESEND_API_KEY` and `AUTH_EMAIL_FROM`. See
[DEPLOYMENT.md](DEPLOYMENT.md#sessions).

### Plans

Subscriptions are Standard (free, 25 narration hours/month), Go (€8/month, 120
hours), and Premium (€16/month, unlimited hours, Studio). Studio is also
flag-gated behind `NEXT_PUBLIC_STUDIO_ENABLED=true` (default off). Signed-in
users subscribe through Dodo Payments-hosted Checkout and use the Dodo
customer portal to change plans, update their card, view invoices, or cancel.
Signed Dodo webhooks sync the plan back to Echomancer. See
[Dodo setup and go-live](DEPLOYMENT.md#subscriptions-dodo-payments).

---

## Quick Start

### Prerequisites

- Node.js 20+
- Turso database (`TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`)
- Optional: Cloudflare R2 for production storage
- Optional: Kokoro voice endpoints (`DREW_*`, `HEART_*`, `ARTHUR_*`, `SOWELL_*`)
  and `KOKORO_GPU_URL` for the L4 handoff. A request naming no voice is Drew and
  returns 503 when its endpoint is unset.
- Optional: `OMNIVOICE_TTS_URL` + `OMNIVOICE_TOKEN` for voice-clone synthesis
- Optional: `OPENROUTER_API_KEY` for the derived chapter overlay (and the
  optional hosted transcript-QA provider)
- Optional: `FISH_API_KEY` only for leftover Fish-id clone books, Clara, and
  `fish-narrator`
- Optional: Dodo Payments keys for subscriptions
- Optional: `WORKER_URL` + `WORKER_SECRET` for the always-on whole-book worker
  and VM document extract

### Install

```bash
git clone https://github.com/joelntemuse24/Echomancer.git
cd Echomancer
npm install
```

### Environment

```bash
TURSO_DATABASE_URL=libsql://your-db.turso.io
TURSO_AUTH_TOKEN=your-auth-token

# Signs anonymous / signed-in session cookies (required in production)
SESSION_SECRET=$(openssl rand -hex 32)
# AUTH_SECRET=... # optional; Auth.js reuses SESSION_SECRET when unset
# AUTH_GOOGLE_ID=...
# AUTH_GOOGLE_SECRET=...
# AUTH_URL=http://localhost:3000
# RESEND_API_KEY=...
# AUTH_EMAIL_FROM=...

# Kokoro stock voices (Modal echomancer-sowell CPU, or a local ONNX server)
# DREW_URL=...            # DREW_TOKEN, DREW_ENABLED
# HEART_URL=...           # HEART_TOKEN, HEART_ENABLED
# ARTHUR_URL=...          # ARTHUR_TOKEN, ARTHUR_ENABLED
# SOWELL_URL=...          # SOWELL_TOKEN, SOWELL_ENABLED
# KOKORO_GPU_URL=...      # KOKORO_GPU_TOKEN; KOKORO_GPU=0 to roll back
# KOKORO_LOCAL=1          # run all Kokoro voices on a local ONNX daemon
# KOKORO_LOCAL_OPENER_URL=http://127.0.0.1:8794
# KOKORO_TOKEN=...

# Voice clones (OmniVoice is the default when both are set)
# OMNIVOICE_TTS_URL=...
# OMNIVOICE_TOKEN=...

# Fish Audio — leftover Fish-id clone books, Clara, fish-narrator only
# FISH_API_KEY=...

# OpenRouter — derived chapter overlay, leftover catalog, opt-in deepgram QA
# OPENROUTER_API_KEY=sk-or-...
# CHAPTER_ANCHOR_ENABLED=0  # opt out of chapter-overlay.json
# CHAPTER_ANCHOR_MODEL=qwen/qwen4-35b-a3b

# Worker secrets
INTERNAL_JOB_SECRET=some-long-secret
CRON_SECRET=another-long-secret
# WORKER_URL=https://worker.echomancer.xyz
# WORKER_SECRET=...
# EXTRACT_WORKER_URL=...    # Cloudflare extract fallback
# EXTRACT_WORKER_SECRET=...

# Subscriptions (Dodo Payments)
# DODO_PAYMENTS_API_KEY=...
# DODO_PAYMENTS_WEBHOOK_KEY=...  # whsec_... signing key from the webhook endpoint
# DODO_PAYMENTS_ENVIRONMENT=test_mode  # or "live_mode"; unset defaults to live_mode
# DODO_PRODUCT_GO=...            # Go product id (pdt_...), EUR 8/month
# DODO_PRODUCT_PREMIUM=...       # Premium product id (pdt_...), EUR 16/month
# DODO_PAYMENTS_BASE_URL=...     # optional API base URL override

# Uploads (keep both in sync)
MAX_UPLOAD_MB=512
NEXT_PUBLIC_MAX_UPLOAD_MB=512

# Pricing / limits (optional)
TTS_PRICE_MARKUP=2.0
TTS_PRICE_FIXED_EUR=0.5
STREAM_MAX_AUDIO_SECONDS=3600

# Feature flags
# NEXT_PUBLIC_STUDIO_ENABLED=true

# Storage
R2_ACCOUNT_ID=...
R2_ACCESS_KEY_ID=...
R2_SECRET_ACCESS_KEY=...
R2_BUCKET_NAME=echomancer-audio

NEXT_PUBLIC_APP_URL=http://localhost:3000
```

The VM worker reads its own `.env.worker`; see
[env.worker.example](env.worker.example) and [WORKER.md](WORKER.md).

```bash
npm run dev
```

The schema creates itself on first request; `migrate-turso.sql` does the same
for a fresh database and is safe to re-run.

### Checks

```bash
npm run lint
npm run typecheck
npm run test:run
npm run build
```

Tests run the real route handlers against an in-memory libSQL database and a
temp storage directory, faking only the speech provider. Optional checks:
`npm run test:clip-slider` (Playwright) and `pytest modal` (Modal workers).
Android builds are covered in
[mobile/capacitor-android/README.md](mobile/capacitor-android/README.md).

---

## API sketch

| Endpoint | Purpose |
|----------|---------|
| `POST /api/pdf/upload` | JSON presign `{ fileName, contentType, byteSize }` — browser PUTs to R2 |
| `POST /api/pdf/upload/{id}` | Complete after PUT; VM extracts `content.txt` (Cloudflare fallback) |
| `GET /api/pdf/upload/{id}` | Poll extraction |
| `POST /api/text/upload` | Paste-text intake |
| `GET /api/tts/voices` | Catalog + optional `?charCount=` price estimates |
| `POST /api/tts/preview` | One-line narrator sample |
| `POST /api/tts/clones` · `GET /api/tts/clones/{id}` | Create / inspect a cloned voice (OmniVoice) |
| `GET /api/tts/clone-preview/{token}` | Signed clone preview media |
| `POST /api/jobs` | Create a `stream` or `takehome` job (enqueue only; sign-in required) |
| `GET /api/jobs` · `GET /api/jobs/{id}` | The caller's library / one job |
| `GET /api/jobs/{id}/stream` | Live listen audio |
| `POST /api/jobs/{id}/takehome` | Spawn a whole book from a stream session |
| `GET /api/jobs/{id}/download` | Assembled audiobook |
| `GET /api/jobs/{id}/transcript` · `/transcript/timing` | Read-along transcript and anchored timings |
| `GET/POST /api/library/folders` | Library folder management |
| `GET/POST /api/jobs/{id}/bookmarks` · `DELETE /api/jobs/{id}/bookmarks/{bookmarkId}` | Bookmarks |
| `GET/PUT /api/jobs/{id}/position` | Playback position |
| `POST /api/capacity/{warm,kokoro-warm,omnivoice-warm}` | Warm TTS capacity ahead of generation |
| `POST /api/billing/{checkout,portal,webhook}` | Dodo Payments subscriptions |
| `GET /api/storage/{key}` | Owner-gated blob proxy |
| `GET /api/health` | Turso + R2 health |
| `GET /api/cron/process-jobs` | Worker drain (`CRON_SECRET`) |
| `POST /api/jobs/{id}/process` | Advance one job (`INTERNAL_JOB_SECRET`) |

Studio, section-take, export, pronunciation, and music routes are mounted under
the job and are flag-gated by `NEXT_PUBLIC_STUDIO_ENABLED`.

---

## Docs

| File | Purpose |
|------|---------|
| [TECHNICAL_DESIGN.md](TECHNICAL_DESIGN.md) | Full technical design — **update on relevant architecture/product changes** |
| [AGENTS.md](AGENTS.md) | Agent / architecture guide |
| [TURSO_R2_SETUP.md](TURSO_R2_SETUP.md) | Database + storage |
| [DEPLOYMENT.md](DEPLOYMENT.md) | Vercel deploy, sessions, Dodo Payments, workers |
| [WORKER.md](WORKER.md) | Always-on whole-book VM worker |
| [FISH_VOICE_CLONING.md](FISH_VOICE_CLONING.md) | Fish Audio clone upload flow (legacy Fish-id clones) |
| [mobile/capacitor-android/README.md](mobile/capacitor-android/README.md) | Capacitor Android app build and APK release |
| [docs/kokoro-onnx-runbook.md](docs/kokoro-onnx-runbook.md) | ONNX CPU Kokoro fleet |
| [docs/kokoro-local-runbook.md](docs/kokoro-local-runbook.md) | Local ONNX Kokoro daemon / opener |
| [docs/cpu-modal-runbook.md](docs/cpu-modal-runbook.md) | Modal CPU tasks (`echomancer-cpu`) |
| [docs/sowell-voice-runbook.md](docs/sowell-voice-runbook.md) · [docs/drew-walter-voice-runbook.md](docs/drew-walter-voice-runbook.md) · [docs/heart-voice-runbook.md](docs/heart-voice-runbook.md) | Kokoro voice catalog and deployment notes |

---

## License

Private project.
