# Backend audit, December 2026

Audit of `main` at `650c3ea9`. The search was the take-home worker, the TTS providers, the remote spend ledger, and the Modal clone planner. Each row below is a constant or a branch that decides a number the product did not measure, or a symbol nothing reads.

Open pull requests 372, 373, and 374 already cover the Kokoro lane cap, the remote book budget, and the shared-worker live join for job `a0ad7a2b`. This audit does not edit those branches.

Line numbers are `main`. Two follow-up branches change code. `cursor/omnivoice-pace-span-fdbf` makes every OmniVoice reference path use the speech span. `cursor/delete-dead-lane-constants-fdbf` removes two unread lane rates and an empty test reset. Neither branch needs a Modal deploy or a new environment variable.

## How a row is judged

Evidence is a file and a line on `main`. The assumption is the claim the number makes. Holds is whether that claim matches the code and the measurements already in the repo. Failure is a job, a pull request, or the behaviour the number can produce. Verdict is `DELETE`, `MAKE DYNAMIC`, `SIMPLIFY`, or `KEEP`. Triage is `fix now`, `before launch`, `defer`, or `in flight`.

## Tom Wolfe clone pace

The complaint was that a Tom Wolfe clone was paced from about 10 seconds of a 30 second sample. Pull request 367 (`dbb47ea6`, 2026-12-04) changed the aligned path. The other paths were checked against that complaint.

The audio OmniVoice receives on a long sample is still a cut of about 10 seconds, widened to 15 seconds when the cut has fewer than 15 words (`referenceWindowForWords` in `src/lib/tts/omnivoice-align.ts`). The pace multiplier is a separate number.

| Path | What it measures | Slice rate |
| --- | --- | --- |
| Aligned window | Speech span of the whole sample, first Whisper word to last (`omnivoice-reference.ts:261`, `wholeSampleWpm` at `omnivoice-align.ts:92`) | No. Fixed by 367. |
| Failed window | `measuredWpm(source \|\| trimmed.transcript, duration)` at `omnivoice-reference.ts:287`. Duration is the full file. `trimmed.transcript` is the proportional word slice and is the numerator only when the stored transcript and the Whisper text are both empty. Word times on this path are ignored. | The cut is not the usual numerator. Wall clock still counts leading silence, so a fast speaker looks slower. |
| Short file, 10.5s or less | `measuredWpm(transcript, duration)` at `omnivoice-reference.ts:240`. The file is the whole sample. Word times were discarded. | No slice of a longer file. A quiet lead-in still lowers the rate. |
| Preview | `planClonePreview` at `clone-preview.ts:125` uses `initialNarrationSpeed`, which is `0.85` for a clone (`INITIAL_SLOW_SPEED` in `narration-pace.ts:39`). | No measurement of the sample. |
| S2 fallback | `loadCloneReference` at `modal-clone.ts:498` downloads the full `sample_storage_path`. The request does not send `narrationSpeed`. | No words-per-minute, and the 10 second OmniVoice cut is not this file. |
| Cached speed and `-spd` | `omnivoiceTakehomeSpeed` at `process-job.ts:688` reads the stored `omnivoice_sample_wpm`. The section key includes that speed (`process-job.ts:712`). | The key matches the take when the stored number is the whole-sample rate. A wall-clock row keeps its number until `omnivoice_sample_wpm` is null or the sample changes. Rows from before 367 have a null sample rate and rebuild (`schema-migrate.ts:234`). |

`omnivoice_ref_wpm` and `omnivoice_sample_wpm` are written to the same number (`omnivoice-reference.ts:145`). Only `omnivoice_sample_wpm` is read for pace. `isCurrent` requires it to be greater than 0.

Fish fallback still walks `prosody.speed` toward 152 words per minute. `narrationSpeedStaysPut` (`process-job.ts:1310`) skips that walk for `omnivoice` and `modal`. A book that has moved to Fish is paced at the product target, not at the reference.

