# Kokoro on the Contabo box

> This is the **Modal-disabled** path. Drew, Walter, Arthur, and Heart are
> spoken by `scripts/kokoro/server.py` on the same six-core host as the
> take-home worker. The worker only changes four URL values. Rollback is those
> four values pointing back at the Modal hosts.

Nothing here deploys to Modal, starts a GPU, or changes the Modal fleet. The
server is a separate pm2 process bound to `127.0.0.1`, so it is not reachable
from the internet and does not need a Caddy block.

## What it is

`scripts/kokoro/server.py` is the self-hosted twin of the
`echomancer-sowell` Modal class (`modal/sowell_worker.py`). It answers the
**same** contract the worker already speaks:

| | |
|---|---|
| Path | `POST /` — the only path the worker uses. `GET /health` is for you. |
| Auth | `Authorization: Bearer <token>`, same header |
| Body | `{text, voice?, speed?, prosody?, master?, jobId?, sectionIndex?}` or `{warm: true}` |
| Audio | `audio/wav`, or the mastered-MP3-then-WAV bundle (`application/x-echomancer-kokoro-bundle`) |
| Headers | `x-sowell-*` timings, `x-kokoro-voice`, `-speed`, `-pronunciation`, `-runtime: onnx`, `-mp3-bytes`, `-wav-bytes` |
| Busy | `429` with `{"ok": false, "deferred": true}`, exactly like a saturated container |

Speech is `onnx_engine.OnnxEngine.speak` — the function the Modal ONNX
container calls. Same misaki G2P, same `pronounce.py` lexicon, same phoneme
runs, same pinned style row (Drew row 300), same `drew_speed` (0.88 applied
once), same 16-bit WAV quantisation, same optional ffmpeg mastering from
`master.py`. **The audio is the same forward**, so no cache variant moves and
a section already stored is not re-spoken.

`prosody: "G"` is refused with the same 400 the ONNX container gives (G is a
torch hook). Drew always asks for G, so a Drew book stays on Modal.

## Concurrency and threads

| Knob | Default | Where |
|---|---|---|
| `KOKORO_LOCAL_CONCURRENCY` | **5** with `KOKORO_LOCAL=1`; **1** in opener mode | Both the server and the worker. Lanes served at once. |
| `KOKORO_ONNX_THREADS` | **1** with `KOKORO_LOCAL=1`; **4** in opener mode | The server. ORT intra-op threads per session. |
| Ceiling | 8 lanes, and never more than `cores - 1` | Both sides clamp. |

Local-fleet mode (`KOKORO_LOCAL=1`) is five lanes × one thread = five busy
cores of the six, which leaves one for the worker's own ffmpeg mastering and
Node. Opener mode (Modal stays the fleet, `KOKORO_LOCAL_OPENER_URL` only)
defaults to one lane × four threads: the worker sends one section-0 request,
so those cores speed that forward. Explicit env overrides still win. The
daemon reads `KOKORO_LOCAL` from its process env, or from `.env.worker` when
that process value is unset, because pm2 starts `echomancer-kokoro`
separately from the take-home worker. The server clamps itself to
`cores - 1`, so a value of 8 on the six-core box still serves 5 in
local-fleet mode; the extra request gets the 429 the worker already retries.

This is the measured shape on this box: one ORT thread per lane, three lanes
ran three 6.8 s sections in 2.8 s wall (about 2.4× realtime each) with peak RSS
1.9 GB for the whole process. One lane alone did 4.45 s of audio in 1.78 s.
The weights are shared between lanes: five lanes are one copy of the graph,
not five.

## Install

All commands as the user that runs pm2. `$APP` is the checkout,
`/opt/echomancer/app` in the current install.

```bash
APP=/opt/echomancer/app
MODELS=/opt/echomancer/models
sudo apt-get update && sudo apt-get install -y espeak-ng ffmpeg

# 1. The serving venv. No torch: RSS stays near 2 GB instead of several.
python3 -m venv /opt/echomancer/venv
/opt/echomancer/venv/bin/pip install -r $APP/scripts/kokoro/requirements.txt
/opt/echomancer/venv/bin/pip uninstall -y spacy-curated-transformers

# 2. The export venv. This one has torch, and is only used to build the graph.
python3 -m venv /opt/echomancer/export-venv
/opt/echomancer/export-venv/bin/pip install \
  --index-url https://download.pytorch.org/whl/cpu 'torch==2.15.0+cpu'
/opt/echomancer/export-venv/bin/pip install -r $APP/scripts/kokoro/requirements-export.txt

# 3. Models. Downloads the pinned hexgrad/Kokoro-82M files, verifies every
#    SHA-256, and exports kokoro-v1_0.onnx plus the Heart pack.
sudo mkdir -p $MODELS
sudo chown "$USER" $MODELS
KOKORO_MODELS_DIR=$MODELS PYTHON=/opt/echomancer/export-venv/bin/python \
  bash $APP/scripts/kokoro/setup-models.sh
```

