# Salad OmniVoice benchmark results

Measured 2026-12-12 on SaladCloud, organization `echomancer`, project
`default`, one replica of
`ghcr.io/joelntemuse24/omnivoice-slim:slim` on **RTX 3060 Ti (8 GB)**,
`low` priority at **$0.050/hr**. Batch priority was the requested tier, but
its pool reported `available_gpu_batch: 0` for ~25 minutes while low, medium
and high had capacity, so the run would never have been placed.
`bench-results.json` holds the raw payload; `sample-a.wav` is the first
generated take.

The node was stopped and deleted in `finally`, and
`GET .../containers` then returned `{"items":[]}` with
`container_replicas_used: 0`.

## Image

| measure | value |
| --- | --- |
| uncompressed (`docker image inspect`) | 4.37 GB |
| compressed manifest (sum of layers + config) | 4.37 GB |
| layers | 9, largest 4.32 GB (`COPY /opt/venv`) |

Compression barely moves it because the bulk is already-compressed CUDA
libraries and torch's shared objects. The live Modal image is larger by the
9.3 GB of FlashInfer kernels this image omits plus the 3.2 GB of baked
weights; neither was measured here, so no total is claimed for it. The
requested 3–3.5 GB was not reached; see "What is left" below.

## Cold start

| phase | at (s, from group create) | duration |
| --- | --- | --- |
| gateway DNS assigned | 0.9 | 0.9 |
| node allocated, pull begins (`downloading`) | 35.6 | 34.7 |
| image pull complete | 253.5 | 217.9 |
| container `creating` | 331.5 | 78.0 |
| container `running` | 441.1 | 109.6 |
| `/health` 200 (weights downloaded, model loaded, warmed) | 518.5 | 77.4 |
| `/ready` 200 | 530.8 | 12.3 |

Inside the container, from `container_s` at the `/health` 200:

| step | seconds |
| --- | --- |
| Weights download (`k2-fsa/OmniVoice` → `/tmp/hf`) | 57.3 |
| Model load (`from_pretrained`, fp16, cuda:0) | 8.7 |
| Warmup (one 16-step take) | 2.8 |
| Import + CUDA init before that | 13.5 |

So image pull (218 s) and node allocation (35 s) dominate: 3.6 minutes of
plateau that is SaladCloud's side, against 82 s of application boot.

## Inference

One 6.07 s reference (`public/voice-previews/libby.mp3`, decoded to 24 kHz
WAV), 16 steps, fp16, `preprocess_prompt=false`.

| test | rows | wall s | infer s | audio s | RTF | peak VRAM (reserved/alloc) | gateway margin |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A cold, 1 section | 1 | 7.55 | 5.20 | 40.1 | 0.130 | 3466 / 2648 MB | 92.4 s |
| B warm solo | 1 | 7.54 | 5.02 | 40.1 | 0.125 | 3466 / 2648 MB | 92.5 s |
| B warm solo | 1 | 7.38 | 5.02 | 40.1 | 0.125 | 3466 / 2648 MB | 92.6 s |
| C batch | 4 | 16.42 | 13.82 | 106.8 | 0.129 | 4146 / 3388 MB | 83.6 s |
| D batch | 8 | 27.93 | 25.49 | 210.2 | 0.121 | 4726 / 3491 MB | 72.1 s |

No test timed out; the tightest is the 8-row batch at 72 s of headroom under
the Container Gateway's 100 s. RTF is 0.12–0.13 across every shape, so a row
costs about 0.12 s of GPU per second of speech whether it rides a solo call or
an 8-row batch. Wall time is ~2.3 s above `infer_s` (reference decode, prompt
encode, WAV write, JSON base64).

The 4-row and 8-row batches fit in 8 GB: 4.1 GB and 4.7 GB reserved against
8192 MB total.

**These numbers are not the live recipe's speed.** The live Modal bench
reported 0.6–0.9 RTF on an L4 for 15–25 s pieces, and the pieces here came
out at 10 s of audio each (`40.1 s / 4 pieces`). `_plan_pieces` divides text
length by the duration estimate, and this reference's estimate ran long, so
the 15 s window yielded ~10 s pieces. Shorter pieces mean more calls per
section, so the RTF is measured on a different piece shape than a book
section produces. Treat 0.12 as "the GPU keeps up at this piece size", and
re-measure with a book-shaped section before quoting it as the book rate.

## Sample check

`sample-a.wav`: 40.10 s, 24000 Hz mono 16-bit, RMS **0.0937** (−20.6 dBFS),
peak 0.794, not silent. `faster-whisper tiny.en` transcribes it back to the
input paragraph with only small artefacts ("the light came up slowly behind
the hill" heard as "the light thick vame… slowly behind the hill"), which is
a real clone rather than noise.

## Cost for a 10-hour audiobook

GPU-hours come from the measured RTF (1.21–1.30 GPU-hours per 10 audio
hours); dollars depend on the tier.

| tier | $/GPU-hour | 10-hour book |
| --- | --- | --- |
| batch (requested) | 0.030 | $0.04 |
| low (measured) | 0.050 | $0.06–0.07 |
| medium | 0.070 | $0.08–0.09 |
| high | 0.090 | $0.11–0.12 |
| Modal L4, all-in (live baseline) | 1.120 | $1.36–1.46 |

At the same measured GPU-hours, the 3060 Ti is **22–36× cheaper** than the
Modal L4 baseline. Even paying `high`, where nodes are actually available
(161 high against 0 batch at probe time), it is ~12× cheaper. The catch is
availability and interruption, which the batch tier makes worse, not better.

## What is left

- **Image size is 4.37 GB, not 3–3.5 GB.** The layer that dominates is the
  CUDA stack: torch's cu129 wheel alone is 1.24 GB compressed and pulls
  3.3 GB of `nvidia-*` wheels (cuDNN 674 MB, cuBLAS 554 MB, cuSPARSE 349 MB,
  cuSOLVER 322 MB, NCCL 307 MB, cuFFT 192 MB). Reaching 3.5 GB would mean
  dropping NCCL/cuSOLVER or a smaller cuDNN, which is a real risk to the
  model's ops and needs a GPU run to validate each cut.
- **The GHCR package at the requested name is still an orphan.** The
  published image is at `ghcr.io/joelntemuse24/omnivoice-salad-slim:slim`,
  which is linked and works. Making the requested name work needs it deleted
  once (neither credential here has `delete:packages`), after which the
  workflow's default creates a linked package.
- **The published package is public.** The workflow's
  `PATCH visibility=private` returned 404 for a user-owned package. Flip it
  in Settings → Packages until that is automated.