`OMNIVOICE_PACE_TARGET_WPM` is 160 (`omnivoice-align.ts:14`). Speed is `min(1, 160 / wpm)`, then clamped to 0.75 to 1.0. 160 is a compensation for a model that runs faster than the sample at speed 1. It is not a measurement of Tom Wolfe.

The pace branch (`cursor/omnivoice-pace-span-fdbf`, pull request 375) uses one function, `omnivoiceReferencePaceWpm`, on the short path, the aligned path, and the failed-window path. Word times win when they span more than 0.2 seconds. The proportional cut is not an argument. Preview, S2, and the 160 target stay as they are.

One short-file case still uses the wall clock. When the file is 10.5 seconds or shorter and a transcript is already stored, Whisper is not called, so there are no word times. That is the existing "do not transcribe a short stored sample" rule. The file is already the whole sample. A quiet lead-in on that file still lowers the rate.

## Ranked list

### 1. Per-book remote budget of $20 and 6 hours, charged $0.01 per Kokoro call

Evidence. `defaultBudgetCaps` in `src/lib/remote/layer.ts:409` uses `REMOTE_BOOK_BUDGET_USD` default 20, `REMOTE_DAILY_BUDGET_USD` default 80, `REMOTE_BOOK_BUDGET_MS` default 6 hours, and `REMOTE_DAILY_BUDGET_MS` default 12 hours. Drew, George, Esther, and Walter pass `estCostUsd: 0.01` (`drew.ts:54`, `george.ts:42`, `heart.ts:42`, `sowell.ts:112`). Fish passes `0.02` (`fish.ts:418`). The CPU runner passes `0.02` (`cpu/runner.ts:316`). Prewarm passes `0.1` (`remote/prewarm.ts:34`). OmniVoice passes `0` (`omnivoice.ts:358`).

Assumption. $0.01 is the cost of one Kokoro call, and $20 or 6 hours is enough for a book.

Holds. No. The $0.01 figure is a token in the ledger. It is not a Modal invoice. Kokoro calls were also counted in the GPU budget set.

Failure. Job `a0ad7a2b`, 2,505 sections, failed around section 1,939 with "This book is over its remote-call budget." Pull requests 372, 373, and 374 are the in-flight fix. 373 scales the per-book floor from section count. The $0.01 unit remains the thing being counted.

Verdict. `MAKE DYNAMIC`. Triage. `in flight`. Do not edit `layer.ts` or the four Kokoro `estCostUsd` sites in parallel with 373. Grounding the unit in Modal billing is the follow-up after 373 lands.

### 2. OmniVoice pace on the paths that still ignore word times

Evidence. See the Tom Wolfe section. `omnivoice-reference.ts:240` and `:287`.

Assumption. Every path that knows the sample's word times uses the speech span of the whole sample.

Holds. No. The aligned path does. The short path and the failed-window path use the file's wall clock. The failed-window expression can also take the proportional cut when no full transcript exists.

Failure. A quiet lead-in lowers words per minute, so `160 / wpm` stays closer to 1 and a fast speaker is not slowed. The Tom Wolfe report was the 10 second cut. That cut is no longer the aligned path's rate. The wall-clock paths are the remaining miss.

Verdict. `MAKE DYNAMIC`. Triage. `fix now`, pull request 375. The cache key moves only when the stored rate moves, so an old wall-clock take is not replayed as the new rate. A short file that already has a transcript still uses the wall clock, because Whisper is not called.

### 3. Warm lane rates 525 and 150

Evidence. `MODAL_LANE_WARM_CHARS_PER_SECOND = 525` at `modal-clone-lanes.ts:205`. `MODAL_LANE_WARM_PACK_CHARS_PER_SECOND = 150` at `modal-clone-lanes.ts:214`. The only readers are `expect` calls in `modal-clone-warm-batch.test.ts:77`. The comment on 150 says packing does not use it, and that an older 2,900 constant (realtime treated as characters per second) let one call swallow 31,000 characters on job `7e4a8b48`.

