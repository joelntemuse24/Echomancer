"use client";

import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent,
  type RefObject,
} from "react";
import { Maximize2, Minimize2 } from "lucide-react";
import {
  activeBlockIndex,
  charIndexForPlayback,
  sentenceSpans,
  type ReadAlongDocument,
  type ReadAlongPosition,
  type TranscriptBlock,
} from "@/lib/player/read-along";
import {
  FOLLOW_IDLE_RESUME_MS,
  WINDOW_EDGE_PX,
  extendWindow,
  followScrollDelta,
  initialWindow,
  tapCharIndex,
  windowCovering,
  type BlockWindow,
  type VerticalBox,
} from "@/lib/player/read-along-follow";
import {
  FOLLOW_PREF_KEY,
  boolPrefServerSnapshot,
  boolPrefSnapshot,
  setBoolPref,
  subscribePrefs,
} from "@/lib/player/player-prefs";
import { samePlaybackSource } from "@/lib/player/element-playback";
import { liveSessionAttached } from "@/lib/player/live-session";
import { cn } from "@/lib/utils";
import { StudioSectionActions } from "@/components/studio-section-actions";
import { isStudioEnabled } from "@/lib/features/studio";
import styles from "./read-along-transcript.module.css";

/** Caret offset into an element's text, or null when the browser has no hit test. */
function offsetInElement(el: HTMLElement, x: number, y: number): number | null {
  const doc = el.ownerDocument;
  const fromRange = doc.caretRangeFromPoint?.(x, y);
  if (fromRange && el.contains(fromRange.startContainer)) {
    const range = doc.createRange();
    range.selectNodeContents(el);
    range.setEnd(fromRange.startContainer, fromRange.startOffset);
    return range.toString().length;
  }
  const pos = doc.caretPositionFromPoint?.(x, y);
  if (pos && el.contains(pos.offsetNode)) {
    const range = doc.createRange();
    range.selectNodeContents(el);
    range.setEnd(pos.offsetNode, pos.offset);
    return range.toString().length;
  }
  return null;
}

function box(rect: { top: number; height: number }): VerticalBox {
  return { top: rect.top, height: rect.height };
}

function scrollRootBy(root: HTMLElement, delta: number, smooth: boolean) {
  const max = Math.max(0, root.scrollHeight - root.clientHeight);
  const top = Math.min(max, Math.max(0, root.scrollTop + delta));
  if (Math.abs(top - root.scrollTop) < 1) return false;
  if (typeof root.scrollTo === "function") {
    root.scrollTo({ top, behavior: smooth ? "smooth" : "auto" });
  } else {
    root.scrollTop = top;
  }
  return true;
}

/** Whether the reader asked the system for less movement. */
function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return reduced;
}

type BlockState = "past" | "current" | "upcoming";

type SentenceSpan = ReturnType<typeof sentenceSpans>[number];

const NO_SPANS: SentenceSpan[] = [];

/** Sentence spans per block object, computed once and reused by render and the frame loop. */
const blockSpansCache = new WeakMap<TranscriptBlock, SentenceSpan[]>();
function spansForBlock(block: TranscriptBlock): SentenceSpan[] {
  let spans = blockSpansCache.get(block);
  if (!spans) {
    spans = sentenceSpans(block.text);
    blockSpansCache.set(block, spans);
  }
  return spans;
}

function elementSourceOf(el: HTMLAudioElement): string {
  return el.currentSrc || el.src || el.getAttribute?.("src") || "";
}

/**
 * Whether `el`'s clock may be mapped onto the committed position. Normally
 * the element must be playing the source the page position describes
 * (`liveSource`, the page's current `audioUrl`, compared with the shared
 * `samePlaybackSource` rule). Until the page commits a new source — a
 * handoff, a live attach — the element still holds the old file and the
 * clocks must not be mixed; the loop re-checks every frame, so tracking
 * resumes on its own as soon as they agree again.
 *
 * One exception (#559): the element can already be attached to a live
 * session while page state still names the previous section file, and the
 * page then derives the live (`full`) timeline from the element itself.
 * The committed position is that live timeline, so the live element's
 * clock is trusted even though its `blob:` source differs from `audioUrl`.
 */
