"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import { GenerationSubtitle } from "@/components/generation-subtitle";
import { PlayerSeekGroup } from "@/components/player-seek-group";
import { PlayerSpeedControl } from "@/components/player-speed-control";
import { usePreciseSeek } from "@/hooks/use-precise-seek";
import { ReadAlongTranscript } from "@/components/read-along-transcript";
import { BOOKMARK_LIST_DISMISS_EVENT, bookmarkEscapeTarget, bookmarkListKeyAction } from "@/lib/player/bookmarks";
import { FOCUS_SKIP_SECONDS, skipAriaLabel } from "@/lib/player/seek";
import type { ReadAlongDocument, ReadAlongPosition } from "@/lib/player/read-along";
import { cn } from "@/lib/utils";

function ThinPause({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden="true">
      <rect x="7" y="4" width="3" height="16" rx="0.75" />
      <rect x="14" y="4" width="3" height="16" rx="0.75" />
    </svg>
  );
}

function PlayGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden="true">
      <path d="M8 5.5v13l11-6.5z" />
    </svg>
  );
}

/** The transport's skip arc with its own number in the middle. */
function SkipGlyph({ seconds, direction }: { seconds: number; direction: "back" | "forward" }) {
  return (
    <span className="relative inline-flex h-8 w-8 items-center justify-center">
      <svg
        viewBox="0 0 24 24"
        className={direction === "forward" ? "h-7 w-7 -scale-x-100" : "h-7 w-7"}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.35}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M6.8 7.1a8 8 0 1 1-2.5 5.4" />
        <path d="M6.8 3.6v4h-4" />
      </svg>
      <span className="pointer-events-none absolute inset-0 flex items-center justify-center pt-0.5 text-[9px] font-medium leading-none">
        {seconds}
      </span>
    </span>
  );
}

const controlButton =
  "inline-flex items-center justify-center rounded-md text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground disabled:cursor-not-allowed disabled:opacity-50";

/**
 * Focus (full-screen) read-along: the transcript fills the viewport with a
 * slim player bar pinned to the bottom. Uses the Fullscreen API where the
 * browser has it; iOS Safari has no element fullscreen, and some browsers
 * reject a request without a gesture, so the overlay always covers the
 * viewport with CSS too. Esc, the close control, and leaving browser
 * fullscreen all exit.
 */
