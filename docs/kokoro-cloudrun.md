# Kokoro on Cloud Run

Drew, Walter, George, and Heart can be served from a plain container. The
image is `workers/kokoro/Dockerfile`. The process is `scripts/kokoro/serve.py`,
the same FastAPI contract as `scripts/kokoro/server.py` and the Modal class
`echomancer-sowell`: `POST /` with a bearer, JSON in, WAV (or the mastered
bundle) out, `429 {"ok":false,"deferred":true}` when every lane is busy.

Modal stays the spillover. Nothing in production moves until the worker env
below is set. This document does not deploy, and it does not change a Modal
app.

The audio is the same forward: `onnx_engine.OnnxEngine.speak`, Drew speed
0.88 applied once, Drew style row 300, Walter's length-indexed style, George
and Heart at speed 1.0. A container holds one single-thread ONNX session per
lane (the 8×1 layout). The lane count defaults to the vCPU count, capped at
8, and `KOKORO_CONCURRENCY` can raise it up to 16 on a machine that has the
cores.

## Weights

Private files stay out of git. The archive root, or the mounted directory, is:

```
kokoro/manifest.json
kokoro/kokoro-v1_0.onnx
kokoro/vocab.json
kokoro/am_sowell.npy
kokoro/bm_george.npy
kokoro/af_heart.npy
drew/manifest.json
drew/drew.onnx
drew/drew.npy
```

Build that tree with the existing exporter, on a machine that already has
the private packs. `scripts/kokoro/setup-models.sh` writes it under
`$KOKORO_MODELS_DIR` and verifies every SHA-256. Drew's checkpoint and
Walter's `am_sowell_avg.pt` are supplied out of band, the same files the
Modal volume and the Contabo host already use. Pack the two directories:

```bash
tar -C "$KOKORO_MODELS_DIR" -czf kokoro-weights.tar.gz kokoro drew
```

Three ways to hand the archive to the container:

1. **Cloud Storage volume (preferred).** Upload the two directories to a
   private bucket. The deploy script mounts the bucket at
   `/opt/kokoro/models`. On startup the process copies them onto instance
   disk (`KOKORO_STAGE_WEIGHTS=1`) so inference does not read through FUSE.
   The service account needs `roles/storage.objectViewer` on that bucket.

2. **Startup download.** Set `KOKORO_WEIGHTS_URL` to an `https` URL of the
   tar.gz and `KOKORO_WEIGHTS_TOKEN` to its bearer. The URL is fetched only
   when `kokoro/manifest.json` is missing. The token is not logged.

3. **Bake at build**, on a private builder:

   ```bash
   docker build -f workers/kokoro/Dockerfile \
     --secret id=kokoro_weights,src=./kokoro-weights.tar.gz \
     -t echomancer-kokoro .
   ```

   The secret does not stay in the image history. The extracted files do, so
   the image is then private too. A build with no secret still succeeds; the
   container waits for a mount or a URL.

A missing Drew export answers `503 DREW_UNAVAILABLE`. A missing Walter pack
answers a named error for Walter. George and Heart still serve.

## Deploy

`scripts/kokoro/deploy-cloudrun.sh` prints the commands and exits. `APPLY=1`
builds, pushes, and deploys. Defaults:

| | |
|---|---|
| Region | `europe-west1` |
| Execution | gen2, instance-based (`--no-cpu-throttling`), CPU boost |
| CPU / memory | 8 vCPU, 16 GiB |
| Concurrency | 8, matching one session per vCPU |
| Scale | min instances 0, max instances 16 |
| Idle | $0. Min instances stay 0, so a quiet service has no instance. |
| Request timeout | 300s |
| Startup probe | `GET /health` every 5s, up to 240s |
| Auth | `KOKORO_TOKEN` from Secret Manager (`kokoro-token`). The platform invoker is public so the worker can keep sending `Authorization: Bearer`. The app returns 401 without that bearer. |

Create the secret before the first apply:

```bash
printf '%s' "$KOKORO_TOKEN" | gcloud secrets create kokoro-token --data-file=-
```

Use the same value the worker already sends, or set `KOKORO_PRIMARY_TOKEN`
to this secret and leave the per-voice tokens on Modal.

A smaller first cut is `CPU=4 MEMORY=8Gi CONCURRENCY=4`. Max instances can
sit anywhere in 16–32; 16 is the default because the worker's Kokoro call
cap is 64 and 8×8 already covers it. Raising max instances does not spend
money while the count of live instances is zero.

Budget alert, once per billing account:

```bash
gcloud billing budgets create \
  --billing-account=BILLING_ACCOUNT \
  --display-name="Echomancer Kokoro Cloud Run" \
  --budget-amount=50EUR \
  --filter-services=services/run.googleapis.com \
  --threshold-rule=percent=50 \
  --threshold-rule=percent=90 \
  --threshold-rule=percent=100
```

Koyeb and Scaleway run the same image: listen on `$PORT`, scale to zero,
put the bearer in the platform's secret store, and mount or download the
weights the same way. The Cloud Run flags above are the sizing to copy.

## Worker env

Leave this unset until the service is up. Unset, each voice keeps calling
its current URL.

```bash
KOKORO_PRIMARY_URL=https://echomancer-kokoro-xxxxx.europe-west1.run.app
KOKORO_PRIMARY_TOKEN=        # omit to reuse each voice's existing token
KOKORO_PRIMARY_LANES=32      # calls one book may open; omit to keep today's cap
KOKORO_PRIMARY_TIMEOUT_MS=120000
# KOKORO_SPILLOVER=0         # set to stop the fallback. Default is on.
```

`DREW_URL`, `SOWELL_URL`, `GEORGE_URL`, and `HEART_URL` stay where they are.
A primary 429, 5xx, timeout, or connection error is retried on that voice's
URL (Modal for Walter, George, and Heart; the loopback server for Drew while
`KOKORO_LOCAL=1`). A 400 or 401 is returned as-is. A dropped client sets a
flag the forward checks between phoneme runs and asks ONNX Runtime to stop
the run already in progress, so the spillover is not a second full take.
`KOKORO_PRIMARY_LANES` is the book's fan-out even when `KOKORO_RUNTIME` is
unset. Unset lanes keep the torch cap of 16.

`KOKORO_PRIMARY_LANES` is what lets a solo book fan out. Without it, a
worker on `KOKORO_LOCAL=1` still opens 5 calls, and a Modal ONNX worker still
uses its container cap. 32 is four 8-vCPU instances. 64 matches today's ONNX
call ceiling and needs about eight 8-vCPU instances for the duration of the
book, then they scale to zero.

Restart the take-home worker after the env change. Extract, mastering, and
the final join stay on Contabo.

## Benchmark

Against any host that speaks the contract:

```bash
python scripts/kokoro/bench_endpoint.py \
  --url "$KOKORO_PRIMARY_URL" \
  --token "$KOKORO_TOKEN" \
  --parallel 8 \
  --voice drew
```

The line `audio_per_wall` is summed audio-seconds divided by wall-seconds
for that many parallel sections. A healthy 8×1 instance is well above 1.

## Rollback

Unset `KOKORO_PRIMARY_URL` and `KOKORO_PRIMARY_LANES`, restart the worker.
Voices go back to their configured URLs only. The Cloud Run service can stay
deployed at min instances 0, or be deleted; either way it costs nothing
while idle.