Assumption. These exports size a warm page.

Holds. No. The live planner uses batch width, section width, the body ceiling, and `cloneRowCharsPerSecond`.

Failure. None in production. The risk is a later edit that wires 150 back in and repeats `7e4a8b48`.

Verdict. `DELETE`. Triage. `fix now`, on `cursor/delete-dead-lane-constants-fdbf`.

### 4. Empty clone-guard test reset

Evidence. `resetModalCloneGuardForTests` at `modal-clone-guard.ts:162` has an empty body. Callers are `modal-clone.ts:307` and the `afterEach` hooks in the clone guard, lane, pack-budget, and cold-ttfa tests.

Assumption. The function clears per-job allowance state.

Holds. No. The daily character allowance was removed on 2026-11-07 after job `75944dc9` (492,425 characters used, 17,022 more refused, reported as "Clone provider modal failed" with no Modal access-log requests). `MODAL_S2_USER_DAILY_CHARS` and `MODAL_S2_GLOBAL_DAILY_CHARS` are unread. The tests that assert those names are not properties of the guard should stay.

Failure. None. The function exists so old tests compile.

Verdict. `DELETE`. Triage. `fix now`, in the same deletion branch as row 3.

### 5. Clone narration rate 900 per minute against planner rate 15.85 per second

Evidence. `CLONE_CHARS_PER_AUDIO_MINUTE = 900` at `modal-clone-guard.ts:13`, used by `cloneTakeIsTruncated` (`modal-clone-guard.ts:191`). The floor is half the expected duration. `estimateCloneObjectBytes` (`modal-clone-lanes.ts:230`) uses the same 900 to size 128 kbps bodies. `MODAL_CLONE_CHARS_PER_AUDIO_SECOND = 15.85` at `modal-clone-lanes.ts:624`. The comment says that figure is the smoke measurement, and that 900 is the product minute. 900 / 60 is 15.0, about 6 percent lower.

Assumption. One narration rate describes both truncation and the planner.

Holds. No. The two numbers disagree by about 6 percent.

Failure. No cited book. Truncation already allows a 50 percent miss, so the 6 percent gap sits inside that floor. The byte estimate that uses 900 is slightly high, so the 80 MiB body cap admits fewer rows. Changing it toward 15.85 could admit a wider page.

Verdict. `SIMPLIFY`. Triage. `defer`. Do not retune the byte estimate without a measured page that failed the cap, or a page that was wrongly rejected.

### 6. Kokoro characters per audio minute

Evidence. `KOKORO_CHARS_PER_AUDIO_MINUTE = 1000` at `kokoro-pool.ts:257`. The comment says Drew is about 170 to 180 words per minute. `kokoroAudioLaneCap` turns characters into container count with this rate and `KOKORO_AUDIO_SECONDS_PER_CONTAINER = 80` (`kokoro-pool.ts:255`).

Assumption. 1,000 characters is one minute of Drew.

Holds. Partly. One measured harbor paragraph in `AGENTS.md` is 719 characters and 39.7 seconds of audio, about 1,087 characters per minute. 1,000 is within about 8 percent of that paragraph. One paragraph is not a book rate, and words per minute is a different unit from characters per minute.

Failure. A book sized from this rate asks for a few more or fewer containers than the paragraph predicts. No failed job is cited.

Verdict. `KEEP`. Triage. `defer`. Do not replace 1,000 until more than one passage has been measured.

### 7. H100 list price in the ledger and in the planner bill

Evidence. `modal-clone.ts:650` charges `(workMs / 1000) * 0.001097`, or `0.05` when `workMs` is missing. The comment calls 0.001097 an estimate for the budget, not an invoice. `H100_USD_PER_HOUR = 3.95` at `modal-clone-lanes.ts:2369` is $3.95/h, the same $0.001097/s, used by `estimateCloneBookGpuBill`. A test locks 3.95 (`modal-clone-short-book-cost.test.ts`).

