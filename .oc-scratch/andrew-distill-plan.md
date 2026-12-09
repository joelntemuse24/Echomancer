# Andrew TTS distillation — one-week pilot

**Goal:** distil Edge `en-US-AndrewMultilingualNeural` into a ~3 MB single-voice student that streams on CPU, so Echomancer renders books without per-character API cost. Method follows [mesmer.tools](https://mesmer.tools/free-tools/tts-generator): teacher corpus, two-half student, adversarial decoder, metric-gated hill-climbing, int8, streaming, a tiny runtime. **Ship only if it clears the §5 gates.**

## 1. Corpus

12,000 sentences, ~24 h, Paradee's recipe. Split 10,000 train / 400 dev / 200 test / 1,600 extra held-out. Text: 60% public-domain narrative (Gutenberg), 25% WikiText-103, 15% hard cases — numerals, dates, money, acronyms, names, dashes, dialogue, headings. Clips run 5–30 words, shaped like the app's `speakable.txt` output.

Use **misaki** at training and inference, pinned to one version, with eSpeak NG fallback for unknown words. Keep eSpeak out of the browser bundle (GPL-3.0). Paradee's card reports 31% Whisper mishearing from a mismatched phonemizer, 2% with conversion.

## 2. Teacher generation with edge-tts

Generate with `edge-tts` on the app's Read Aloud websocket (`src/lib/tts/edge-tts.ts`), requesting `webm-24khz-16bit-mono-opus`; decode to 24 kHz mono PCM. Opus avoids the 48 kbps MP3 fallback, so the student learns no codec artefacting.

**Throughput:** the app budgets 125–150 s wall for a 4,000-character section (~267 s of speech), about 2× realtime per socket. 12,000 clips × ~110 characters is ~1.3 M characters: **~12 h on one connection, 2–3 h on six**.

**Limits:** undocumented endpoint, no SLA. Three to six sockets per IP; more brings 403/429 and mid-turn drops. Jitter 300–600 ms, refresh `Sec-MS-GEC` per connection, retry with backoff, resume from a manifest. Run on the Contabo VM, never Vercel. Measure teacher UTMOS/WER on day 1; every gate is relative to it.

## 3. Student architecture

| Option | Fit | Verdict |
|---|---|---|
| **Fine-tune Paradee v1.1** (7.9 M, Apache-2.0, PyTorch halves) | Same misaki vocabulary, 24 kHz, training code published | **Recommended** |
| Piper/VITS | eSpeak phonemes, weaker long-form prosody | No |
| Kokoro-style from scratch | Rebuilds Paradee; too slow for a week | No |

Initialise the 4.2 M text side and 3.6 M decoder from v1.1, then retarget from Kokoro to Andrew. Andrew exposes no durations or features, so substitute WhisperX alignment for durations, pYIN for F0, RMS for energy, and a frozen Kokoro-style extractor for phoneme features. Prove that substitution with an overfit-100 test on day 2.

Then follow mesmer's steps: slim the trunk (192 → 160 channels), train an adversarial head at 80 frames/s with tonal and pulsing losses, and apply quantisation-aware training to 4-bit weights / 8-bit compute. Target ≤ 2.9 M parameters. The 136 kB `pdn` engine is a post-pilot port.

## 4. Modal training

| Stage | GPU-hours |
|---|---|
| Overfit + text side | 3–5 |
| Decoder, spectral | 8–12 |
| Decoder, adversarial | 4–6 |
| QAT + ONNX + eval | 4–6 |

**20–30 GPU-hours per run ≈ $16–24 on an L4** ($0.80/h); budget **$80–120** for three iterations. L4 handles 8 M parameters; A10 ($1.10/h) is the fallback. Keep corpus and checkpoints on a Modal Volume; enable preemption with resume.

## 5. Eval gates

| Metric | Gate |
|---|---|
| UTMOS | ≥ teacher − 0.2 (same 200 sentences) |
| WER (Whisper large-v3-turbo, cross-checked with Parakeet) | ≤ teacher + 1.0 pt, ≤ 6.5% |
| Speaker similarity (WavLM) | ≥ 0.82 |
| Server CPU, int8, 1 thread | ≥ 40× realtime (10 h book ≤ 15 min) |
| Browser, mid-tier | ≥ 8× realtime, ≤ 200 ms to first audio |
| Weights | ≤ 4 MB |
| Blind A/B, 20 clips | < 25% strong preference for Edge |

Hill-climb one change per release on 400 dev sentences × 3 seeds; promote only on a significant UTMOS gain with WER inside noise.

## 6. Where it runs in Echomancer

**Server (primary):** a `local` provider behind `TTS_ENGINE`, matching `src/lib/tts/providers/edge.ts`, on the Contabo worker. At 40× realtime a 10-hour book takes ~15 minutes on one core inside `process-job`; cache sections by voice and model hash. This reverses the current "no self-hosted TTS" rule, so it needs product sign-off.

**Browser (secondary):** previews and Live Listen via `onnxruntime-web` or `pdn` — 3.4 MB weights, ~90 kB lexicon, text stays on the device.

## 7. Risks

- **Licensing:** Microsoft's endpoint terms likely forbid training a competing voice on its output. Get a legal read before release; Azure custom neural voice is the licensed route.
- **Teacher drift:** Microsoft can change or block Andrew. Archive the corpus.
- **Bandwidth ceiling:** 24 kHz teacher audio caps output quality.
- **Approximated alignment:** substituted durations and F0 may limit prosody; the day-2 test decides.
- **Eval bias:** keep WER and human A/B as guards; never tune on test.

## 8. One-week plan

| Day | Work |
|---|---|
| 1 | Harness, corpus, phonemisation, Edge generation (~3 h), teacher baseline |
| 2 | Alignment, dataset, overfit-100 test |
| 3 | Text side from v1.1; decoder spectral stage |
| 4 | Adversarial decoder; first full eval |
| 5 | QAT, int8 ONNX, worker integration, RTF |
| 6 | Three to five hill-climb variants, browser demo |
| 7 | A/B a real chapter against Edge, cost write-up, go/no-go |

Reference points from the mesmer page: 2.3–3.5 MB models, 45–90 ms first sound on a throttled phone, 201× realtime on one desktop core with `pdn`, UTMOS 4.45–4.46 against v1.1's 4.39.