`setup-models.sh` prints the voices it wrote. Heart comes from the
pinned revision and needs nothing from us. Arthur's export comes from
weights supplied out of band.

### Drew (required — he is the app default)

Drew's weights are supplied out of band and are **not** in this repository.
Copy them to the host, then export his graph:

```bash
mkdir -p $MODELS/drew-incoming
# scp the checkpoint and voice pack here, then:
DREW_KMODEL=$MODELS/drew-incoming/step00900_kmodel.pth \
DREW_VOICE_PACK=$MODELS/drew-incoming/step00900_voice.pt \
KOKORO_MODELS_DIR=$MODELS PYTHON=/opt/echomancer/export-venv/bin/python \
  bash $APP/scripts/kokoro/setup-models.sh --drew
```

That writes `$MODELS/drew/drew.onnx`, `drew.npy`, and `manifest.json` (with
the style row pinned to 300 and `drew_speed` 0.88 unchanged). A host without
these files still serves the other three voices; Drew's requests answer `503
DREW_UNAVAILABLE` instead of being spoken by a substitute.

### Walter (optional)

Walter's pack is the private `voices/sowell/am_sowell_avg.pt`, also not in the
repository. Copy it to `$MODELS/.cache/am_sowell_avg.pt` and re-run
`setup-models.sh`. Without it, Walter is absent from `/health` and answers a
named error; nothing else changes.

### Verify before starting

```bash
/opt/echomancer/export-venv/bin/python $APP/scripts/kokoro/verify_models.py \
  --stock $MODELS/kokoro --drew $MODELS/drew
```

Expect `stock: ok (… files, sha256 verified)` and the voice list. Drew reports
"absent" when you have not exported him yet.

## Start it

```bash
export KOKORO_TOKEN="$(openssl rand -hex 24)"   # save this value
cd $APP
KOKORO_TOKEN=$KOKORO_TOKEN KOKORO_PYTHON=/opt/echomancer/venv/bin/python \
  pm2 start scripts/kokoro/ecosystem.config.cjs
pm2 save
curl -s -H "Authorization: Bearer $KOKORO_TOKEN" http://127.0.0.1:8794/health
```

`ecosystem.config.cjs` reads `KOKORO_LOCAL` from the pm2 shell, or from
`.env.worker` when that shell did not export it. Restart `echomancer-kokoro`
after changing that flag so the daemon boots in the matching mode.

`/health` is the check. Production opener mode (`KOKORO_LOCAL` unset) reports:

```json
{"ok": true, "runtime": "onnx", "threads": 4, "workers": 1,
 "voices": ["af_heart", "am_sowell"], "drew": true, "arthur": true,
 "drewError": null, "arthurError": null, "rssMb": 1900}
```

Local-fleet mode (`KOKORO_LOCAL=1` in `.env.worker` or the daemon env)
reports `"threads": 1, "workers": 5`. `ok` means the graph sessions are open
and calls can be served. In local-fleet mode, `workers` is the lane count —
make the worker's `KOKORO_LOCAL_CONCURRENCY` the same number.

A boot writes one line with the load time and the plan. Opener mode:

```
[kokoro-local] cores=6 threads=4 workers=1 load_s=3.5 drew=True
```

Local-fleet mode writes `threads=1 workers=5`.

The server refuses to bind anything but loopback (`KOKORO_HOST` must be
`127.0.0.1`, `localhost`, or `::1`), and `ecosystem.config.cjs` never passes
another host.

## Worker env changes

In `/opt/echomancer/app/.env.worker`, then `pm2 restart echomancer-takehome`.

**Set:**

```bash
# All four voices now come from this host. The URLs are the origin only:
# the worker rejects a URL with a path.
KOKORO_LOCAL=1
KOKORO_LOCAL_CONCURRENCY=5

DREW_ENABLED=1
DREW_URL=http://127.0.0.1:8794
DREW_TOKEN=<the KOKORO_TOKEN value>

SOWELL_ENABLED=1
SOWELL_URL=http://127.0.0.1:8794
SOWELL_TOKEN=<the KOKORO_TOKEN value>

ARTHUR_ENABLED=1
ARTHUR_URL=http://127.0.0.1:8794
ARTHUR_TOKEN=<the KOKORO_TOKEN value>

