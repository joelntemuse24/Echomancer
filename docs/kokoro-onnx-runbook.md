# Kokoro ONNX deploy

CPU-only. This does not touch `echomancer-omnivoice` or a GPU. Drew's native
Kokoro speed is **0.88**, applied once in `scripts/sowell/drew.py`
(`DREW_NATIVE_KOKORO_SPEED`). The app still sends 1.0. On this graph 0.88
is about 5–6% longer than 1.0 (123.1 s versus 116.4 s on a two-minute
passage). Style row **300** stays. The take-home cache
key is `drew-kokoro82m-ft-stageA-step00900-style300-<runtime>-speed0.880-g2plex1`.
The worker's `KOKORO_RUNTIME` picks `torch` or `onnx`. The provider stores
the bytes only when `x-kokoro-speed`, `x-kokoro-runtime`, and
`x-kokoro-pronunciation` match that key. Esther, Arthur, and Walter
require the pronunciation header the same way.
A worker that ships before the image refuses the old 0.88 container instead
of caching it, and a torch rollback does not replay an ONNX take. The
ONNX path accepts unruled requests; Prosody G requires Torch.

GitHub Actions deploys production with `KOKORO_RUNTIME=onnx` and four
streams per container. The app code still defaults to Torch (one call per
container) if `KOKORO_RUNTIME` is unset. There is no `max_containers`
ceiling on either runtime. A Modal book asks for the Contabo host
in-flight cap, and its sections default to about 350 characters with
ONNX. Torch keeps 700-character sections.

ONNX memory defaults to **8192** MB. Four concurrent Drew sections peaked
at 5.9 GB, and at 5.0 GB with `enable_mem_pattern=False` and arena
`kSameAsRequested` (both set on the session). Modal `memory=` is a
scheduling request, not an OOM guard: a container can still be killed
above it. `x-kokoro-rss-mb` is `ru_maxrss`. `x-kokoro-cgroup-mb` is the
cgroup peak when that file exists, and the same RSS figure otherwise.

## 1. The image needs Walter's pack

`workers/sowell/Dockerfile` copies the gitignored
`voices/sowell/am_sowell_avg.pt`. Actions fetches it from the private Modal
Volume for the selected build and verifies it against the manifest. See
[Private deployment assets](../DEPLOYMENT.md#private-deployment-assets).

## 2. Export Drew before the ONNX app serves him

Drew's graph is not in the image. Until
`/kokoro/retrain_v3/stageA/onnx/manifest.json` exists on the volume the app
mounts, an ONNX Drew request is 503 `DREW_UNAVAILABLE`. There is no torch
fallback inside the ONNX process.

The test volume `echomancer-onnx-test331` already holds a matching export
at volume path `/drew` (`drew.onnx`, `drew.npy`, `manifest.json`, style
index 300). The volume mounts at `/andrew-distill`, so the container
reads it at `/andrew-distill/drew`.
Its `kmodelSha256` is
`6ebdc982990b45aacf6113525fc659d2f71fb9cebd11c1f9386876e3b3792371` and its
`voiceSha256` is
`e821f9c3553dbcb1e50f1e8c78d4ddad57e66f9f3cbe148b0e48884e5e4f93b0`. Those
are the SHA-256 of `andrew-distill`
`/kokoro/retrain_v3/stageA/step00900_kmodel.pth` and `step00900_voice.pt`
as read on 26 Nov 2026. Re-export only if those source hashes change.

Production export writes the production volume. It is an owner command.
Do not run it from an agent, and do not point `DREW_VOLUME_NAME` at
`andrew-distill` on a test app (`Volume.from_name(..., create_if_missing=True)`
would create a volume if the name were wrong, and `export_drew_onnx`
commits the mounted volume).

```bash
# Owner, production volume. CPU only. One container.
modal run modal/sowell_worker.py::export_drew_onnx
```

A test export uses a different volume and does not commit `andrew-distill`:

```bash
SOWELL_APP_NAME=echomancer-sowell-onnxtest331 \
SOWELL_SECRET_NAME=echomancer-sowell-onnxtest331 \
DREW_VOLUME_NAME=echomancer-onnx-test331 \
DREW_ONNX_DIR=/andrew-distill/drew \
modal run modal/sowell_worker.py::export_drew_onnx
```

`read_manifest` refuses the files if the hashes drift.

## 3. Deploy

Use [GitHub Actions](../DEPLOYMENT.md#service-deploys) for the shared
`echomancer-sowell` app. Production uses `KOKORO_RUNTIME=onnx` and
`KOKORO_STREAMS=4`, with `DREW_ONNX_DIR` and `ARTHUR_ONNX_DIR` unset. The
default Arthur export is `/andrew-distill/kokoro/arthur/onnx`; Drew uses
the default path above. Keep these exports available before routing requests
to ONNX.

The runtime and stream count are baked into the image at deploy time. Each
production container serves four calls (`@modal.concurrent` plus a
semaphore), with `cpu=2` and the default `memory=8192`.

ORT sessions, their thread pools, and the engine locks are created in the
plain `@modal.enter`, after a memory snapshot restores. The snap enter
loads packs and G2P only. A Drew export that is missing at boot is retried
on the next Drew request, under the engine lock. A snapshot taken before
`export_drew_onnx` does not 503 forever.

## 4. Worker env

On the take-home VM, then restart the worker:

```bash
KOKORO_RUNTIME=onnx
KOKORO_STREAMS_PER_CONTAINER=4
KOKORO_CONTAINER_MASTER=1
```

`KOKORO_RUNTIME` on the worker is the same value baked into the image. It
is part of Drew's cache key. Leave it unset while the deploy is still torch.

`KOKORO_STREAMS_PER_CONTAINER` must match the deploy. Unset with
`KOKORO_RUNTIME=onnx` is still 4. Unset with the torch image is one call
per container and 700-character sections. Container mastering publishes a
one-call section's MP3 from the Kokoro response. A split section and a
cache hit still master on the CPU app. The book join stays there too.
A Kokoro book fires the existing CPU warm at the start of the tick, on the
same hold and keepalive as a New Book warm, so the join container is
already up. A second tick does not POST again and does not start another
timer.

Drew always asks for `prosody: "G"`. ONNX answers 400, so a Drew book
stays on the L4.

## 5. Rollback

For a runtime rollback, use the
[tagged operator fallback](../DEPLOYMENT.md#operator-fallback-tagged-release)
with the known-good Torch release and its matching runtime settings. Torch
serves one call per container. Modal still scales to the workspace account
limit. Unset
`KOKORO_RUNTIME`, `KOKORO_STREAMS_PER_CONTAINER`, and
`KOKORO_CONTAINER_MASTER` on the worker and restart it. Torch reads the
checkpoint from the volume; it does not need the ONNX export. Drew's cache
key changes with the runtime, so ONNX sections are not replayed. New torch
sections use Kokoro speed 0.88.

## 6. Picker sample

`public/voice-previews/drew.mp3` is Kokoro **0.88**, style row 300, which
matches `DREW_NATIVE_KOKORO_SPEED`. Re-record it if that constant changes.