export function ReadAlongFocus({
  document,
  position,
  onSeek,
  bookTitle,
  statusLine,
  generationActivity = null,
  chapterTitle,
  playing,
  speed,
  currentTime,
  duration,
  streamMode,
  onToggle,
  onClose,
  onSkip,
  onScrub,
  onScrubCommit,
  onScrubActiveChange,
  onSpeedChange,
  bookmarkControl,
  playback = true,
}: {
  document: ReadAlongDocument;
  position: ReadAlongPosition;
  onSeek?: (charIndex: number) => void;
  bookTitle: string;
  statusLine?: string | null;
  generationActivity?: string | null;
  chapterTitle: string | null;
  playing: boolean;
  speed: number;
  currentTime: number;
  duration: number;
  streamMode: boolean;
  onToggle: () => void;
  onClose: () => void;
  onSkip: (delta: number) => void;
  onScrub: (seconds: number) => void;
  onScrubCommit: (seconds: number) => void;
  onScrubActiveChange: (dragging: boolean) => void;
  onSpeedChange: (next: number) => void;
  bookmarkControl?: ReactNode;
  /** Failed books keep the transcript and hide play, skip, and the seek bar. */
  playback?: boolean;
}) {
  const shellRef = useRef<HTMLDivElement>(null);
  /** The same remembered preference the inline player bar uses. */
  const { preciseSeek, setPreciseSeek } = usePreciseSeek();
  const closeRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  // The page behind stays put while the overlay is up.
  useEffect(() => {
    const previous = window.document.body.style.overflow;
    window.document.body.style.overflow = "hidden";
    return () => {
      window.document.body.style.overflow = previous;
    };
  }, []);

  // Ask for real fullscreen, but never depend on it.
  useEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;
    shell.requestFullscreen?.({ navigationUI: "hide" })?.catch(() => {
      // Refused (iOS, no gesture, embedded frame): the CSS overlay covers it.
    });
    return () => {
      if (window.document.fullscreenElement === shell) {
        window.document.exitFullscreen?.().catch(() => {});
      }
    };
  }, []);

  // Leaving browser fullscreen is the exit, unless a bookmark list is open.
  // The browser consumes Esc to leave fullscreen and may not deliver the key,
  // so that path closes the list and stays in the overlay.
  useEffect(() => {
    const onChange = () => {
      if (window.document.fullscreenElement != null) return;
      const shell = shellRef.current;
      if (shell?.querySelector("[data-bookmark-list]")) {
        shell.dispatchEvent(new Event(BOOKMARK_LIST_DISMISS_EVENT, { bubbles: true }));
        return;
      }
      onCloseRef.current();
    };
    window.document.addEventListener("fullscreenchange", onChange);
    return () => window.document.removeEventListener("fullscreenchange", onChange);
  }, []);

  // Esc leaves focus mode. An open speed list is dismissed by its own listener.
  // An open bookmark list takes the key: the list closes and focus stays.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (bookmarkListKeyAction(event.key) !== "close") return;
      const shell = shellRef.current;
      const listOpen = Boolean(shell?.querySelector("[data-bookmark-list]"));
      if (bookmarkEscapeTarget(listOpen) === "list") {
        event.preventDefault();
        event.stopPropagation();
        shell?.dispatchEvent(new Event(BOOKMARK_LIST_DISMISS_EVENT, { bubbles: true }));
        return;
      }
      if (shell?.querySelector('[role="listbox"]')) return;
      onCloseRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    closeRef.current?.focus({ preventScroll: true });
  }, []);

  return (
    <div
      ref={shellRef}
      role="dialog"
      aria-modal="true"
      aria-label="Read along, focus mode"
      data-focus-read-along=""
      className="fixed inset-0 z-[60] flex h-[100dvh] flex-col bg-background text-foreground"
    >
      <div className="mx-auto flex w-full max-w-[calc(65ch+2rem)] shrink-0 items-start justify-between gap-4 px-4 pb-2 pt-[max(0.75rem,env(safe-area-inset-top))]">
        <div className="min-w-0 py-1">
          <p className={cn("truncate font-serif", chapterTitle ? "text-sm text-muted-foreground" : "text-base")}>
            {bookTitle}
          </p>
          {chapterTitle ? (
            <p className="truncate font-serif text-base">{chapterTitle}</p>
          ) : null}
          <GenerationSubtitle activity={generationActivity} line={statusLine} />
        </div>
        <div className="flex shrink-0 items-center">
          <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            aria-label="Close focus mode"
            className={cn(controlButton, "min-h-11 min-w-11 gap-1.5 px-2")}
          >
            <X aria-hidden="true" className="h-4 w-4" strokeWidth={1.5} />
            <span className="text-xs font-medium">Exit</span>
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 px-4">
        {/* No focus toggle inside the overlay: the header's Exit closes it. */}
        <ReadAlongTranscript
          document={document}
          position={position}
          onSeek={playback ? onSeek : undefined}
          fullscreen
        />
      </div>

      {playback ? (
        <div className="shrink-0 bg-background px-4 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
          <div className="mx-auto w-full max-w-[65ch] border-t border-foreground/10 pt-2">
            <PlayerSeekGroup
              currentTime={currentTime}
              duration={duration}
              disabled={streamMode}
              fineVisible={preciseSeek}
              onFineVisibleChange={setPreciseSeek}
              onScrub={onScrub}
              onScrubCommit={onScrubCommit}
              onScrubActiveChange={onScrubActiveChange}
            />
            {bookmarkControl ? (
              <div className="flex items-center justify-center">{bookmarkControl}</div>
            ) : null}
            <div className="mt-1 flex items-center justify-between gap-2">
              <div className="flex items-center">
                <button
                  type="button"
                  onClick={() => onSkip(-FOCUS_SKIP_SECONDS)}
                  disabled={streamMode}
                  aria-label={skipAriaLabel("back", FOCUS_SKIP_SECONDS)}
                  className={cn(controlButton, "min-h-12 min-w-12")}
                >
                  <SkipGlyph seconds={FOCUS_SKIP_SECONDS} direction="back" />
                </button>
                <button
                  type="button"
                  onClick={onToggle}
                  aria-label={playing ? "Pause" : "Play"}
                  className={cn(controlButton, "min-h-12 min-w-12 text-foreground")}
                >
                  {playing ? <ThinPause className="h-7 w-7" /> : <PlayGlyph className="h-7 w-7" />}
                </button>
                <button
                  type="button"
                  onClick={() => onSkip(FOCUS_SKIP_SECONDS)}
                  disabled={streamMode}
                  aria-label={skipAriaLabel("forward", FOCUS_SKIP_SECONDS)}
                  className={cn(controlButton, "min-h-12 min-w-12")}
                >
                  <SkipGlyph seconds={FOCUS_SKIP_SECONDS} direction="forward" />
                </button>
              </div>
              <PlayerSpeedControl speed={speed} onSpeedChange={onSpeedChange} />
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
