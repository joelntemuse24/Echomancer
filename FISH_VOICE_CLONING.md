# Fish Audio voice cloning

Clone a private narrator from a short audio sample, then use it for preview /
listen / take-home like any other voice.

## Env

```bash
OPENROUTER_API_KEY=...   # optional path for stock Fish Narrator via OpenRouter
FISH_API_KEY=...         # required for cloning, Live Listen, and direct Fish synth
```

Get a Fish key at [fish.audio](https://fish.audio/) (developer dashboard).

## Flow

1. On `/dashboard/voice`, upload 10s–3 min of clear speech in a **dry room**
   (phone close to your mouth) and a name. Cleaning tools will not rescue
   echo — re-record instead.
2. The picker runs a client-side quality check (Web Audio). A `fail`
   verdict blocks Clone; `warn` still allows proceed. There is no
   “Muffled or noisy” warning.
3. Browser requests a storage URL (`POST /api/tts/clones/upload` JSON),
   **PUTs the sample to R2** (or the local object route in dev), then
   `POST /api/tts/clones` with `{ uploadId, consent: true, title?, accent? }`.
   `accent` is `american` (default), `british`, `australian`, or `irish`.
   It is a catalog label (`Shauna · British`), not a Fish training setting.
4. Server reads the object from storage, re-checks 16-bit WAV with the
   same gate (`SAMPLE_QUALITY` 422 on fail — no Fish call), then asks the
   worker to score the sample (`POST /reference-quality`). A risky clip
   returns 409 `SAMPLE_RISKY` and leaves the upload pending. “Continue
   anyway” sends `acceptQualityRisk: true`; echo clips then get one
   DeepFilterNet pass. The gate fails open when the worker is down.
   Then Fish `POST /model` (fast train, private visibility).
5. Row lands in `cloned_voices`; catalog id is `clone:<uuid>`.
6. Preview / jobs use provider `fish` → direct `POST /v1/tts` with
   `reference_id` = Fish voice id and model `s2.1-pro-free`.

Clones are **not** routed through OpenRouter — private reference ids belong to
your Fish account. The sample never travels through a Vercel function body
(same pattern as book PDFs). Existing R2 env (`R2_*`) is reused; no new
secrets. A clip larger than ~5 MB works as long as it stays under the
32 MB product ceiling.

## API

| Method | Path | Notes |
|--------|------|--------|
| `GET` | `/api/tts/clones` | List session clones |
| `POST` | `/api/tts/clones/upload` | JSON presign: `{ fileName, contentType, byteSize }` → PUT URL under `clones/<id>/` |
| `PUT` | `/api/tts/clones/upload/[id]/object` | Local-only byte sink (404 when R2 is configured) |
| `POST` | `/api/tts/clones` | JSON `{ uploadId, consent: true, title?, transcript?, accent?, acceptQualityRisk? }` — create from the stored object. `accent` defaults to `american`. Multipart is rejected (`USE_PRESIGN`). Fail quality → 422 `{ code: SAMPLE_QUALITY, verdict, headline, primary_message, fails, metrics }`. Risky reference → 409 `{ code: SAMPLE_RISKY, quality }`; the upload stays pending. |
| `PATCH` | `/api/tts/clones/[id]` | JSON `{ accent }` — relabel a clone the caller owns (`american` / `british` / `australian` / `irish`). Id may be the row id or `clone:<id>`. Does not retrain Fish. Another session's clone is 404. |
| `DELETE` | `/api/tts/clones/[id]` | Soft-delete, then remove the clone's objects (`clones/<id>/`, `previews/clones/<id>/`, its recorded sample, `clone-remastered/<uploadId>.wav`, `reference-quality/<uploadId>.json`). The row is kept; finished books under `audiobooks/<jobId>/` are untouched. Storage failures are logged, not returned. |
| `GET` | `/api/tts/clones/[id]/preview` | The clone's saved sample: `200` audio, `202 PREVIEW_PREPARING` while one Fish bake is queued, or `409 PREVIEW_BAKE_FAILED` after that bake failed. Never synthesizes on this request. |
| `POST` | `/api/tts/clones/[id]/preview` | `{ retry: true }` asks for one more Fish bake after the backoff. A stored take is replayed and is not rendered again. |
| `GET`/`POST` | `/api/tts/live` | Fish **HTTP** chunked TTS proxy (`catalogVoiceId`, optional `text`). A stored clone one-liner is served from storage. A missing one-liner is `202` and is not synthesized here. Custom text still streams. It never writes a preview. |

`GET /api/tts/voices` merges clones at the top when `FISH_API_KEY` is set
(`fishCloneConfigured: true`).

## Live streaming (previews)

Fish streams MP3 over plain HTTP (`POST https://api.fish.audio/v1/tts`,
chunked). When `FISH_API_KEY` is set, the voice picker plays Fish / clone
previews via `GET /api/tts/live?catalogVoiceId=…` so the browser can start
audio as soon as the first chunks arrive — no wait for a full unary preview.

### A saved clone plays its stored clip

Selecting a clone the person already made plays the stored clip. The picker
asks `GET /api/tts/clones/[id]/preview`, which reads storage and, when nothing
is stored, asks the worker for one Fish bake of `PREVIEW_TEXT`. The bytes are
this clone's own `reference_id` and are stored under the `fish` key. A later poll does not start another bake. After a
failure the row shows Try again; that `POST` waits out the backoff and then
bakes once more. Creating the clone enqueues the same bake. An older clone
with no preview bakes on the first Play.

Two key families, and why:

| Recipe | Holds | Written by |
|--------|-------|-----------|
| `clone-preview-v2-<engine>` (`s2-pro` / `fish`) | A take from a known engine | New bakes write `fish` only. An older `s2-pro` file is still read. |
| `clone-preview-v1` (engine-free, legacy) | The Fish 2.1 Pro previews rendered before the current fish key | Nothing, today — read-only |

Lookup tries the fish v2 key, then the legacy engine-free key, then an older
`s2-pro` v2 key. Both real engines speak the reference Fish trained, so a
stored clip is one read when it is a fish bake. The legacy files are this clone's voice
(Fish 2.1 trained the reference), already paid for, and already in storage, so
an older clone plays instantly. There is no migration: reproducing the old
hash makes those files findable.

A stored 200 is `private, max-age=31536000, immutable`, with an ETag and
`Vary: Cookie`. `CDN-Cache-Control` and `Vercel-CDN-Cache-Control` are
`no-store`. `GET /api/tts/voices` adds `previewUrl` for a clone whose key is
already known. The first list stats an unknown clone (at most the three
lookup keys, four clones at a time) and remembers the hit, or a miss for ten
minutes. A later list does not stat, and it does not bake.

Drama 3 has no key, so a take from that path can never be served as this
clone's preview. On 2026-11-06 a Drama 3 fallback render was stored under an
preview key and then served as this clone's preview; the recipe bump and the single
write path (`fish` only) make that recurrence impossible.

`tts/clone-preview.ts` owns the text and speed both routes derive, so the key
always matches. A clone's one-liner ignores the person's delivery preferences
(`previewDeliveryInput`) precisely because the cache route has none to apply —
honouring them in one route and not the other would miss the stored file and
re-synthesize on every tap.

The preview bake does not wait on a clone GPU.

### There is no substitute voice

The bake passes `cloneProviderPin: "fish"` and `allowFallback: false`. A Fish
failure is an error, not a take from another engine, and it is not a cold-GPU
error. An OmniVoice failure does not continue on Fish.
Drama 3 was a different voice and is gone.

We intentionally **do not** proxy Fish's WebSocket `/v1/tts/live` on Vercel:
that protocol is for token-by-token LLM text. Previews and book listen already
have the full string, so HTTP streaming is the right mode (lower ops complexity,
works with serverless `maxDuration`).

## Limits

- Sample: wav / mp3 / m4a / opus / ogg / webm, `audio/*`, 8 KB–32 MB
  (`src/lib/clone-sample-formats.ts`). Bytes go to R2, so Vercel’s ~4.5 MB
  function body does not apply.
- The browser decodes every sample (wav, mp3, m4a, webm) before upload,
  trims silence, and sets about −20 LUFS with gain only. The server
  remeasures that WAV (`measureCloneSamplePcm`). Server cleanup is an
  80 Hz high-pass only. **No ffmpeg** on this path. Fish
  `enhance_audio_quality` is always on. The worker reference gate
  (DNSMOS, phone band, two voices) runs after upload; see
  `docs/clone-quality-gate.md`.
- Max 20 clones per session
- 5 clone creates per hour per identity

## Set accent on an existing clone

Rows created before the accent column (and any clone that omitted `accent`)
are **American**. Changing the label does not re-clone the sample.

The owner can call, with the same session cookie as the library:

```http
PATCH /api/tts/clones/clone:<id>
Content-Type: application/json

{ "accent": "british" }
```

Or in Turso, for the existing Shauna clone:

```sql
UPDATE cloned_voices
SET accent = 'british'
WHERE title = 'Shauna' AND deleted_at IS NULL;
```

Use the row `id` in the `WHERE` clause when more than one clone shares the title.
The voice picker then shows **Shauna · British**. On `/dashboard/voice` (Clone
path) the same four accents can be changed on the selected clone.

## YouTube clip

On the Clone screen a person can paste a YouTube link or type a search
without leaving Echomancer.

1. `GET /api/tts/youtube/search?q=` requires a signed-in account. Anonymous
   sessions are 401, so they cannot spend the Data API quota. With
   `YOUTUBE_API_KEY`, text search calls `search.list` (`part=snippet`) for
   the title, channel, and thumbnail, then `videos.list`
   (`part=contentDetails` only) for the duration. Hits are cached for 10
   minutes in Turso. A pasted link skips `search.list`. Signed out, or
   without the key, a pasted link still opens the player.
2. The page embeds the official IFrame player at 720p. A two-handle range is
   10–40 seconds (default 20, starting past a short intro on longer videos).
   The handles sit on a scrolling timeline so they stay apart on a long video.
   A handle moves only its edge and stops at 10 or 40 seconds. The span between
   them moves the window and keeps the length. On a source of 30 minutes or
   more, Fine tune stays under the timeline. On a shorter source it appears at
   the first touch and then stays. Each step moves one edge by one second,
   within 10–40 seconds and the video, and a held step stops at that limit.
   The same screen is used on mobile and desktop. The posted start and
   length are the whole seconds on the label.
3. "Use this clip" queues `POST /api/clips` for an allowlisted email. The
   worker picks an Apify actor from the source length and falls back to the other on failure, masters the section,
   and sends it to Fish. The button shows a short status and a thin progress
   bar while that runs. A file upload is still on the page for anyone else.
4. `completeStoredClone` high-passes at 80 Hz, always asks Fish to enhance,
   and for a YouTube clip adds a nova-3 transcript when it returns within
   3 seconds. Then `POST /model` (`visibility=private`). The row stores `source_kind`,
   `source_url`, `source_start_sec`, `source_end_sec`, and
   `source_consented_at`. Those clones are not shareable.


