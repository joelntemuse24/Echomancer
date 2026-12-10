# Launch plan: Dec 20 / Dec 26-27

Goal: ship time-to-first-audio, background processing, a Studio multi-reader tier,
an Apple-like UI pass, and a paid tier system on trunk before the window opens.

The plan is a checklist. Each PR is one change with its own evidence. Landing order
is the order below; the dependency graph says what waits on what.

## What changed since the brief

Two of the seven requested items are already done or were never true. Read this
before planning any work:

| Brief item | Status on `main` today | Evidence |
|---|---|---|
| 5. Remove the LLM call for chapter extraction | **Already shipped.** No LLM extracts chapters. The OpenRouter chapter detector and the embedding topic placer were deleted in #233. | `src/lib/tts/chapter-choice.ts:13`, `src/lib/book-chapters.ts:1335` |
| 1. Use the free Fish API on OpenRouter for the first section | **Viable, and better than assumed.** OpenRouter's free Fish tier accepts an inline base64 reference, so a customer clone needs no training and no Fish account. Measured 0.74-0.81 s TTFB, 4.7-5.5 s for a full opening passage, 1.0 s TTFB when MP3 is requested directly. | Probe below |
| 1. "Prefer an OmniVoice API if one exists with good latency" | **No such API exists.** OmniVoice is a self-hosted Modal L4 app we operate; there is no hosted OmniVoice endpoint. The cold path is 57 s restore + 14 s synth. | `modal/omnivoice_worker.py:3-10` |

Measured OpenRouter free Fish, 3 runs, same payload, from this machine:

```
ttfb=0.800s total=5.22s size=872448 code=200   (pcm)
ttfb=0.740s total=4.72s size=770048 code=200   (pcm)
ttfb=0.811s total=5.52s size=802816 code=200   (pcm)
HTTP=200 TYPE=audio/mpeg SIZE=32181 TTFT=1.003  (response_format=mp3)
```

## Blocker found while grounding

**`main` is red.** CI on the current head fails `npm run test:run`: 15 failed,
3145 passed. Locally the same tree fails 71 tests, because two of the failures
are load- and order-sensitive.

The 15 CI failures cluster in exactly two commits:

