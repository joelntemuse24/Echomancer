# Book2Speech vs Echomancer — why it feels faster and looks better

Measured 2026-10-21 (curl). Their pages saved in `.oc-scratch/b2s/`; ours in `.oc-scratch/echo-*.html`.

**What they are:** Book2Speech is an Expo/React-Native-web **static export** on Vercel. Every public page is a prebuilt HTML file served from the CDN (`x-vercel-cache: HIT`, `age` up to 5 days). Our app is Next.js App Router with dynamic SSR and client-side data fetching.

## 1. Why it feels faster / smoother

**Caching & rendering (biggest factor).** Their `/library`, `/create`, `/voices` are static files: tiny TTFB, no server work, ever. Our `/` returns `private, no-cache, no-store` + `x-vercel-cache: MISS` — full SSR on every request. Our `/dashboard/*` HTML is session-bound so it can't be cached, and each page is a `"use client"` component that then waits on `GET /api/jobs` before rendering anything. Their `/library` is *also* auth-gated, but the **shell is cached** — the warm-gray canvas paints instantly from CDN and only the JSON fetch waits. Same constraint, opposite outcome.

**Loading states.** Their library shell prerenders as an empty canvas — no spinner, no flash. Our queue page shows a centered `Loader2` spinner for the whole first paint (queue/page.tsx:318), then cards pop in. A spinner reads as "slow" even when data lands in 300 ms. Their player pages (`/listen/*`) are **fully prerendered**: headline, narrator card, progress bar, sample quote and narrator chips are all in the HTML before JS loads.

**Navigation.** One deferred 3.6 MB entry bundle (1.0 MB brotli) is the entire site — after first load, every route change is instant, zero network. Ours is lighter per load (207 KB transfer for landing chunks) but pays a server round-trip + hydration per navigation, plus client redirects (`/dashboard` silently `router.replace`s to `/dashboard/voice`, dashboard/page.tsx:8).

**Images.** Almost none — one mascot og-image, tiny icons. Their "visual richness" is CSS, not bytes. Ours has zero imagery, so we gain nothing from that.

**Audio.** Their public player is prerendered chrome around a simple sample; navigations never unmount audio (SPA). Ours streams via `/api/jobs/[id]/stream` and `<audio preload="auto">` (player/[id]/page.tsx:971) — fine, but the player page itself shows `WaitMark` cycling phrases while it polls, and section preloading is per-segment. The *perceived* gap is not the audio pipeline; it's everything around it.

**Optimistic UI.** Their flow is local-first: create → optimistic library entry → audio starts streaming. Ours inserts the job, then polls. Renames (EditableBookTitle) are the only optimistic piece.

## 2. Visual design — what exactly looks better

- **Light, warm canvas.** `#F2F2F2` background, deep green brand `#2F6255` (`theme-color`), content reads like paper. Ours is near-black `#0a0a0a` by default (globals.css:56, dark forced in layout.tsx:32) with hairline `rgba(255,255,255,.1)` borders — everything is the same gray, so hierarchy is weak and it feels austere/unfinished.
- **Typography pairing with contrast.** Spectral (serif, display) + Hanken Grotesk (UI) + Spline Sans Mono, preconnected, `display=swap`. Ours uses Cormorant Garamond *as the body font* (globals.css:171) — a delicate 16th-century face at small sizes gets spindly — and Inter for chrome. One strong pairing, applied with discipline, beats two faces fighting.
- **Color as meaning.** Their states are chips/pills: tag lines ("Sample · Fantasy…"), narrator persona cards ("Refined, composed British female voice…"), green primary buttons. Ours is monochrome text-on-dark with tiny uppercase-less gray badges (queue/page.tsx:394).
- **Imagery & brand.** A fox mascot in headphones/scarf carries the brand across og cards, icons, manifest. We have a wordmark only. No cover art anywhere in our library — rows of text.
- **Motion.** Subtle: staggered card fade-ins, button press states. Ours has `motion.div` stagger (queue/page.tsx:354) — comparable — but everything else snaps.

