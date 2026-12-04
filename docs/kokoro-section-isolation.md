# Kokoro section I/O isolation

A long Drew book (job `a0ad7a2b`, 2,505 sections) held the shared take-home
worker on per-section fetch, upload, and live join while it also held most
of the Kokoro fleet. Other books slowed down on that one process.

## What other queues do

Celery, SQS, and Sidekiq keep the message small: a job id, not the audio.
A worker pool owns one kind of work. The process that decides the next
section does not also run ffmpeg for every section of every book. The S2
clone path already follows that shape. The container writes each MP3 to R2
and returns `storage_key`. The worker stores metadata.

## Two shapes

**Container writes the section.** `speak()` on `echomancer-sowell` masters
the take, PUTs `sections/NNNN.mp3` to R2, and returns the key, duration,
and bytes. The worker does not download the WAV. Live join and the final
concat run as their own Modal CPU tasks, one book at a time, so one book's
ffmpeg cannot sit on the shared event loop. This needs a deploy of
`echomancer-sowell` and a worker that understands the metadata response.
It is not in this change.

**Skip the shared-worker join.** `KOKORO_ISOLATE_IO=1` turns off the rolling
live join for a Kokoro book only. Section files still publish on the
worker. The end concat still runs, on Modal CPU when `CPU_RUNNER=modal`.
Unset or `0` keeps today's join. No Modal deploy.

The second shape is the one shipped here. The live-join queues are already
per book. The contention is the worker's ffmpeg and the event loop, which
is what the flag stops spending on a Kokoro book.

## Already on the container

`KOKORO_CONTAINER_MASTER=1` (default off) makes the Kokoro container run the
podcast chain and return a mastered MP3 beside the WAV. The worker still
downloads that body. Turning the flag on does not move the bytes to R2.

## Follow-up

Deploy `echomancer-sowell` so `speak()` uploads the section and returns
JSON only. Then point the live join at a per-book Modal CPU task. Leave
`echomancer-s2-clone` at `min_containers` 0 and `max_containers` 1.
