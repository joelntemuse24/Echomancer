# Esther

Esther replaces Ava and Libby in the picker once she is configured. The
voice is Kokoro-82M `af_heart` (American female) on the same Modal CPU app
as Arthur and Walter (`echomancer-sowell`). It uses the stock Kokoro-82M
base model and the `af_heart` voice pack. It is not Drew's fine-tune, not
an OpenRouter voice, and not the Sowell pack. There is no GPU.

The customer-facing name is the constant `HEART_DISPLAY_NAME` in
`src/lib/tts/heart-voice.ts` (`Esther`). The catalog id stays `heart`. The
voice pack stays `af_heart`. The env names stay `HEART_ENABLED`,
`HEART_URL`, and `HEART_TOKEN`.

A book already stored as Ava or Libby stays on Edge and is not spoken again.
A book already stored as Michelle stays on Edge. A book already stored as
Clara stays on Fish. Until the three `HEART_*` variables are set, Ava and
Libby stay on the picker and a new request that names either stays on Edge.
Clara stays on Libby. Michelle stays on Edge. An explicit `heart` or
`af_heart` request is 503 `HEART_NOT_CONFIGURED` and inserts no row. After
the endpoint is set, a new request or saved pick that names `ava`, `libby`,
`clara`, or `michelle` is Esther. A request that names no voice is Drew.

## One app, not a second fleet

The class has `min_containers=0`, no `max_containers` ceiling, 2 CPU, and an
8192 MB memory default. Production ONNX serves four calls per container.
The Torch path uses four threads. `@modal.enter` loads one
Kokoro model. American phonemes (`lang_code='a'`) speak Walter and Esther.
British (`lang_code='b'`) speaks Arthur. Drew is the second resident kmodel
when its volume is mounted. Esther's style index stays `None`, so the stock
pack stays length-indexed. Drew's pinned row 300 and Drew's prosody rules
are not applied.

The extra pack is one `(510, 1, 256)` float32 tensor, about half a megabyte,
loaded on the American pipeline Walter already uses. It does not add a
model or a pipeline. Cold start adds that file read and its hash. Arthur,
Walter, and Drew weights and their render path are unchanged, so those
takes stay bit-identical when rendered with the same runtime.

Esther, Arthur, Walter, and Drew share one Modal fleet that scales to the
workspace account limit. Idle scale-down is 5 s. Esther packs
at `KOKORO_CPU_SECTION_CHARS` (350 by default with ONNX, 700 with Torch)
like the other Kokoro-CPU voices.
The circled-plus warmup includes her: `heart` is in `KOKORO_CPU_VOICE_IDS`,
so an Esther pick warms the `kokoro` pool. `@modal.enter` has already loaded
`af_heart` with the other packs.

`HEART_URL` is the same `speak` host Modal prints for this app. Set it
**after** the app that returns `x-kokoro-voice: af_heart` is deployed. Until
then the card is absent. An older app that ignores `voice` does not get to
store audio: the worker rejects a body with no `af_heart` header.

`SOWELL_BOOK_LANES` is one worker pin for Esther, Arthur, Walter, and Drew
together.

## Deploy

GitHub Actions deploys the shared `echomancer-sowell` app. See
[Service deploys](../DEPLOYMENT.md#service-deploys) for the workflow and the
[tagged operator fallback](../DEPLOYMENT.md#operator-fallback-tagged-release).

The image copies `voices/af_heart.pt` from Kokoro-82M revision
`f3ff3571791e39611d31c381e3a41a3af07b4987` and refuses any other hash
(`0ab5709b8ffab19bfd849cd11d98f75b60af7733253ad0d67b12382a102cb4ff`).

With the flag unset, Ava and Libby stay listed and keep speaking on Edge.
Set the worker first, then Vercel, so the picker offers Esther only once
the worker can speak her.

On the worker, after that deploy:

```bash
HEART_ENABLED=1
HEART_URL=https://<workspace>--echomancer-sowell-speaker-speak.modal.run
HEART_TOKEN=<the same SOWELL_TOKEN value>
```

Host only, no path. `HEART_URL` is the same host as `ARTHUR_URL` and
`SOWELL_URL` when Modal prints one `speak` endpoint. Restart the worker
with `--update-env` so pm2 picks up the three variables. Then set the same
three on Vercel so the voices API lists the card. Sowell's, Arthur's, and
Drew's variables stay as they are.

Until `HEART_ENABLED=1` plus a host and token are set, Esther is absent
from the picker and Ava and Libby stay. A new request that names `heart`
or `af_heart` returns 503 `HEART_NOT_CONFIGURED` and no row is inserted.
A new request that names Ava, Libby, Clara, or Michelle does not.

## Rollback

Unset `HEART_ENABLED` on the worker and on Vercel, and restart the worker
with `--update-env`. Esther's card disappears and Ava and Libby return.
Stored Esther audio still plays. Stored Ava and Libby audio still plays on
Edge. Stored Clara audio still plays on Fish. Stored Michelle audio still
plays on Edge. Do not point Esther at OpenRouter.

## Cache

Esther's sections use `kokoro82m-a-af_heart-f3ff3571791e-g2plex1`. Arthur's key is
the stock-plus-denoised id `arthur-kokoro82m-kokoro-v1_0-denoised-…`. Drew's key is the fine-tune id
`drew-kokoro82m-ft-…`. Ava's and Libby's Edge takes stay under the Edge
key. They are not replayed as Esther.

## Speed

Measured on one CPU host, stock Kokoro-82M, 4 Torch threads, after a
one-line warmup. The text is the harbor paragraph from
`modal/sowell_bench.py` (720 characters). This is not a Modal container
(`cpu=2`); it is the same process speaking the stock pack.

| Voice | Wall | Audio | RTF | Chars/s |
| --- | --- | --- | --- | --- |
| `af_heart` | 8.04 s | 41.12 s | 5.12 | 89.6 |

Esther does not add a pass and does not use Drew's weights.

## Preview

`public/voice-previews/heart.mp3` is a local CPU take of `PREVIEW_TEXT`
from the pinned `af_heart` file, mastered with
`scripts/previews/master-preview.ts` (the same podcast chain as a Drew
preview). The file name stays `heart.mp3`. The card's label and its
preview alt text say Esther. Re-record it when `PREVIEW_TEXT` changes.
`ava.mp3` and `libby.mp3` stay on disk. While Ava and Libby are listed,
their cards play those files. Once Esther is configured, a preview request
that names Ava or Libby is served Esther's sample.