## 3. UX flow

**Theirs:** Hero → `/create` (drop a DRM-free EPUB/PDF) → starts listening in seconds; default narrator chosen for you, switchable via chips while playing; `/listen/<slug>` public samples with narrator A/B; library persists across devices. **≈2 steps to audio, one obvious default.** Marketing pages (`/convert/*`, `/guides`, `/how-to`, `/compare`) feed discovery but are out of the critical path.

**Ours:** Landing upload/paste → `/dashboard/voice?uploadId` (voice picker + AI narrator suggestion that may wait seconds) → create job → auto-open player showing "Reading your book" while extract + first section complete. **≈4 steps, and the voice gate sits between upload and audio.** Defaults exist (Andrew for most genres) but aren't applied without a click. Public sample playback (a voice preview page) is close to `/listen/*` but isn't wired to a book.

## 4. Top 10 gaps for Echomancer (impact / effort)

1. **Cache the public shell; stop dynamic SSR of the landing.** Make `/` static/ISR (`export const dynamic = 'force-static'` or `revalidate = 300`), move the session-dependent "Sign in" chip to a client component. Files: `src/app/page.tsx`, `src/app/layout.tsx`. *High / Low — quick win.*
2. **No-spinner library: cached shell + skeleton rows + stale-while-revalidate.** Render skeleton cards immediately, keep last `jobs` in `localStorage`/`sessionStorage` and paint instantly, refresh in background. Files: `src/app/dashboard/queue/page.tsx`. *High / Low — quick win.*
3. **Default-light, warm palette + one brand color.** Flip default theme, rework `:root` tokens (paper bg, green or copper as primary), tint statuses. Files: `src/app/globals.css`, `src/app/layout.tsx`, `src/components/theme-provider.tsx`. *High / Medium.*
4. **Typography: serif for display only.** Keep Cormorant for 3xl+ headings; set body/UI to a grotesk (Hanken Grotesk via `next/font`). Files: `src/app/layout.tsx`, `globals.css`, `dashboard/chrome.tsx`, `queue/page.tsx`. *High / Low — quick win.*
5. **Cover art without images:** deterministic gradient + initials tile per book in library cards and player header; mascot illustration for landing/og. Files: `queue/page.tsx`, `landing-page.tsx`, `src/app/opengraph-image.tsx` (new). *Medium / Low-Medium.*
6. **Player: instant chrome.** Prerendered-feel skeleton for transport/chapters on load; keep last position + chapter list in storage; prefetch/preload the next section's audio. Files: `src/app/dashboard/player/[id]/page.tsx`, `src/lib/player/*`. *High / Medium.*
7. **Kill the `/dashboard` redirect hop; deep-link "create" straight to voice step with file pre-selected from the landing drop.** Files: `src/app/dashboard/page.tsx`, `src/components/landing-page.tsx`, `src/app/dashboard/voice/page.tsx`. *Medium / Low — quick win.*
8. **Prefetch warm routes:** `<Link prefetch>` from landing nav to `/dashboard/voice` / `/dashboard/queue`, and queue → player; route-level `loading.tsx` skeletons instead of spinners. Files: `chrome.tsx`, `landing-page.tsx`, new `loading.tsx` files. *Medium / Low — quick win.*
9. **Color-coded status chips + consistent 150–200 ms transitions** across cards, buttons, tabs (pills for Ready/Generating/Failed). Files: `queue/page.tsx`, `globals.css`. *Medium / Low — quick win.*
10. **Public "listen" sample page pattern:** make voice previews behave like `/listen/<slug>` — prerendered, shareable, one tap to hear a narrator inside a book context. Files: `src/app/voice-preview` or preview components in `src/app/dashboard/voice/page.tsx`. *Medium / Medium.*

Quick wins first: 1, 2, 4, 7, 8, 9 — those alone change perceived speed more than anything else.

---
*Artifacts saved under `.oc-scratch/` (b2s pages: home/library/listen/create/voices.html, sitemap, bundle.css; our live HTML: echo-home.html, echo-library.html).*