function elementClockTrusted(
  el: HTMLAudioElement,
  expected: string | null | undefined,
  mode: ReadAlongPosition["mode"]
): boolean {
  if (samePlaybackSource(elementSourceOf(el), expected)) return true;
  return mode === "full" && liveSessionAttached(el);
}

/** Block containing a readable-text offset (same walk as `activeBlockIndex`). */
function blockIndexForChar(doc: ReadAlongDocument, char: number): number {
  let low = 0;
  let high = doc.blocks.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (doc.blocks[mid]!.charStart <= char) low = mid + 1;
    else high = mid;
  }
  return Math.max(0, low - 1);
}

const toolbarButton = cn(styles.control,
  "inline-flex min-h-9 min-w-9 items-center justify-center gap-2 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground active:bg-foreground/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground");

/** Inactive rows keep stable props as the playback clock advances. */
const BlockRow = memo(function BlockRow({
  block,
  index,
  state,
  sentence,
  seekable,
  onSeekBlock,
}: {
  block: TranscriptBlock;
  index: number;
  state: BlockState;
  sentence: SentenceSpan | null;
  seekable: boolean;
  onSeekBlock: (block: TranscriptBlock, localOffset: number | null) => void;
}) {
  const seekHere = useCallback(
    (event: MouseEvent<HTMLElement>) => {
      if (!seekable) return;
      // Selecting text is not a seek. The click that ends a drag-selection
      // still carries the selection, so it is skipped too.
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed && selection.toString().trim()) return;
      const local = offsetInElement(event.currentTarget, event.clientX, event.clientY);
      onSeekBlock(block, local);
    },
    [block, onSeekBlock, seekable]
  );

  const isChapter = block.kind === "chapter";
  const Tag = isChapter ? "h2" : "p";
  return (
    <Tag
      data-block={index}
      data-state={state}
      onClick={seekable ? seekHere : undefined}
      className={cn(
        "font-serif",
        isChapter
          ? cn("font-normal tracking-tight", block.level === 1 ? "pt-8 text-[1.75rem]" : "pt-5 text-[1.3rem]", index === 0 && "pt-0")
          : "text-[1.0625rem] leading-[1.85]",
        seekable && "cursor-pointer",
        state === "past" ? "text-muted-foreground" : "text-foreground/85"
      )}
    >
      {sentence ? (
        <>
          {block.text.slice(0, sentence.start)}
          <mark
            data-active-sentence=""
            className="rounded-[3px] bg-foreground/[0.14] text-foreground [box-decoration-break:clone]"
          >
            {block.text.slice(sentence.start, sentence.end)}
          </mark>
          {block.text.slice(sentence.end)}
        </>
      ) : block.text}
    </Tag>
  );
});

