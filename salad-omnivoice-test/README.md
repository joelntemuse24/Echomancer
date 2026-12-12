# Slim OmniVoice container for SaladCloud

A standalone OmniVoice HTTP server sized for SaladCloud consumer GPUs. It
does not touch the live Modal app (`echomancer-omnivoice`), its secrets, its
deployments or its traffic. Everything here is additive and confined to
`salad-omnivoice-test/`.

The recipe is the live one from `modal/omnivoice_worker.py` at commit
`c770788`: Python 3.11, `torch==2.8.0` + `torchaudio==2.8.0` (cu129),
`omnivoice @ 4d5ed0f`, `soundfile==0.13.1`, fp16, 16 decode steps,
15–25 s sentence-boundary piece planning, `BATCH_MAX=8`, and a 0.1 s
equal-power crossfade between pieces. `test_recipe.py` compares those
numbers against `modal/omnivoice_contract.py`, so a drift there fails CI
instead of quietly changing what the benchmark measures.

## Files

| file | role |
| --- | --- |
| `Dockerfile` | cu129 torch, pinned OmniVoice, no FlashInfer, no baked weights, no demo packages |
| `server.py` | dual-stack `::` listener on 8080 with `/health`, `/ready`, `/synthesize` |
| `recipe.py` | piece planning + equal-power join + request validation, stdlib only |
| `test_recipe.py` | offline tests, including agreement with the live Modal contract |
| `salad_bench.py` | creates the Salad group, benchmarks, and always tears it down |
| `BENCHMARK.md` | measured results: image size, cold start, RTF, VRAM, cost |
| `requirements.txt` | the inference-only pin list, for reference |

## Why each cut is safe

- **No FlashInfer.** `flashinfer-python` plus
  `flashinfer download-kernels --sm sm89 --sm sm86` added 9.3 GB
  uncompressed. Upstream's `_apply_flashinfer` is an optional patch:
  `OmniVoice` declares `_supports_sdpa = True` and its default
  `attn_implementation` is SDPA, so removing the package leaves a working
  attention path.
- **No baked weights.** `k2-fsa/OmniVoice` (3.2 GB, of which 806 MB is
  `audio_tokenizer/model.safetensors`) is fetched into `/tmp/hf` on start.
  `OmniVoice.from_pretrained` looks for `audio_tokenizer/` inside the
  snapshot and only falls back to `bosonai/higgs-audio-v2-tokenizer` when it
  is absent, so the second repo is not downloaded.
- **Kernels disabled.** `USE_HUB_KERNELS=0` and no `kernels` package. This
  is the fix for `ValueError: Version 2 not found, available versions: 1`:
  nothing resolves `kernels-community/rotary@v2` against a cache that only
  holds `v1`.
- **No demo packages.** omnivoice is installed with `--no-deps`, and a build
  step fails if `gradio`, `pandas`, `sklearn`, `tensorboardX`, `webdataset`
  or `librosa` appears. The inference path imports torch, torchaudio,
  numpy, soundfile, pydub and transformers, all of which are pinned in the
  Dockerfile.
- **triton removed.** 148 MB that only `torch.compile`/inductor loads. The
  CI smoke step imports torch and runs a fp16 matmul, so a removed library
  that the server actually needs fails the build. cuSPARSELt stays because
  `libtorch_cuda.so` links it.

## Routes

| route | meaning |
| --- | --- |
| `GET /health` | 200 while downloading or loading; 500 shape only if boot failed |
| `GET /ready` | 200 once the model and warmup are done; 503 before. Returns GPU name, VRAM, download/load/warmup timings, torch/CUDA versions |
| `POST /synthesize` | one row (`text`) or up to 8 rows (`items`), sharing one reference voice |

`/synthesize` takes the live contract's body:

```json
{
  "reference_audio_base64": "<WAV or FLAC bytes>",
  "reference_transcript": "Hi — I'm an AI narrator on Echomancer. Here's how I sound.",
  "items": [{"key": "s1", "text": "The harbour was quiet that morning."}],
  "num_step": 16,
  "preprocess_prompt": false,
  "seed": 7
}
```

`accept: audio/wav` (or `?format=wav`, or `"response": "wav"`) returns the
raw WAV for a single row. Otherwise it returns JSON with `wav_b64` per row
plus `infer_s`, `gpu_wall_s`, `audio_s`, `rtf`, `pieces` and `vram`. Either
way the timing and VRAM numbers are also on response headers
(`X-Infer-Seconds`, `X-RTF`, `X-Peak-Vram-MB`, ...).

Reference audio must be WAV or FLAC. That keeps ffmpeg out of the image; the
benchmark converts its MP3 reference to WAV before sending it.

## Build

The laptop has no Docker, so the image is built on a hosted runner. The
workflow is dispatch-only: a push trigger would fire a build on every commit
to this branch and fail at publish, because the default package name is
currently an orphan that `GITHUB_TOKEN` cannot write (see
`BENCHMARK.md` → "What is left").

```powershell
gh workflow run build-salad-omnivoice.yml --ref salad-omnivoice-slim `
  -f image_name=omnivoice-salad-slim
gh run watch
```

`.github/workflows/build-salad-omnivoice.yml` runs the offline tests, builds
`salad-omnivoice-test/Dockerfile` for `linux/amd64`, and pushes
`ghcr.io/joelntemuse24/omnivoice-salad-slim:slim`. Both the uncompressed
`docker image inspect` size and the compressed manifest size are printed in
the job summary. The package is intended to stay private.

## Deploy and benchmark

```powershell
$env:SALAD_API_KEY = [Environment]::GetEnvironmentVariable('SALAD_API_KEY', 'User')
$env:GHCR_READ_PAT = [Environment]::GetEnvironmentVariable('GHCR_READ_PAT', 'User')
python salad-omnivoice-test/salad_bench.py --image ghcr.io/joelntemuse24/omnivoice-salad-slim:slim
```

`--priority batch` is the default and the cheapest tier. If its pool reports
no nodes (SaladCloud showed `available_gpu_batch: 0` while low, medium and
high had capacity), pass `--priority low`: the same GPU class, $0.050/hr. The
cost report prices every tier either way.

The script reads both keys from the Windows User environment, so no shell
restart is needed, and never prints them. It creates one replica on RTX 3060
Ti (8 GB, `batch` priority, $0.030/hr) with 4 CPU, 12 GB RAM, 30 GiB
storage, private GHCR basic auth, Container Gateway on port 8080, a
`/health` startup probe (`failure_threshold: 20`) and a `/ready` readiness
probe. Then it runs:

| test | shape |
| --- | --- |
| A | cold first inference, one section |
| B | two warm solo runs, one section each |
| C | 4-row batch |
| D | 8-row batch |

Each test records wall time, audio duration, RTF, peak VRAM and the margin
to SaladCloud's 100 s Container Gateway timeout. One WAV is kept as
`sample-a.wav` and its duration, RMS and silence check are reported, and the
measured RTF is turned into a 10-hour-audiobook cost against the Modal L4
baseline.

Cleanup is inside `try/finally`, so the group is stopped and deleted even
when a benchmark raises. The script then polls
`GET /organizations/echomancer/projects/default/containers` until it returns
`{"items":[]}` and prints the verification.

## Known limits

- A book section that takes longer than 100 s of wall time cannot ride one
  Container Gateway call. The benchmark reports the margin per test; the
  fix is more, smaller sections, not a longer timeout.
- SaladCloud nodes are interruptible. The group is not left running after
  the benchmark, so an interruption only affects a measurement, not a
  service.
