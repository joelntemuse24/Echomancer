# Book2Speech: technical stack and time-to-first-audio

Measured 2026-10-21 from the public site, the Expo web bundle, `api.book2speech.com/openapi.json`, response headers, `/voices`, `/samples/*`, `/listen/*`, the privacy policy, and request timing. Artifacts in `.oc-scratch/b2s-tech/`.

Legend: **[C]** confirmed by direct observation, **[I]** inferred.

## 1. TTS engine

- **Standard voices = self-hosted Kokoro-82M.** **[C]** `POST /demo/book/preview` returns `synthesis_metrics: {"provider":"kokoro","model":"kokoro-v1.0","endpoint":"/v1/synthesize","backend":"gpu","client_real_time_factor":0.09}`. The privacy policy names "the Kokoro-82M voice model by hexgrad and its ONNX export by onnx-community… ONNX Runtime by Microsoft." All 8 Standard voices (Hazel, Ivy, Nora, Esme, Milo, Rowan, Alfie, Hugo) are English; `/voices` lists 273 voices, 265 `premium` and 8 `standard`. The ids are renamed Kokoro speaker embeddings: the runtime manifest ships `voice-hazel.bin` … `voice-hugo.bin` at 522,240 bytes each, alongside a 163 MB fp16 ONNX model.
- **Premium voices = Inworld TTS-2.** **[C]** Uncached Layla preview: `{"provider":"inworld","model":"inworld-tts-2","endpoint":"/tts/v1/voice"}`. Policy: "For Premium voices, we send text to Inworld."
- **OpenAI is not the voice engine.** **[C]** It identifies book structure, enriches metadata, and adds Enhanced markup.
- **Audio domains:** narration is served by `api.book2speech.com` (`/audio/{id}`, `/samples/...`). Models and voices live in Hetzner Object Storage (`book2speech-runtime.fsn1.your-objectstorage.com`, Ceph RGW headers). **[C]**

## 2. Why generation is fast

- **Kokoro on GPU is far faster than real time.** **[C]** 593 chars → 32.9 s of audio, `generation_seconds: 0.61` (RTF 0.063); 891 chars → 75.4 s at RTF 0.048. Uncached previews took 5.3–6.0 s wall time end to end (Ivy, Nora), including queue and ffmpeg transcode; a premium Inworld preview took 11.7 s for 54 s of audio. The engine is near-instant; most of the 5 s is queue and transcode.
- **Opening chunk pre-warmed into a shared cache.** **[C]** OpenAPI `/books/{id}/playback-warmup`: "Pre-synthesize the book's opening chunk into the shared audio cache… the eventual playback session's first chunk is a cache hit." The bundle calls it when a narrator is chosen (`warmNarratorSample` / `warmupPlayback`); repeat previews return `cache_hit:true` in 0.53 s.
- **The session returns a ready buffer.** **[C]** `POST /books/{id}/playback-sessions` defaults `target_buffer_seconds: 30`, `refill_threshold_seconds: 15`; the response carries `ready_audio_seconds` and `outputs[].audio_url` plus word `timings`. Refills come from `/refill` or the position `PUT`, throttled to one per 5 s and paced by confirmed playback, with adaptive headroom (`PlaybackPacing.synthesis_p90_seconds`).
- **Chunk size is roughly 30–40 s.** **[I]** A 30 s preview target produced 33 s; the mock client plan uses 42–54 s chunks and enqueues `ceil(target/42)+1`. Chunks are cached server-side by text+voice.
- **No WebGPU/WASM TTS in the browser.** **[C]** `createPlatformEngine()` returns null unless `desktopVoiceBridge()` exists; manifest profiles list only `"runtimes":["desktop"]`. On-device Kokoro is the desktop app (v1.0.2 DMG, 306 MB). The web build is server-synthesised.
- **Not true streaming.** **[C]** The web player uses `new Audio(url)` on a finished chunk with `nextUrl` prefetch; the API supports Range (`206`). Generation stays ~15× ahead of playback.
- **Static pages.** **[C]** `/listen/alice-in-wonderland` is a Vercel static export: TTFB 48 ms, `x-vercel-cache: HIT`, `age` in days. Sample audio is `public, max-age=86400` and starts in 0.39 s.

## 3. Backend, hosting, audio format

- **API:** Python FastAPI on uvicorn (`server: uvicorn`, OpenAPI 3.1 "Book2Speech API 0.1.0"), fronted by Caddy (Let's Encrypt cert), self-hosted in the EU. `/readyz` reports `database`, `storage` (`/data/storage`), `scheduler`, `standard_voices` workers, file descriptors — one long-lived service with an in-process scheduler and standard-voice pool. **[C]**
- **Auth:** PocketBase on their own EU servers (`auth.book2speech.com`, `/api/collections/users/records`). **[C]**
- **Storage:** local `/data/storage` plus S3-compatible Hetzner object storage for runtime assets. **[C]**
- **Database engine:** not exposed. **[I]** likely Postgres or SQLite on the same host.
- **Frontend:** Expo/React Native web static export on Vercel; 3.6 MB Metro entry bundle; self-hosted Umami plus PostHog EU; Stripe/RevenueCat billing. **[C]**
- **Audio:** delivered chunk MP3 is **mono 24 kHz, 64 kbps** (`Lavf61.7.103`) for Standard and 48 kHz/64 kbps for Inworld; the raw Standard sample is **24 kHz mono 16-bit PCM WAV** (Kokoro's native rate); public premium samples are 128 kbps/48 kHz MP3. Chunks have ETag and Range, with no long `Cache-Control`. **[C]**

## 4. What Echomancer should adopt

Our path (`src/lib/tts`, `src/app/api/jobs`, `workers`): Standard = Edge online TTS over websocket (`src/lib/tts/edge-tts.ts`); take-home section 0 is 800 chars (`FIRST_SECTION_CHARS`) and later sections ~1500+, synthesised 4–8 wide, then **mastered with ffmpeg loudnorm/DeepFilter** at 128 kbps/44.1 kHz. `POST /api/jobs` only queues; the player polls every 4 s (backoff to 20 s) behind a spinner. Live stream uses 480-char windows synthesised **sequentially**. There is no audio prewarm; `section-cache` covers take-home Fish only.

Highest-value adoptions:

1. **Prewarm the opening chunk when a narrator is chosen**, into the existing content-addressed cache keyed by text+voice+model. Biggest win; maps to `listen-prep`/`section-cache`.
2. **Return the first chunk in the job/session response** instead of polling, and drive refills from position updates with a 30 s target / 15 s threshold.
3. **Skip mastering the first chunk** (or master asynchronously) so first audio is provider bytes.
4. **Self-host Kokoro-82M on a GPU** for Standard voices instead of Edge: RTF ~0.06, no provider latency, no undocumented-endpoint risk. Our allowlist currently rejects `hexgrad/kokoro-82m`.
5. **Cut playback chunks to 64 kbps mono** (128 kbps for downloads) and serve immutable chunks with long `Cache-Control` and Range instead of re-signed 13-hour R2 URLs.
6. **Cache public voice samples** with a day-long TTL, as `/samples/*` does.