export function ReadAlongTranscript({
  document,
  position,
  onSeek,
  fullscreen = false,
  onToggleFullscreen,
  studioJobId,
  audioRef,
  liveHold,
  liveSource,
}: {
  document: ReadAlongDocument;
  position: ReadAlongPosition;
  /** Passage seeking; stream text has no synchronized clock of its own. */
  onSeek?: (charIndex: number) => void;
  /** Rendered inside the focus overlay: fills its host instead of a panel. */
  fullscreen?: boolean;
  /** Provided when the reader can open or leave the focus overlay. */
  onToggleFullscreen?: () => void;
  /** Take-home books can regenerate a section from the transcript. */
  studioJobId?: string;
  /**
   * The shared player element. While it plays, the highlight is derived from
   * its actual `currentTime` (never a wall-clock extrapolation) so it tracks
   * the audio between `timeupdate` events at every playback rate.
   */
  audioRef?: RefObject<HTMLAudioElement | null>;
  /**
   * True while the player page holds the position on purpose (a live seek in
   * flight, a seek that must persist on landing, a scrub drag, a seek file
   * still loading). The page position is then authoritative.
   */
  liveHold?: () => boolean;
  /**
   * The source the page position describes (its current `audioUrl`). The
   * element clock is only trusted while the element is playing that source,
   * or while a live session is attached on the live timeline; see
   * `elementClockTrusted`.
   */
  liveSource?: string | null;
}) {
  /**
   * Bump-only tick: the frame loop below calls this when the sentence under
   * the element changes, and the render it causes re-reads the element.
   * There is deliberately no stored override time — while playing and not
   * held, every render (a `timeupdate`, a document/timing refresh) derives
   * the highlight straight from the element, and while paused or held every
   * render takes the page position, so a backward seek can never be painted
   * over by a stale frame sample.
   */
  const [, setFrameTick] = useState(0);
  /** Latest committed props for the frame loop, refreshed after each commit. */
  const committedRef = useRef({ document, position, liveSource, liveHold, audioRef });
  /** Block|sentence-start currently on screen; the loop compares against it. */
  const displayedKeyRef = useRef<string | null>(null);

  const element = audioRef?.current ?? null;
  const liveTimeNow =
    element &&
    !element.paused &&
    !element.ended &&
    element.readyState >= 1 &&
    Number.isFinite(element.currentTime) &&
    elementClockTrusted(element, liveSource, position.mode) &&
    liveHold?.() !== true
      ? element.currentTime
      : null;
  const effectivePosition: ReadAlongPosition =
    liveTimeNow != null ? { ...position, currentTime: liveTimeNow } : position;

  const active = useMemo(
    () => activeBlockIndex(document, effectivePosition),
    // Position is rebuilt every tick; depend on its fields, not identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      document,
      effectivePosition.mode,
      effectivePosition.currentTime,
      effectivePosition.duration,
      effectivePosition.sectionIndex,
      effectivePosition.streamCursor,
      effectivePosition.timingQuality,
    ]
  );
  const activeChar = useMemo(
    () => (active >= 0 ? charIndexForPlayback(document, effectivePosition) : 0),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      active,
      document,
      effectivePosition.mode,
      effectivePosition.currentTime,
      effectivePosition.duration,
      effectivePosition.sectionIndex,
      effectivePosition.streamCursor,
      effectivePosition.timingQuality,
    ]
  );

  const activeBlock = document.blocks[active];
  const activeSpans = activeBlock ? spansForBlock(activeBlock) : NO_SPANS;
  let activeSentence: SentenceSpan | null = null;
  if (activeBlock && activeSpans.length > 0) {
    const offset = activeChar - activeBlock.charStart;
    activeSentence = activeSpans[0]!;
    for (const span of activeSpans) {
      if (offset < span.start) break;
      activeSentence = span;
    }
  }
  const displayedKey = active < 0 ? "-1" : `${active}|${activeSentence?.start ?? -1}`;

  const total = document.blocks.length;
  const reducedMotion = usePrefersReducedMotion();
  const scrollerRef = useRef<HTMLDivElement>(null);
  // Read through an external store so the server render ("following") never
  // disagrees with storage. A stored pause from the removed header toggle
  // still keeps the reader in place until Back to now resumes following.
  const followPref = useSyncExternalStore(
    subscribePrefs,
    () => boolPrefSnapshot(FOLLOW_PREF_KEY, true),
    () => boolPrefServerSnapshot(true)
  );
  /** This visit paused following after a manual scroll. */
  const [paused, setPaused] = useState(false);
  const showFollow = active >= 0;
  const following = showFollow && followPref && !paused;
  const [win, setWin] = useState<BlockWindow>(() => initialWindow(active, total));

  const activeRef = useRef(active);
  activeRef.current = active;
  const followingRef = useRef(following);
  followingRef.current = following;
  const totalRef = useRef(total);
  totalRef.current = total;
  const winRef = useRef(win);
  winRef.current = win;
  /** An idle pause (the reader scrolled) whose timer is running. */
  const idlePauseRef = useRef(false);
  const resumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prependFixRef = useRef<number | null>(null);
  const seekRef = useRef(onSeek);
  seekRef.current = onSeek;

  const clearResumeTimer = useCallback(() => {
    if (resumeTimerRef.current) clearTimeout(resumeTimerRef.current);
    resumeTimerRef.current = null;
  }, []);

  // seek is rebuilt every player render; the ref keeps row props stable so
  // memoized rows skip the 4 Hz timeupdate renders.
  const onSeekBlock = useCallback(
    (block: TranscriptBlock, local: number | null) => {
      const seek = seekRef.current;
      if (!seek) return;
      seek(tapCharIndex(block, local));
      // The audio now plays from the tapped words, so the view follows the
      // playhead again.
      clearResumeTimer();
      idlePauseRef.current = false;
      setPaused(false);
      setBoolPref(FOLLOW_PREF_KEY, true);
    },
    [clearResumeTimer]
  );

  const resume = useCallback(() => {
    clearResumeTimer();
    idlePauseRef.current = false;
    setPaused(false);
    setBoolPref(FOLLOW_PREF_KEY, true);
  }, [clearResumeTimer]);

  /** Wheel, touch drag, or keyboard scrolling: pause, and resume after 8 s of quiet. */
  const onManualScroll = useCallback(() => {
    if (followingRef.current) {
      idlePauseRef.current = true;
      setPaused(true);
    } else if (!idlePauseRef.current) {
      // Following was switched off on purpose; scrolling must not switch it on.
      return;
    }
    clearResumeTimer();
    resumeTimerRef.current = setTimeout(() => {
      resumeTimerRef.current = null;
      idlePauseRef.current = false;
      setPaused(false);
    }, FOLLOW_IDLE_RESUME_MS);
  }, [clearResumeTimer]);

  useEffect(() => () => clearResumeTimer(), [clearResumeTimer]);

  // The loop reads committed props, never render-phase snapshots: refresh
  // them (and the on-screen sentence key) after every commit, before the
  // passive loop effect below runs.
  useLayoutEffect(() => {
    committedRef.current = { document, position, liveSource, liveHold, audioRef };
  });
  useLayoutEffect(() => {
    displayedKeyRef.current = displayedKey;
  }, [displayedKey]);

  /**
   * While the shared element plays, compare the sentence under its actual
   * `currentTime` with the one on screen once per frame and bump a re-render
   * when it changes; the render then re-reads the element (see above).
   * `timeupdate` is ~4 Hz, so at 2x–3x the page position can be most of a
   * second of media behind the audio; the element clock is not. The loop
   * keeps checking while held or while the element source does not yet
   * match the committed timeline — it just does not bump — so tracking
   * resumes by itself. It stops scheduling on pause/end/hidden and resyncs
   * on play, playing, ratechange, seeked, and becoming visible again.
   */
  useEffect(() => {
    const audio = audioRef?.current;
    if (!audio || typeof requestAnimationFrame !== "function") return;
    let rafId: number | null = null;
    let cancelled = false;

    const check = () => {
      if (cancelled) return;
      const committed = committedRef.current;
      const el = committed.audioRef?.current ?? audio;
      if (!el || el.paused || el.ended || el.readyState < 1) return;
      if (committed.liveHold?.()) return;
      if (!elementClockTrusted(el, committed.liveSource, committed.position.mode)) return;
      const at = el.currentTime;
      if (!Number.isFinite(at)) return;
      const candidate: ReadAlongPosition = { ...committed.position, currentTime: at };
      if (candidate.timingQuality === "unavailable") return;
      if (candidate.mode === "stream" && candidate.streamCursor == null) return;
      const doc = committed.document;
      const char = charIndexForPlayback(doc, candidate);
      const blockIndex = blockIndexForChar(doc, char);
      const block = doc.blocks[blockIndex];
      if (!block) return;
      const spans = spansForBlock(block);
      let start = spans[0]?.start ?? -1;
      if (spans.length > 0) {
        const offset = char - block.charStart;
        for (const span of spans) {
          if (offset < span.start) break;
          start = span.start;
        }
      }
      if (`${blockIndex}|${start}` !== displayedKeyRef.current) {
        setFrameTick((tick) => tick + 1);
      }
    };
    const schedule = () => {
      if (cancelled || rafId != null) return;
      const el = committedRef.current.audioRef?.current ?? audio;
      if (!el || el.paused || el.ended) return;
      if (globalThis.document.visibilityState === "hidden") return;
      rafId = requestAnimationFrame(frame);
    };
    const frame = () => {
      rafId = null;
      if (cancelled) return;
      check();
      schedule();
    };
    const stop = () => {
      if (rafId != null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      rafId = null;
    };
    const resync = () => {
      check();
      schedule();
    };
    const onVisibility = () => {
      // `document` is this component's transcript prop; the page one is global.
      if (globalThis.document.visibilityState === "hidden") stop();
      else resync();
    };

    audio.addEventListener("play", resync);
    audio.addEventListener("playing", resync);
    audio.addEventListener("ratechange", resync);
    audio.addEventListener("seeked", resync);
    audio.addEventListener("pause", stop);
    audio.addEventListener("ended", stop);
    globalThis.document.addEventListener("visibilitychange", onVisibility);
    resync();

    return () => {
      cancelled = true;
      stop();
      audio.removeEventListener("play", resync);
      audio.removeEventListener("playing", resync);
      audio.removeEventListener("ratechange", resync);
      audio.removeEventListener("seeked", resync);
      audio.removeEventListener("pause", stop);
      audio.removeEventListener("ended", stop);
      globalThis.document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [audioRef]);

  // A new document (a stream plan, a finished book) starts from the playhead.
  useEffect(() => {
    setWin(initialWindow(activeRef.current, totalRef.current));
  }, [document.blocks]);

  // Recentre the mounted slice around the playhead while following.
  useLayoutEffect(() => {
    if (!following || active < 0) return;
    setWin((prev) => windowCovering(prev, active, total));
  }, [active, following, total]);

  // Measure the highlighted sentence, not the surrounding paragraph.
  useLayoutEffect(() => {
    if (!following || active < 0) return;
    const root = scrollerRef.current;
    if (!root) return;
    let cancelled = false;
    let frames = 0;
    /**
     * Centre the active passage. Normal following drifts a passage at a time,
     * so it animates. A jump (chapter seek, resume, the focus overlay
     * opening) can be screens away, and animating that would crawl — it is
     * placed directly. A scroller that has just been inserted also reports no
     * height yet, so a pass that cannot measure retries on the next frame.
     */
    const place = (): "done" | "retry" => {
      const node = root.querySelector<HTMLElement>(`[data-block="${active}"]`);
      if (!node) return "retry";
      const view = box(root.getBoundingClientRect());
      if (!(view.height > 0)) return "retry";
      const target = node.querySelector<HTMLElement>("[data-active-sentence]") ?? node;
      const delta = followScrollDelta(view, box(target.getBoundingClientRect()));
      if (delta == null) return "done";
      // Above 1x a new sentence can arrive while a smooth scroll is still
      // running; restarting the animation for each one chases the playhead
      // and falls behind. Place it directly instead. At 1x the smooth drift
      // is kept.
      const rate = committedRef.current.audioRef?.current?.playbackRate ?? 1;
      const smooth = !reducedMotion && rate <= 1 && Math.abs(delta) < view.height * 2;
      const moved = scrollRootBy(root, delta, smooth);
      return smooth || !moved ? "done" : "retry";
    };
    const settle = () => {
      if (cancelled) return;
      if (place() === "retry" && ++frames <= 6) requestAnimationFrame(settle);
    };
    settle();
    return () => {
      cancelled = true;
    };
  }, [active, activeSentence, following, total, win.start, win.end, reducedMotion]);

  // Prepending rows moves the text down; keep what the reader is reading still.
  useLayoutEffect(() => {
    const root = scrollerRef.current;
    const before = prependFixRef.current;
    if (!root || before == null) return;
    prependFixRef.current = null;
    root.scrollTop += root.scrollHeight - before;
  }, [win.start, win.end]);

  /** Grow the slice as a paused reader reaches an edge of the mounted text. */
  const onScroll = useCallback(() => {
    const root = scrollerRef.current;
    if (!root || followingRef.current) return;
    const atTop = root.scrollTop <= WINDOW_EDGE_PX;
    const atBottom = root.scrollTop + root.clientHeight >= root.scrollHeight - WINDOW_EDGE_PX;
    if (!atTop && !atBottom) return;
    const current = winRef.current;
    const next = extendWindow(current, totalRef.current, atTop, atBottom);
    if (next === current) return;
    if (next.start < current.start) prependFixRef.current = root.scrollHeight;
    setWin(next);
  }, []);

  const onKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.defaultPrevented || (event.key === " " && event.target !== event.currentTarget)) return;
      if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) {
        onManualScroll();
      }
    },
    [onManualScroll]
  );

  if (total === 0) {
    return (
      <p className="text-center text-sm text-muted-foreground">Transcript isn’t ready.</p>
    );
  }

  const rows = document.blocks.slice(win.start, win.end);
  const showToolbar = (showFollow && !following) || Boolean(onToggleFullscreen);

  return (
    <div className={cn("flex min-h-0 flex-col", fullscreen && "h-full")}>
      {showToolbar ? (
        <div className="mx-auto flex w-full max-w-[65ch] shrink-0 items-center justify-between gap-2 border-b border-foreground/10">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2">
            {showFollow && !following ? (
              <button
                type="button"
                onClick={resume}
                className={cn(toolbarButton, "text-foreground underline decoration-foreground/30 underline-offset-4")}
              >
                Back to now
              </button>
            ) : null}
          </div>
          {onToggleFullscreen ? (
            <button
              type="button"
              onClick={onToggleFullscreen}
              aria-label={fullscreen ? "Exit focus mode" : "Focus mode"}
              className={cn(toolbarButton, "shrink-0")}
            >
              {fullscreen ? (
                <Minimize2 aria-hidden="true" className="size-3.5" strokeWidth={1.5} />
              ) : (
                <Maximize2 aria-hidden="true" className="size-3.5" strokeWidth={1.5} />
              )}
              {fullscreen ? "Exit" : "Focus"}
            </button>
          ) : null}
        </div>
      ) : null}

      {/* The scroller needs a bounded box or it grows with the text and
          `overflow-y: auto` never engages. Focus mode bounds it with the
          overlay's flex column; inline the max-height does that job. */}
      <div className={fullscreen ? "flex min-h-0 flex-1 flex-col" : "shrink-0"}>
        <div
          ref={scrollerRef}
          role="region"
          aria-label="Read along transcript"
          tabIndex={0}
          onScroll={onScroll}
          onWheel={onManualScroll}
          onTouchMove={onManualScroll}
          onKeyDown={onKeyDown}
          className={cn(
            "touch-pan-y overflow-y-auto overscroll-contain px-3 py-3 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-foreground md:px-4 md:py-4",
            fullscreen ? "min-h-0 flex-1" : "max-h-[min(88vh,60rem)]"
          )}
        >
          <div className="mx-auto max-w-[65ch] space-y-6">
            {rows.map((block, offset) => {
              const index = win.start + offset;
              const state: BlockState =
                active < 0 || index > active ? "upcoming" : index === active ? "current" : "past";
              const previous = offset > 0 ? rows[offset - 1] : document.blocks[index - 1];
              const showStudio =
                isStudioEnabled() &&
                Boolean(studioJobId) &&
                block.sectionIndex != null &&
                previous?.sectionIndex !== block.sectionIndex;
              return (
                <div key={block.id} className="group">
                  <BlockRow
                    block={block}
                    index={index}
                    state={state}
                    sentence={index === active ? activeSentence : null}
                    seekable={Boolean(onSeek)}
                    onSeekBlock={onSeekBlock}
                  />
                  {showStudio && studioJobId && block.sectionIndex != null ? (
                    <StudioSectionActions
                      jobId={studioJobId}
                      index={block.sectionIndex}
                      quiet
                      active={state === "current"}
                    />
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {position.mode === "stream" && position.streamCursor == null ? (
        <p role="note" className="mt-2 shrink-0 text-center text-xs text-muted-foreground">
          Stream transcript is not synchronized with audio.
        </p>
      ) : null}
    </div>
  );
}