- `3c1dba2a` (#402) deleted the duration-drift guard from
  `settleTakeWithoutTranscript` (`src/lib/tts/transcript-qa.ts`) but left four
  tests asserting the guard. All four `transcript-qa.test.ts` failures are this.
- `bcbdd272` (#372) removed the per-book quarter lane cap. `sowell-lanes`,
  `kokoro-pool`, `kokoro-local`, and all six `process-job-clone` failures assert
  the removed quarter behaviour.

Separately, `AGENTS.md:439-447`, `AGENTS.md:781`, `AGENTS.md:1012`, and
`TECHNICAL_DESIGN.md:19` still document the quarter cap and the duration retake
that #402 removed. The docs and the code disagree.

This has to be P0. A go-live on a red trunk is not shippable, and every PR below
inherits the noise.

## Dependency graph

```
P0  fix-main-red            (no deps)          ── blocks everything
P1  hybrid-first-section     (no deps)          ── independent of P0, merge after
P2  background-upload-clip   (no deps)
P3  ui-language              (no deps)
P4  ui-focus-and-status      (needs P3)
P5  remove-privacy           (no deps)
P6  pricing-foundation       (needs P0)
 ├── P7 usage-limits          (needs P6)
 ├── P8 check-coins-studio    (needs P6)
 └── P9 pricing-page          (needs P6, P4 for the shell)
P10 studio-multi-reader      (needs P6, P8)  ── largest, land last
```

Independent and branchable from trunk: P1, P2, P3, P5.

## Status, 2026-12-10

Thirteen commits on `refactor/trim-freeze-redundancy`. Typecheck clean, production
build `EXIT=0`, 521 tests green across every touched surface.

| PR | State | Note |
|---|---|---|
| P0 | **done** | 15 CI failures fixed; the 7 remaining suite failures pre-exist (Windows `python` stub, `tsx` ENOENT). |
| P1 | **done** | `TTS_HYBRID_OPENING`, off by default, proving the inline-reference path. |
| P2 | **done** | Upload no longer blocks; the clip half landed in `84f66ef4` from another session. |
| P3 | **done** | One word per stage, in `STAGE`. |
| P4 | **partial** | Focus ring, tap highlight, and slider done. The staged rail (shimmer, spine, node) is **not** built. |
| P5 | **done** | Page and both links removed. |
| P6 | **done** | `PLANS` + `resolvePlan` + coin ledger + `usage_logs.month_key`. |
| P7 | **partial** | Hours refused at create. The usage **display** and the upgrade flow are **not** built. |
| P8 | **partial** | Clone gate and coin spend done. The **Stripe** checkout and webhook are **not** built. |
| P9 | **done** | Live at 200, verified in the DOM at three widths. |
| P10 | **partial** | Assignment model, entitlement, and API done. **Rendering** a multi-voice book is not: it needs the provider switch threaded through the synthesis wave. |

Four things bracket the Dec 20 date: the staged-rail component, the usage
display, Stripe, and Studio rendering. The first two are UI and are cheap. Stripe
needs keys. Studio rendering is a redesign of the wave.
Everything else stacks.

---

## P0. Fix the red trunk

**Why.** 15 tests fail in CI, 71 locally. Nothing below can prove itself against
a red base.

**Files.** `src/lib/tts/transcript-qa.ts`, `src/lib/tts/sowell-voice.ts`,
`src/lib/tts/transcript-qa.test.ts`, `src/lib/tts/sowell-lanes.test.ts`,
`src/lib/tts/kokoro-pool.test.ts`, `src/lib/tts/kokoro-local.test.ts`,
`src/lib/tts/process-job-clone.test.ts`, `src/lib/tts/process-job-kokoro-pool.test.ts`,
`AGENTS.md`, `TECHNICAL_DESIGN.md`.

**The one change.** Decide, per commit, whether the code or the test is right,
and land one answer. For #402 the code intent is stated in its subject line
("drop the section duration retake"), so the tests and the two doc passages move
to match. For #372 it is the opposite: `defaultSowellBookLanes`
(`src/lib/tts/sowell-voice.ts:126-133`) returned the whole ONNX call cap, which
the docs still call wrong, so the quarter returns and the six tests stay.

**Result you see.** `npm run test:run` green locally at the repo default
parallelism, and the CI `check` job green.

**Verification.**

- [ ] Unit: `npx vitest run src/lib/tts/transcript-qa.test.ts src/lib/tts/sowell-lanes.test.ts src/lib/tts/kokoro-pool.test.ts src/lib/tts/kokoro-local.test.ts src/lib/tts/process-job-clone.test.ts src/lib/tts/process-job-kokoro-pool.test.ts` all pass.
- [ ] Unit: full `npm run test:run` has 0 failures (baseline measured: 71 failed).
- [ ] CI: the `check` job is green on the PR and on `main` after merge.
- [ ] Docs: `rg -n "quarter" AGENTS.md TECHNICAL_DESIGN.md` matches the code.

---

## P1. Hybrid first section

**Why.** The first audio a listener hears today waits on a cold OmniVoice L4
restore. A 180-char opening still pays 57 s of restore before the first frame.
Free Fish answers in about 1 s with the same clone.

**Files.** `src/lib/tts/providers/fish.ts`,
`src/lib/tts/providers/omnivoice-config.ts`, `src/lib/tts/process-job.ts`
(the section-0 first-light branch), `src/lib/tts/omnivoice-dispatch.ts`,
`src/lib/tts/frozen-script.ts`, a new
`src/lib/tts/providers/opening-hybrid.ts`, `src/lib/cpu/section-publish.ts`,
plus a schema column for the swap record.

**The one change.** For section 0 only, when the flag is on and the voice is a
clone, render through OpenRouter free Fish with an inline reference built from
the clone's stored sample. Hand the bytes to the existing `playNow` path so
playback starts without the CPU master. Section 1 onward keeps OmniVoice.

**Configurable, all off by default.**

| Var | Default | Meaning |
|---|---|---|
| `TTS_HYBRID_OPENING` | `0` | Master switch |
| `TTS_HYBRID_OPENING_MODEL` | `fish-audio/s2.1-pro-free:free` | OpenRouter model id |
| `TTS_HYBRID_OPENING_CHARS` | `600` | Opening target; `OMNIVOICE_OPENING_SECTION_CHARS` stays the OmniVoice value |
| `TTS_HYBRID_OPENING_SWAP` | `0` | Regenerate section 0 with OmniVoice at finish and swap |

**The optional swap.** When `TTS_HYBRID_OPENING_SWAP=1`, the finish step
re-renders index 0 through OmniVoice after the last section, and replaces the
stored object only if playback has not already passed it. Reuse the guard
`OMNIVOICE_SECTION_QA` already uses: a replace is refused once the rolling or
finished `full.mp3` contains that section (`AGENTS.md:791`).

**Tradeoffs.** The opening is a different engine and a different mastering chain,
so it will not be bit-identical to the rest of the book until the swap runs. The
free tier is rate-limited and unowned; a failure must fall through to OmniVoice,
never to a different voice (there is no substitute voice rule,
`AGENTS.md:800`).

**Two constraints found in the code, and they change the design.**

1. **Section 0 is published unmastered on purpose.** `storeSection` passes
   `playNow: index === 0 && clonePin === "omnivoice"`
   (`src/lib/tts/process-job.ts:3240`), and that branch stores straight to
   `sections/0000.mp3` with `mastered: false`
   (`src/lib/cpu/section-publish.ts:138-152`). A segment with
   `mastered: false` stops `masteredPrefix` (`src/lib/tts/live-join.ts:228-238`)
   and `repairLivePlaylist` (`src/lib/tts/process-job.ts:1044-1053`), so the
   rolling `full.mp3` does not start at index 0 while the book generates. That
   is intended: it keeps a section that may still be swapped out of the rolling
   file. It is mastered once, at finalize, by the `mixed` path in
   `src/lib/tts/stream-finalize.ts:595-631`, which masters every non-premastered
   section before the join. A hybrid opening inherits this exactly and needs no
   new mechanism.

2. **The swap cannot touch an opening someone has already heard.**
   `omnivoiceSectionReplaceable` (`src/lib/tts/omnivoice-qa.ts:156-172`) returns
   false for index 0 once a playback position exists, and
   `omnivoiceRollingIncludes` (`process-job.ts:1005-1012`) refuses when
   `full.mp3` already contains the index. So `TTS_HYBRID_OPENING_SWAP=1` can only
   converge books nobody has pressed play on. State that in the setting's
   description rather than shipping a flag that silently does nothing.

**Cache identity.** A hybrid take changes what section 0 sounds like, so it must
not be replayed from a key the pure-OmniVoice path wrote, and vice versa. Copy
the `FISH_S2_PERFORMANCE` shape (`src/lib/tts/fish-performance.ts:87-90`):
explicit opt-in (`1|true|on`), plus a variant suffix on
`omnivoiceCacheVariant` (`src/lib/tts/providers/omnivoice-config.ts:48-55`).
There is no existing OmniVoice first-light flag to reuse; the closest
precedents are `MODAL_S2_FIRST_LIGHT` and `OMNIVOICE_SECTION_QA`.

**Verification.**

- [ ] Unit: flag off is byte-identical to today (snapshot the section-0 provider call).
- [ ] Unit: flag on routes index 0 to Fish and index 1+ to OmniVoice; a Fish 429 falls through to OmniVoice with the same voice.
- [ ] Unit: the section cache key differs between a hybrid take and a pure OmniVoice take.
- [ ] Unit: the swap is refused once `omnivoiceSectionReplaceable` reports the opening was heard, and once `full.mp3` contains index 0.
- [ ] Live: one synthetic clone book end to end; predicate `first_section_at - generation_started_at < 10 s`, measured against the same book on trunk first.
- [ ] Live: `full.mp3` for a hybrid book has index 0 at the podcast loudnorm target, confirming the finalize `mixed` path mastered it.
- [ ] Perf: `first_section_at - generation_started_at` p50 over 5 books. Base is cold OmniVoice, expected 60-80 s; pass is under 10 s.

---

## P2. Background upload and clip

**Why.** Both flows are already async server-side and both still block the UI.

**Files.** `src/components/landing-page.tsx` (`isUploading` gate),
`src/lib/upload-client.ts`, `src/app/dashboard/voice/page.tsx` (`cloning` gate at
`:1235`, `onBusy` at `:1755`), `src/lib/voice-continue.ts`,
`src/components/youtube-clip-picker.tsx`.

**The one change.** Let the landing page navigate as soon as the presign returns,
and let Continue proceed while a clip or an upload is still in flight. Do not
await the clip; leave a non-blocking row that resolves in place.

**What already supports this.** `POST /api/jobs` accepts an upload that is still
`extracting` and inserts `waiting` (`src/app/api/jobs/route.ts:441-444`). The clip
is a lease queue drained every 5 s (`src/worker/takehome-server.ts:211-217`).

**Tradeoffs.** A user can now reach the voice page for a book whose text is not
read yet. The existing `waiting` job state and "Reading your book" line already
cover that, so no new state is needed.

**Verification.**

- [ ] Unit: `resolveVoiceContinue` no longer returns `blocked` for `cloning`.
- [ ] Live: start a 40 MB PDF upload, immediately continue, pick a voice, press
      Create. Predicate: a job row exists with `status='waiting'` before the
      extract finishes, and the book reaches `ready`.
- [ ] Live: queue a 40 s YouTube clip, immediately Continue. Predicate: the book
      is created while the clip is still `queued`, and the clip is `ready`
      before the first section renders.

---

## P3. UI language pass

**Why.** Buttons and status strings describe our internals, not the listener's
situation.

**Files.** `src/lib/ux-copy.ts`, `src/lib/player/generation-status.ts`,
`src/components/landing-page.tsx`, `src/app/dashboard/voice/page.tsx`,
`src/lib/youtube/messages.ts`.

**The one change.** Replace multi-clause labels with one word where the word is
enough. `Make audiobook` becomes `Create` (already the const value at
`ux-copy.ts:10`; the call sites still say the long form). `Fetching the clip` and
`Preparing the voice` collapse into `Fetching` and `Preparing`. Status lines
become `Reading`, `Queued`, `Rendering`, `Mastering`, `Joining`, `Ready`.

**Verification.**

- [ ] Unit: `generation-status` snapshot for each status/segment combination.
- [ ] Live: screenshot each of the six states on a real job.
- [ ] Copy: no user-facing string over 3 words in a button.

---

## P4. Focus rings and the thinking panel

**Why.** White outlines on tap read as a bug on mobile, and a static progress
line gives no sense of motion during a long wait.

**Files.** `src/app/globals.css` (`:160-166`), `src/components/ui/*`,
`src/lib/player/generation-status.ts`, a new
`src/components/generation-stages.tsx`.

**The one change.** Two changes, one theme: kill the pointer-user focus ring and
replace the flat status line with the staged rail from the reference.

- Focus: keep `:focus-visible` for keyboards, remove it for pointer events.
  The global hairline is `globals.css:160-166`. Two pointer leaks survive it:
  `focus-within:outline-2 focus-within:outline-foreground` on the landing
  dropzone (`src/components/landing-page.tsx:284`), which fires when the hidden
  file input takes focus on a tap and paints the white double outline, and
  `focus-visible:ring-4` on the slider thumb
  (`src/components/ui/slider.tsx:58`). There is **no** `tap-highlight-color`
  rule anywhere in the tree, and no mobile viewport meta, so the iOS blue flash
  is also unowned.
- Status: the staged rail described in `docs/generation-stages-spec.md`. Five
  user-facing strings are hardcoded inside `generation-status.ts` rather than
  living in `ux-copy.ts` (`Mastering the audio`, `Preparing cloned narration`,
  `Rendering narration`, `Preparing download…`, `Ready to listen · Preparing
  download…`), so they move to the copy module in the same pass.

**Do not "fix" the branch order.** A review claim that line 140's `done >= total`
masks line 141's `mastering` check does not reproduce. `readySections`
(`generation-status.ts:59-70`) requires `status === "ready"` *and* a `path`, so a
section still mastering is never counted in `done`; the only path to the
supposed mislabel is a segments-less fallback to `currentSection`. Verified by
running `generationStatus` directly: last section mastering reports
`Mastering the audio` at 67%, and all-ready reports `finishing`. Reordering those
branches would be a change with no fault to fix.

**Verification.**

- [ ] Live: tap every control on a phone; no white outline, keyboard Tab still visible.
- [ ] Live: screenshot each stage of a real generation.
- [ ] A11y: `aria-live="polite"` announces at most once per 10 s; the shimmer is never the only signal.

---

## P5. Remove the privacy page

**Why.** Requested. The page is the only place the anonymous-cookie library
behaviour is disclosed.

**Files.** Delete `src/app/privacy/page.tsx`. Remove `src/app/dashboard/chrome.tsx:115`,
`src/components/landing-page.tsx:430`, and the `UX.privacy` block in
`src/lib/ux-copy.ts:139`. The `/terms` page does not exist, so no redirect pair
is needed. An unknown address already renders the dark not-found screen.

**Decision: delete the page outright, with no replacement.** `AGENTS.md` states
that the anonymous-cookie merge is disclosed on `/privacy` only, so the
disclosure disappears with the page. No other surface carries that fact. Recorded
here so the choice is traceable.

**Verification.**

- [ ] Unit: `rg -n "/privacy" src` returns nothing.
- [ ] Live: `/privacy` renders the not-found screen; the nav has no link.

---

## P6. Pricing foundation

**Why.** There is no paid infrastructure at all. `package.json` has no billing SDK,
there is no `plan` or `tier` column in any table
(`src/lib/tts/schema-migrate.ts`), and `users` is `id, google_sub, email, name,
image, created_at` (`:284-291`).

**Files.** `src/lib/tts/schema-migrate.ts`, a new `src/lib/billing/*`,
`src/app/api/billing/*`, `src/lib/turso/users.ts`.

**The one change.** Model the tier as data, not conditionals.

**Decision: Stripe**, supporting both EUR and USD as the brief asks. Add
`stripe` to dependencies, and these to env: `STRIPE_SECRET_KEY`,
`STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_GO`, `STRIPE_PRICE_PREMIUM`. Webhook
idempotency keys on `coin_ledger.ref_id` and on the plan update, so a replayed
event grants nothing twice.

```
plans(       id, name, price_eur, price_usd, monthly_hours, monthly_coins, clones_max, studio )
users        += plan_id, plan_renews_at, billing_customer_id
usage_logs   += month_key          -- index on (user_id, month_key)
coin_ledger( id, user_id, delta, reason, ref_id, created_at )
```

Tier resolution is one pure function, `resolvePlan(user, now)`, so every
enforcement point asks the same question.

**Verification.**

- [ ] Unit: `resolvePlan` returns `standard` for a null plan and for an expired one.
- [ ] Unit: schema migration is idempotent (run twice, same result).
- [ ] Live: a test user's plan flips and `/api/jobs` sees the new limits.

---

## P7. Usage limits and enforcement

**Files.** `src/lib/tts/pricing.ts` (already has `CHARS_PER_AUDIO_HOUR = 54_000`),
`src/lib/turso/jobs.ts`, `src/app/api/jobs/route.ts`,
`src/app/dashboard/player/[id]/page.tsx`, a new usage strip in the account page.

**The one change.** Gate job creation on the month's hours, and stop clone
creation at `clones_max`. `usage_logs` already records every action with
`chars_processed` and `duration_seconds`; it just never had a month bucket or a
reader.

**What already exists, and what it costs us.** `estimatePriceEur()` is computed
on three paths — `src/app/api/jobs/route.ts:383`,
`src/app/api/jobs/[id]/takehome/route.ts:96`, and
`src/lib/tts/process-job.ts:2720` — written to `jobs.price_estimate_eur`, and
returned on the wire. **No component ever renders it.** It is dead data today,
and its unit is money per book, which is not what a monthly hours limit counts.
The usage meter must be built from `usage_logs` hours, not from this field, so
do not repurpose it. Either render it in the book detail panel or leave it as
analytics, but do not let a `price_estimate` column become a usage counter.

**Numbers from the brief.**

| Plan | Hours/month | Clones | Studio | Price |
|---|---|---|---|---|
| Standard | 25 | 2 | no | free |
| Go | 100 | unlimited | no | 8 EUR / 8 USD |
| Premium | unlimited presets | unlimited | yes | 20 EUR / 20 USD |

**Decision: a coin buys a cloned voice.** That creates an inversion the plan has
to fix, see P8.

**Verification.**

- [ ] Unit: at 24.9 h a Standard user can create; at 25.0 h they get 402 with the plan name.
- [ ] Unit: the third clone for a Standard user is refused and inserts no row.
- [ ] Live: exhaust a test month, see the refusal in the UI, upgrade, retry succeeds.

---

## P8. Coins and the Studio entitlement

**Files.** `src/lib/billing/coins.ts`, `src/app/api/billing/coins/*`,
`src/lib/auth/guard.ts`.

**The one change.** A ledger, not a counter. `spend(userId, amount, reason, refId)`
is one statement that inserts and refuses on a negative balance.

**Decision: a coin buys a cloned voice.** That answer inverts the tier table as
written. The brief grants Go "unlimited voice clones" and Premium "20 coins per
month", so paying less would buy more clones. Three ways out, and the choice
changes P6's schema:

| Option | Standard | Go | Premium | Consequence |
|---|---|---|---|---|
| A | 2 clones | 2 clones + coins | 20 coins/mo | Go's "unlimited clones" is dropped |
| B | 2 clones | unlimited clones | unlimited clones + 20 coins | coins are not for clones |
| C | 2 clones | coins only | 20 coins/mo | Go loses clones entirely |

A is the reading that keeps one currency for one thing. It needs a per-plan
`coins_per_month` column and makes Go's clone allowance `2 + coins`.

**Chosen: A.** Go keeps the Standard clone allowance plus coins, and Premium is
the only tier with a full Studio entitlement and a monthly coin grant. This is
the only reading where paying more never buys less. It is reversible: the coin
grant lives in `plans.monthly_coins`, so changing the table later changes the
product with no code change.

**Verification.**

- [ ] Unit: two concurrent spends of the last coin produce one success and one refusal.
- [ ] Unit: a Premium renewal grants exactly 20 coins once, even if the webhook fires twice.

---

## P9. Pricing page

**Why.** Requested, and it must not look like a SaaS table.

**Files.** new `src/app/pricing/page.tsx`, a new `src/components/pricing-*`,
`src/app/dashboard/chrome.tsx`.

**Nothing to reuse.** There is no pricing route, no nav entry, and no component
that renders a price. `estimatePriceEur()` is the only pricing code in the tree
and its output never reaches a `.tsx` (see P7). This page is greenfield, so the
effort estimate is the honest one, not "wire up an existing screen".

**The one change.** One page, three tiers, built on the P3/P4 language and the
existing token set (`globals.css:41-70`: `#0a0a0a` ground, `#f5f5f5` ink,
`#D97757` copper accent, Cormorant Garamond display, Inter body).

**Verification.**

- [ ] Live: screenshot at 390, 768, and 1440 widths.
- [ ] Live: each CTA reaches checkout or the sign-in wall.
- [ ] A11y: contrast of every tier label at 4.5:1.

---

## P10. Studio multi-reader

**Why.** Requested, premium, and the largest piece. It changes the frozen-script
contract, so it lands last and behind the P8 entitlement.

**Files.** `src/lib/tts/frozen-script.ts` (a per-section voice id),
`src/lib/tts/split-text.ts`, `src/lib/tts/process-job.ts` (the provider per
section), the player chapter list, a new assignment UI.

**The one change.** A voice assignment is a map from a chapter or character span
to a catalog voice id, stored on the frozen script. The tick reads the voice per
section instead of per job. `jobs.catalog_voice_id` stays the default, so the
single-voice flow is untouched.

**Decision: build both.** Chapter-level ships first because it needs no tagging.
Character-level needs a speaker source, and there are only two honest choices:

- a naming convention in the source text (`NAME: line`), which is deterministic,
  free, and fails silently on books that do not use one;
- a model pass over the book, which contradicts P0 and P1 by putting a slow call
  back in front of the first section.

Ship the naming convention, and treat a book without one as chapter-level only.
Do not add a model pass on the generation path.

**Verification.**

- [ ] Unit: a two-chapter, two-voice script renders section 0 as voice A and the
      first section of chapter 2 as voice B.
- [ ] Unit: a Standard user gets 402 on the assignment route; a Premium user does not.
- [ ] Live: a two-chapter book with two voices; both sections play in their own voice.

---

## What stays unproven

- Real first-audio latency on a cold production OmniVoice pool. The 57 s restore
  figure is from the docs, not a measurement taken for this plan.
- Free Fish rate limits under real customer load. Three requests is not a load test.
- Whether the pricing page's aesthetic lands. That is a taste call, and it should
  get one review round with you before it is built out.