Assumption. List price is what the book costs.

Holds. No. Modal billing is the invoice. List price is a planning input.

Failure. Same class as row 1. A book can cross the $20 cap because the estimate is high or low, not because the invoice said so. 373 is already changing how that cap is applied.

Verdict. `MAKE DYNAMIC`. Triage. `defer` until 373 has landed, then read Modal usage for the unit. Do not change 0.001097 or 3.95 in this pass.

### 8. Fish and Paradee attempt budgets

Evidence. `FISH_ATTEMPT_CHARS_PER_SEC = 10` at `process-job.ts:389`. `PARADEE_ATTEMPT_CHARS_PER_SEC = 20` at `process-job.ts:415`. Both size a timeout (`chars / rate`, with a floor), not a price and not a pace.

Assumption. Fish produces about 10 characters of audio text per wall second, and Paradee about 20.

Holds. Unknown. The comments say "about". No measurement is attached in the file.

Failure. A rate that is too high aborts a live section. A rate that is too low holds the lease longer. No cited abort from these two numbers in this audit.

Verdict. `KEEP`. Triage. `defer`. They are ceilings. Changing them needs a timed section, not a rounder number.

### 9. Long-form target of 152 words per minute and the 0.85 clone start

Evidence. `TARGET_LONGFORM_WPM = 152` at `narration-pace.ts:17`. `INITIAL_SLOW_SPEED = 0.85` at `narration-pace.ts:39`. The comment says 0.85 is a first-section start for clones, from 152/190. `calibrateNarrationSpeed` walks Fish `prosody.speed` toward 152. Drew and Paradee return 1.0 from `initialNarrationSpeed` and skip calibration. The Drew container applies 0.88 once.

Assumption. 152 words per minute is the rate a listener should hear, including a clone of a specific person.

Holds. For stock Fish narration, it is a product target. For a clone, it fights the reference. OmniVoice and Modal skip the walk (row 2). Fish fallback and the preview do not.

Failure. A Fish-fallback clone drifts toward 152 regardless of the sample. The preview one-liner is spoken at 0.85. Changing the preview speed rebakes every stored clip, because the speed is in the cache key.

Verdict. `KEEP` for stock Fish. `SIMPLIFY` for Fish-fallback clones. Triage. `before launch` for the fallback, `defer` for the preview. This pass does not change either, because the fallback is a product choice (match the sample, or match the audiobook target) and the preview change invalidates paid clips.

### 10. Duplicate whole-sample column

Evidence. `persistRef` writes one `wpm` into `omnivoice_ref_wpm` and `omnivoice_sample_wpm` (`omnivoice-reference.ts:145`). Pace reads `omnivoice_sample_wpm`. The schema comment (`schema-migrate.ts:234`) says both columns are the whole-sample rate and that `omnivoice_sample_wpm` is what forces an older window-rate row to rebuild.

Assumption. Two columns record two measurements.

Holds. No. They are the same write.

Failure. None, while both stay in sync. A later writer that updates only one of them would desync the unused column.

Verdict. `SIMPLIFY`. Triage. `defer`. Stop writing `omnivoice_ref_wpm` only after confirming no external reader. Do not drop the column. Migrations are additive.

### 11. Snapshot prewarm that always returns false

Evidence. `prewarmModalCloneSnapshot` at `modal-clone-warm.ts:152` returns false and voids its arguments. Callers still reach it from the take-home tick and from `prewarmClonePoolForUser`, which first checks whether the account has a trained clone.

Assumption. The function starts a GPU snapshot.

Holds. No. `AGENTS.md` says extract, the voice list, and the tick do not start a GPU through this function. The code matches that sentence by doing nothing.

Failure. A database read on the voice-list path, then a false return. Deleting the route would change the worker API.