HEART_ENABLED=1
HEART_URL=http://127.0.0.1:8794
HEART_TOKEN=<the KOKORO_TOKEN value>
```

`KOKORO_LOCAL=1` is what makes a loopback URL valid: the worker otherwise
refuses one under `WORKER=1`. It also makes the lane count come from
`KOKORO_LOCAL_CONCURRENCY` instead of the Modal fleet, so the `kokoro`
provider-slot cap is five and the worker cannot ask for more calls than the
server has lanes. After writing that flag, restart both
`echomancer-takehome` and `echomancer-kokoro`. The daemon reads
`KOKORO_LOCAL` from `.env.worker` and then boots five one-thread lanes.

**Leave alone:**
`KOKORO_STREAMS_PER_CONTAINER`, `SOWELL_BOOK_LANES`.

The section cache is unchanged. A section is keyed by the voice variant and
the `x-kokoro-runtime` the server reports (`onnx`), which is what the worker
already required, so takes recorded on Modal ONNX still match and nothing in
the library is re-spoken.

## Modal fleet, local opener only

Leave the four voice URLs and tokens on Modal and leave `KOKORO_LOCAL` unset.
Set `KOKORO_LOCAL_OPENER_URL=http://127.0.0.1:8794` on the take-home worker
and keep `KOKORO_RUNTIME=onnx`. Also set `KOKORO_TOKEN` on that worker to the
same bearer the local daemon expects. The per-voice tokens stay the Modal
secrets, so the opener prefers `KOKORO_TOKEN` and only falls back to a voice
token when `KOKORO_TOKEN` is unset. Restart the worker. Section 0 is spoken
on this daemon when `/health` reports that voice; sections 1+ stay on Modal
and start without waiting for section 0. A miss falls back to Modal.

Do not set this URL when the worker is on torch. Drew never uses the
opener: Prosody G is not the local ONNX forward, so section 0 stays on
Modal. Arthur's default Track 8 may use the opener; his optional Prosody G
(`ARTHUR_PROSODY_RULES=1`) stays on Modal for the same reason. Heart and
Walter render stock and may use it. A host missing Walter's pack or Drew's
export skips that voice only.

## Checks

```bash
# One section, straight to the server. Expect audio/wav and x-kokoro-runtime: onnx.
curl -sS -D /tmp/h.txt -o /tmp/one.wav \
  -H "Authorization: Bearer $KOKORO_TOKEN" -H 'content-type: application/json' \
  -d '{"text":"The harbor was quiet after the rain.","voice":"drew","speed":1}' \
  http://127.0.0.1:8794/
grep -Ei 'content-type|x-kokoro' /tmp/h.txt

# A warm is answered without audio (the worker's "New Book" hold).
curl -sS -H "Authorization: Bearer $KOKORO_TOKEN" -H 'content-type: application/json' \
  -d '{"warm":true}' http://127.0.0.1:8794/

# The worker's own view of the four voices.
cd $APP && npx tsx -e 'import("./src/lib/tts/drew-voice").then(m=>console.log(m.drewEndpoint()))'
```

Then one short book from the dashboard and read
`pm2 logs echomancer-takehome` and `pm2 logs echomancer-kokoro`. A section
line looks the same as it did on Modal, with `x-kokoro-runtime=onnx`.

## Rollback to Modal

Put the four URLs and tokens back to the Modal hosts, remove `KOKORO_LOCAL`,
and restart the worker and the Kokoro daemon. No code change and no cache
change: the Modal ONNX app reports the same `x-kokoro-runtime` and the same
pronunciation id. With `KOKORO_LOCAL` unset, `echomancer-kokoro` boots back
in opener mode (one lane, four threads).

```bash
# In .env.worker
KOKORO_LOCAL=            # or delete the line
# KOKORO_LOCAL_CONCURRENCY can stay; it is ignored without the flag
DREW_URL=https://<workspace>--echomancer-sowell-speaker-speak.modal.run
SOWELL_URL=https://<workspace>--echomancer-sowell-speaker-speak.modal.run
ARTHUR_URL=https://<workspace>--echomancer-sowell-speaker-speak.modal.run
HEART_URL=https://<workspace>--echomancer-sowell-speaker-speak.modal.run
# tokens: back to the echomancer-sowell secret
```

```bash
pm2 restart echomancer-takehome
pm2 restart echomancer-kokoro   # opener mode: threads=4 workers=1
# pm2 stop echomancer-kokoro && pm2 save   # optional: stop the daemon
```

A book that was generating while you switch keeps its stored sections; only
the ones still to speak are made on the other host.

## Troubleshooting

| Symptom | Cause |
|---|---|
| Every call `401` | `KOKORO_TOKEN` is unset in the server's environment. The boot line says so. |
| `ok: false` on `/health` | The graph did not open: check `KOKORO_ONNX_DIR` and run `verify_models.py`. |
| `drew: false` | `$MODELS/drew` has no `manifest.json`; run `setup-models.sh --drew`. |
| `503 DREW_UNAVAILABLE` | Same as above. Drew is never swapped for another voice. |
| Worker says "take-home VM is refused" | `KOKORO_LOCAL=1` is missing from `.env.worker`. |
| Frequent `429 deferred` | The worker's `KOKORO_LOCAL_CONCURRENCY` is above the server's `workers`. Make them equal. After setting `KOKORO_LOCAL=1` in `.env.worker`, restart `echomancer-kokoro` so it boots five lanes. |
| A whole book slower than expected | `pm2 logs echomancer-kokoro` shows `workers=`; a value of 1 with `KOKORO_LOCAL=1` means the daemon is still in opener mode. Restart it after the flag is in `.env.worker`. |