Verdict. `SIMPLIFY`. Triage. `defer`. Not a pure deletion. The function is called.

### 12. Dormant catalog gates that still resolve stored books

Evidence. `AGENTS.md` marks the MiniMax research preview and the premium HD gate as dormant. `isHdVoice` cannot be true for a listed voice. Drama 3 is still parsed and rewritten to `modal` or `fish`, and it is never synthesized. Paradee remains for stored `echomancer-andrew` rows. Randolph playback stays. `openrouter-clone.ts` is already gone. `openrouter-clone.test.ts` asserts it stays gone.

Assumption. Unused adapters can be deleted.

Holds. No. Stored rows still resolve. Deleting them would re-speak or 404 a book that already has audio.

Failure. Deleting them would be the failure.

Verdict. `KEEP`. Triage. `defer`.

### 13. Planner throughput that has not been remeasured

Evidence. `AGENTS.md` says `MODAL_CLONE_FULL_BATCH_CHARS_PER_SECOND` stays 528 until a GPU A/B. A v10 page is therefore over-estimated in wall time. The file header of `modal-clone-lanes.ts` still describes the 35–65× band as about 525 to 975 characters per second at 900 characters per audio minute. That sentence is prose. The export of 525 is row 3 and is unused.

Assumption. 528 characters per second is the current engine.

Holds. For the measured v9 smoke, yes. For unmeasured v10 work, the planner is slow on purpose.

Failure. Job `7e4a8b48` is what planning on an assumed speedup cost. The safe direction is an over-estimate.

Verdict. `KEEP`. Triage. `defer` until the staging A/B in `docs/s2-gpu-staging-runbook.md`.

### 14. Unit ceiling paired with the codec frame cap

Evidence. `UNIT_MAX_CHARS = 560` in `modal/s2_contract.py`, paired with `MAX_NEW_FRAMES` of 1,024. The codec emits about 21.5 frames per second, so a take past about 47.6 seconds is truncated. At 13 characters per second, 560 characters is about 43 seconds. A test reads `MAX_NEW_FRAMES` from source and fails if the ceiling no longer fits.

Assumption. 560 is a taste setting for pause length.

Holds. No. It is the frame cap, with a pessimistic rate so a unit finishes inside the cap.

Failure. Raising it without a GPU measurement truncates sections. The pause ladder was already cleared of that blame (job `1f0137a1` was splice count, not gap width).

Verdict. `KEEP`. Triage. `defer`.

### 15. Drew generation speed 0.88

Evidence. The container applies 0.88 once (`scripts/sowell/drew.py`, `DREW_NATIVE_KOKORO_SPEED`). The app sends 1.0. `DREW_APP_SPEED_MAX` stays 1.0 so the slowdown is not applied twice. On the ONNX graph, 0.88 is about 5 to 6 percent longer than 1.0 (123.1 seconds versus 116.4 seconds on a two-minute passage, per `AGENTS.md`).

Assumption. 0.88 is an invented slowdown.

Holds. No. It is a measured container multiplier, applied in one place.

Failure. Applying 0.88 again in TypeScript would double it. `drewKokoroSpeed` exists for tests and the response header check.

Verdict. `KEEP`. Triage. `defer`.

## What this pass does not change

The $20 and 6 hour caps, the $0.01 Kokoro token, and the H100 list price stay until pull request 373 lands. The 900 versus 15.85 split stays because moving the byte estimate can widen a page. Kokoro's 1,000 characters per minute stays because one paragraph is not a new rate. Preview speed 0.85 stays because it rebakes stored clips. Research preview, the HD gate, Drama 3 parsing, and Paradee stay because stored books still resolve.

No Modal app is deployed. No autoscaler changes. No new environment variable. `KOKORO_ISOLATE_IO` stays unset. `REMOTE_BOOK_BUDGET_USD` and `REMOTE_BOOK_BUDGET_MS` stay unset.
