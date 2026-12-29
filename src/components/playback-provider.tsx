"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Pause, Play, X } from "lucide-react";
import { SkipTenIcon } from "@/components/player-transport";
import { playerIdFromPathname } from "@/lib/nav/player-path";
import { clampSeekSeconds, formatPlayClock, SKIP_SECONDS, skipAriaLabel } from "@/lib/player/seek";
import { assignPlaybackRate } from "@/lib/player/playback-speed";
import { browserPrefStore } from "@/lib/player/player-prefs";
import { saveShellResume } from "@/lib/player/shell-resume";
import {
  availableBookSeconds,
  placeOnTimeline,
  readStoredResume,
  type SectionSpan,
} from "@/lib/player/playback-position";
import { resumeAudioGraphs } from "@/lib/player/audio-graph";
import { elementIsPlaying } from "@/lib/player/element-playback";
import {
  extendLivePlayback,
  liveBufferedSeconds,
  livePublishedSeconds,
  liveSessionAttached,
  pendingLiveSeek,
  playbackMediaSeconds,
  releaseLiveSession,
  seekAttachedLivePart,
  setLivePlayIntent,
  shellMediaClock,
} from "@/lib/player/live-session";
import { playbackSourceKey } from "@/lib/player/playback-url";
import {
  installMediaSessionActions,
  mediaSessionMetadata,
  mediaSessionPositionState,
  shouldReacquireSource,
  type MediaSessionActionName,
  type MediaSessionLike,
} from "@/lib/player/media-session";
import {
  clearNativeMediaSession,
  installNativeMediaActions,
  publishNativeMediaMetadata,
  publishNativeMediaPlaybackState,
  publishNativeMediaPositionState,
} from "@/lib/player/native-media-session";
import { usePlaybackSpeed } from "@/hooks/use-playback-speed";

/** The card art the platform notification shows. */
export const PLAYBACK_ARTWORK = "/icon-512.png";

/** Same level the audio helper applies; kept here for the one element. */
const ELEMENT_VOLUME = 0.75;

/**
 * How often the shell stores the playhead while the player page is unmounted.
 * The page's own clock is 5s (`RESUME_SAVE_INTERVAL_MS`); this matches it so a
 * tab closed from the mini player loses no more than a page close would.
 */
const SHELL_RESUME_INTERVAL_MS = 5000;

/**
 * What the player page reports each render.
 *
 * `position` and `duration` are on the book clock (sections add up), which is
 * what the platform's scrubber shows. `play`/`pause`/`seek`/`skip`/`chapter`
 * are the page's own implementations, so recovery, the resume position, a
 * chapter skip inside a book made of parts, and the ETA all behave exactly as
 * the on-screen transport does while the page is mounted.
 */
export type PlaybackReport = {
  /** False for a failed or cancelled book: no session, no mini player. */
  active: boolean;
  jobId: string | null;
  title: string;
  artist?: string | null;
  album?: string | null;
  duration: number;
  position: number;
  /**
   * Where this element's clock 0 sits on the book clock. A part file starts
   * at its part's offset; a finished book is 0. The page computes it from
   * the part spans, so a drag on the scrubber cannot move it.
   */
  elementOffset: number;
  /**
   * Every part of this book, on the book clock. A book made of parts has one
   * source per part, so the shell needs the spans to move between them once
   * the player page is gone — otherwise the mini player's scrubber can only
   * land inside the part the element happens to hold.
   */
  parts: readonly SectionSpan[];
  seekable: boolean;
  play: (() => void) | null;
  pause: (() => void) | null;
  seek: ((bookSeconds: number) => void) | null;
  skip: ((deltaSeconds: number) => void) | null;
  chapter: ((direction: "previous" | "next") => void) | null;
  /** The book's assembled file, when it has one, for a part-boundary handoff. */
  fullUrl?: string | null;
};

type PlaybackShell = {
  /** The one element. Never recreated, never unmounted, never cleared on pause. */
  audioRef: RefObject<HTMLAudioElement | null>;
  /**
   * Whether that element is playing right now, from its own events.
   *
   * This is the page's only source for the transport icon. A page that kept
   * its own copy started from "paused" on every mount, and a book that never
   * stopped fires no `play` event — so re-entering the player showed Play over
   * playing audio and the tap was a no-op.
   */
  playing: boolean;
  /** Point the element at a source for this book. Same URL is a no-op. */
  setSource: (src: string, jobId: string) => void;
  /** Release the source, but only when it belongs to `jobId`. */
  releaseForJob: (jobId: string) => void;
  /** Release whatever is loaded (the mini player's close button). */
  release: () => void;
  /** Report the current book for the media session and the mini player. */
  reportSession: (report: PlaybackReport) => void;
  /** The page is going away; the element and the session stay. */
  detachSession: () => void;
};

const PlaybackContext = createContext<PlaybackShell | null>(null);

/**
 * The few fields the mini strip renders that change rarely. The playhead is
 * deliberately not here: it changes at 4 Hz and would re-render every page
 * inside the provider. {@link MiniPlayer} reads the element itself instead.
 */
type NowPlaying = {
  jobId: string | null;
  title: string;
  voice: string | null;
  playing: boolean;
  canSeek: boolean;
  /** The listener has actually heard this book; the strip waits for that. */
  started: boolean;
};

const EMPTY_NOW_PLAYING: NowPlaying = {
  jobId: null,
  title: "",
  voice: null,
  playing: false,
  canSeek: false,
  started: false,
};

/**
 * The site-wide audio shell.
 *
 * One `<audio>` element lives here, in the root layout, so a route change
 * cannot unmount it. The player page points it at a source and reports what
 * is playing; the shell keeps the Media Session (metadata, transport, and
 * position state) installed and renders the mini player once the page is
 * gone.
 *
 * Deliberate rules, because Android Chrome ends the media notification when
 * any of them is broken:
 *
 *  - `src` is never cleared on pause, `visibilitychange`, or `pagehide`.
 *    Only an explicit close, a different book, or a book that may not play
 *    clears it.
 *  - The element is never recreated and its listeners are attached once.
 *  - Metadata and action handlers are not removed when the page unmounts.
 *  - The element is not routed through Web Audio, so a suspended graph cannot
 *    mute it; any graph the app does open is resumed on demand.
 *
 * Book clock after the page is gone: the report carries
 * `position - element.currentTime` as an offset, so the notification's
 * scrubber still lands on the right minute of a book made of parts. Walking
 * to the next part needs the page's own handler, so a part book stops at the
 * end of the part it is on once the page has gone.
 */
export function PlaybackProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const { speed } = usePlaybackSpeed();

  const srcRef = useRef<string | null>(null);
  const jobIdRef = useRef<string | null>(null);
  const reportRef = useRef<PlaybackReport | null>(null);
  /** book clock minus element clock, so a part book still seeks correctly. */
  const bookOffsetRef = useRef(0);
  const lastPositionRef = useRef(0);
  const metadataKeyRef = useRef("");
  const stateKeyRef = useRef("");
  const positionKeyRef = useRef("");
  /** The book's part list as the page last reported it. Empty for a single file. */
  const partsRef = useRef<readonly SectionSpan[]>([]);
  /** Last reported book length, so a skip after the page unmounts still clamps. */
  const durationRef = useRef(0);
  const fullUrlRef = useRef<string | null>(null);
  const shellSeekRef = useRef<{ at: number; play: boolean; cleanup?: () => void } | null>(null);
  const [seekNotice, setSeekNotice] = useState<string | null>(null);
  /** Guards the one part hop a shell makes when a part ends. */
  const handingOffRef = useRef(false);
  /** The rate the platform should report. Kept in a ref for the once-only listeners. */
  const speedRef = useRef(speed);
  speedRef.current = speed;

  const [identity, setIdentity] = useState<NowPlaying>(EMPTY_NOW_PLAYING);
  const [dismissed, setDismissed] = useState(false);

  const mediaSession = useCallback((): MediaSessionLike | null => {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return null;
    return navigator.mediaSession as unknown as MediaSessionLike;
  }, []);

  /** Book-clock position for the platform UI and the mini strip. */
  const bookClockNow = useCallback(() => {
    const audio = audioRef.current;
    if (shellSeekRef.current) return shellSeekRef.current.at;
    if (audio && liveSessionAttached(audio)) {
      return pendingLiveSeek(audio)?.at ?? Math.max(0, Number.isFinite(audio.currentTime) ? audio.currentTime : 0);
    }
    const element = audio && Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    return Math.max(0, element + bookOffsetRef.current);
  }, []);

  /**
   * A source the platform may have dropped while paused. Chrome frees the
   * buffer of a background tab, so the element can report NO_SOURCE with an
   * empty `currentSrc`; `play()` alone can never recover that. The source is
   * re-assigned (the same element, so the session survives) and the saved
   * position is restored before playing.
   */
  const reacquire = useCallback(async () => {
    const audio = audioRef.current;
    // Whatever the element was last pointed at is the URL that worked; a
    // cache-busting `?r=n` added after a media error is part of that.
    const src = audio?.getAttribute("src") || srcRef.current;
    if (!audio || !src) return;
    const element = audio;
    const needs = shouldReacquireSource({
      hasSource: true,
      srcAttribute: audio.getAttribute("src") ?? "",
      currentSrc: audio.currentSrc || audio.src || "",
      networkState: audio.networkState,
      errorCode: audio.error?.code ?? null,
    });
    if (!needs) return;
    // The live playhead is the truth if this element still holds one; the
    // stored copy is only the fallback for an element that was actually
    // cleared (which is exactly the case `shouldReacquireSource` matched).
    // Both sides are on the book clock; the offset is applied once, below.
    const stored = jobIdRef.current
      ? readStoredResume(browserPrefStore(), jobIdRef.current)
      : null;
    const at = Math.max(
      lastPositionRef.current,
      stored?.positionSeconds ?? 0
    );
    const offset = bookOffsetRef.current;

    const waitFor = (event: "loadedmetadata" | "seeked", timeoutMs: number) =>
      new Promise<void>((resolve) => {
        let settled = false;
        const timer = window.setTimeout(done, timeoutMs);
        function done() {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          element.removeEventListener(event, done);
          element.removeEventListener("error", done);
          resolve();
        }
        element.addEventListener(event, done);
        element.addEventListener("error", done);
      });

    const loaded = waitFor("loadedmetadata", 10_000);
    // Re-assigning `src` on this element keeps the platform session; a new
    // element would end it.
    audio.src = src;
    audio.load();
    await loaded;

    // The stored value is a book clock; the element wants its own clock.
    const elementTarget = at - offset;
    if (elementTarget > 0.5) {
      const seekable = Number.isFinite(audio.duration) ? audio.duration : 0;
      const target = Math.max(0, Math.min(elementTarget, Math.max(0, seekable - 0.05)));
      if (target > 0.05) {
        const sought = waitFor("seeked", 5_000);
        try {
          audio.currentTime = target;
        } catch {
          // Not seekable yet; the element starts where it was told to.
        }
        // Play only once the seek has landed, or the first second of the
        // book plays before the restore takes effect.
        await sought;
      }
    }
  }, []);

  /** Play from the shell. Uses the page's own start path while it is mounted. */
  const playFromShell = useCallback(() => {
    void resumeAudioGraphs();
    const report = reportRef.current;
    if (report?.active && report.play) {
      // The page's transport owns recovery, the resume position, and the ETA.
      report.play();
      return;
    }
    const audio = audioRef.current;
    if (!audio) return;
    if (pendingLiveSeek(audio) || shellSeekRef.current) {
      if (shellSeekRef.current) shellSeekRef.current.play = true;
      setLivePlayIntent(audio, true);
      audio.dispatchEvent(new Event("seeked"));
      return;
    }
    if (!audio.paused) return;
    setLivePlayIntent(audio, true);
    void reacquire()
      .then(() => audio.play())
      .catch(() => {
        // A lock-screen tap is a user gesture; a refusal here is final.
      });
  }, [reacquire]);

  const pauseFromShell = useCallback(() => {
    // The page's pause path also records the position and stops its watchdog.
    const report = reportRef.current;
    if (report?.active && report.pause) {
      report.pause();
      return;
    }
    const audio = audioRef.current;
    if (shellSeekRef.current) shellSeekRef.current.play = false;
    setLivePlayIntent(audio, false);
    audio?.pause();
    audio?.dispatchEvent(new Event("seeked"));
  }, []);

  /**
   * Move the element to a book-clock target with no page mounted.
   *
   * A book made of parts is one source per part, so a target outside the
   * element's own part needs a new `src`. The part list the page last
   * reported is what makes that possible; without it the old code clamped the
   * target into the current part, and dragging the mini player's scrubber
   * backwards silently jumped to 0:00 of the part that happened to be loaded
   * instead of the earlier one.
   *
   * Only the source changes; the element, the session, and the metadata stay,
   * so the platform notification survives the part change exactly as it
   * survives a pause.
   */
  const moveElementToBookSeconds = useCallback((seconds: number, autoplay: boolean) => {
    const audio = audioRef.current;
    if (!audio) return;
    const target = Math.max(0, seconds);
    const live = liveSessionAttached(audio);
    const previous = shellSeekRef.current;
    if (live || previous) {
      const jobId = jobIdRef.current;
      if (!jobId) return;
      const request = { at: target, play: previous?.play ?? pendingLiveSeek(audio)?.play ?? autoplay, cleanup: undefined as (() => void) | undefined };
      previous?.cleanup?.();
      shellSeekRef.current = request;
      setSeekNotice(null);
      const current = () => shellSeekRef.current === request && jobIdRef.current === jobId;
      const landed = () => {
        shellSeekRef.current = null;
        lastPositionRef.current = audio.currentTime + (liveSessionAttached(audio) ? 0 : bookOffsetRef.current);
        saveShellResume(browserPrefStore(), {
          jobId,
          elementSeconds: audio.currentTime,
          elementOffset: liveSessionAttached(audio) ? 0 : bookOffsetRef.current,
          readyState: audio.readyState,
          nowSeconds: Date.now() / 1000,
        });
        audio.dispatchEvent(new Event("seeked"));
        if (request.play && audio.paused) void audio.play().catch(() => setSeekNotice("Couldn't start playback. Try again."));
      };
      const fallback = (unpublished: boolean) => {
        if (!current()) return;
        const full = fullUrlRef.current;
        const part = partsRef.current.find((span) => target >= span.startSeconds && target < span.startSeconds + span.durationSeconds);
        const url = full || part?.url;
        if (!url) {
          shellSeekRef.current = null;
          if (audio.paused) setLivePlayIntent(audio, false);
          setSeekNotice(unpublished ? "That audio isn't ready yet." : "Couldn't seek to that position. Try again.");
          audio.dispatchEvent(new Event("seeked"));
          return;
        }
        if (live) releaseLiveSession(audio, target);
        bookOffsetRef.current = full ? 0 : part!.startSeconds;
        srcRef.current = url;
        const cleanup = () => {
          audio.removeEventListener("loadedmetadata", apply);
          audio.removeEventListener("error", failed);
        };
        const failed = () => {
          cleanup();
          if (!current()) return;
          shellSeekRef.current = null;
          setSeekNotice("Couldn't seek to that position. Try again.");
          audio.dispatchEvent(new Event("seeked"));
        };
        const apply = () => {
          cleanup();
          if (!current()) return;
          try {
            const local = target - bookOffsetRef.current;
            audio.currentTime = Number.isFinite(audio.duration) ? Math.min(local, Math.max(0, audio.duration - 0.05)) : local;
            landed();
          } catch {
            failed();
          }
        };
        request.cleanup = cleanup;
        audio.addEventListener("loadedmetadata", apply);
        audio.addEventListener("error", failed);
        if ((audio.getAttribute("src") || audio.src) !== url) audio.src = url;
        if (audio.readyState >= 1) apply();
      };
      if (live) {
        const seek = seekAttachedLivePart({ audio, at: target, play: request.play });
        void seek.then((result) => {
          if (!current()) return;
          if (result.action === "seek") landed();
          else if (result.action === "fallback") fallback(result.unpublished);
          else {
            shellSeekRef.current = null;
            audio.dispatchEvent(new Event("seeked"));
          }
        });
      } else {
        fallback(false);
      }
      audio.dispatchEvent(new Event("seeked"));
      return;
    }
    shellSeekRef.current = null;
    setSeekNotice(null);
    const parts = partsRef.current;
    const placed = parts.length > 0 ? placeOnTimeline({ bookSeconds: target, spans: parts }) : null;

    // Same part, or a book with no part list: the element can seek itself.
    const currentPart = parts.find(
      (span) => Math.abs(span.startSeconds - bookOffsetRef.current) < 0.25
    )?.index;
    if (!placed || placed.sectionIndex === currentPart) {
      const element = Math.max(0, target - bookOffsetRef.current);
      const max =
        Number.isFinite(audio.duration) && audio.duration > 0
          ? Math.max(0, audio.duration - 0.05)
          : element;
      if (element > max + 0.25) return;
      audio.currentTime = Math.min(element, max);
      audio.dispatchEvent(new Event("seeked"));
      return;
    }

    const part = parts.find((span) => span.index === placed.sectionIndex);
    if (!part?.url) return;
    // The element's clock restarts with the new file; the book offset moves
    // with the part it now holds.
    bookOffsetRef.current = part.startSeconds;
    lastPositionRef.current = target;
    audio.src = part.url;
    audio.load();
    const applySeek = () => {
      try {
        audio.currentTime = placed.localSeconds;
      } catch {
        // Not seekable yet; the element starts where it was told.
      }
      audio.dispatchEvent(new Event("seeked"));
    };
    // Metadata may already be known (a cached object, or an element that
    // never left HAVE_METADATA), in which case this event never fires.
    if (audio.readyState >= 1) applySeek();
    else audio.addEventListener("loadedmetadata", applySeek, { once: true });
    if (autoplay) {
      void audio.play().catch(() => {
        // A lock-screen tap is a user gesture; a refusal here is final.
      });
    }
  }, []);

  const seekBookSeconds = useCallback(
    (seconds: number) => {
      if (!Number.isFinite(seconds)) return;
      const report = reportRef.current;
      if (report?.active && report.seek) {
        report.seek(seconds);
        return;
      }
      // A scrub or a lock-screen seek is a move inside a book that was
      // playing; changing parts must not quietly stop it.
      const playing = Boolean(audioRef.current && !audioRef.current.paused);
      moveElementToBookSeconds(seconds, playing);
    },
    [moveElementToBookSeconds]
  );

  const skipBy = useCallback(
    (delta: number) => {
      const report = reportRef.current;
      if (report?.active && report.skip) {
        report.skip(delta);
        return;
      }
      const audio = audioRef.current;
      // A live playlist keeps growing after the page unmounts. The length
      // reported at unmount is stale; the published/buffered clock is not.
      if (audio && liveSessionAttached(audio)) {
        seekBookSeconds(clampSeekSeconds(bookClockNow(), delta, playbackMediaSeconds(audio)));
        return;
      }
      const fromParts = availableBookSeconds(partsRef.current, durationRef.current, false);
      const fromElement =
        audio && Number.isFinite(audio.duration) && audio.duration > 0
          ? bookOffsetRef.current + audio.duration
          : 0;
      const duration = Math.max(durationRef.current, fromParts, fromElement);
      seekBookSeconds(clampSeekSeconds(bookClockNow(), delta, duration));
    },
    [bookClockNow, seekBookSeconds]
  );

  const chapter = useCallback((direction: "previous" | "next") => {
    const report = reportRef.current;
    if (!report?.active || !report.chapter) return;
    report.chapter(direction);
  }, []);

  const dispatch = useCallback(
    (action: MediaSessionActionName, details: { seekOffset?: number; seekTime?: number }) => {
      switch (action) {
        case "play":
          playFromShell();
          return;
        case "pause":
          pauseFromShell();
          return;
        case "seekbackward":
          skipBy(-Math.abs(details.seekOffset || SKIP_SECONDS));
          return;
        case "seekforward":
          skipBy(Math.abs(details.seekOffset || SKIP_SECONDS));
          return;
        case "seekto":
          if (typeof details.seekTime === "number") seekBookSeconds(details.seekTime);
          return;
        case "previoustrack":
          chapter("previous");
          return;
        case "nexttrack":
          chapter("next");
          return;
        default:
          return;
      }
    },
    [chapter, pauseFromShell, playFromShell, seekBookSeconds, skipBy]
  );

  /**
   * Publish playbackState and the scrubber position. No React state.
   *
   * The rate comes from a ref, not the closure: the element listeners are
   * attached once (a re-attach drops a `timeupdate`), so a captured `speed`
   * would pin the platform's scrubber to the rate the page first rendered
   * with — the notification then reported 1× while the book played at 1.45×.
   */
  const publishSession = useCallback(
    (position: number, duration: number, playing: boolean) => {
      const playbackState = playing ? "playing" : "paused";
      publishNativeMediaPlaybackState(playbackState);
      publishNativeMediaPositionState({
        duration,
        position,
        playbackRate: speedRef.current,
      });
      const media = mediaSession();
      if (!media) return;
      if (playbackState !== stateKeyRef.current) {
        stateKeyRef.current = playbackState;
        media.playbackState = playbackState;
      }
      const state = mediaSessionPositionState({
        duration,
        position,
        playbackRate: speedRef.current,
      });
      if (!state) return;
      const key = `${state.duration}|${state.position}|${state.playbackRate}`;
      if (key === positionKeyRef.current) return;
      positionKeyRef.current = key;
      try {
        media.setPositionState?.(state);
      } catch {
        // A browser that rejects this state can take the next one.
      }
    },
    [mediaSession]
  );

  /**
   * Install the platform handlers once. They read the live report, so they
   * keep working across books and after the player page unmounts. Nothing is
   * unset until this provider itself goes away.
   */
  useEffect(() => {
    const uninstallNative = installNativeMediaActions((action, details) =>
      dispatch(action, details)
    );
    const media = mediaSession();
    if (media) {
      installMediaSessionActions(
        media,
        {
          play: () => dispatch("play", {}),
          pause: () => dispatch("pause", {}),
          seekBy: (delta) =>
            dispatch(delta < 0 ? "seekbackward" : "seekforward", { seekOffset: Math.abs(delta) }),
          seekTo: (seconds) => dispatch("seekto", { seekTime: seconds }),
          previous: () => dispatch("previoustrack", {}),
          next: () => dispatch("nexttrack", {}),
        },
        { chapterSkip: true, skipSeconds: SKIP_SECONDS }
      );
    }
    return () => {
      uninstallNative();
      clearNativeMediaSession();
      if (!media) return;
      installMediaSessionActions(
        media,
        {
          play: () => dispatch("play", {}),
          pause: () => dispatch("pause", {}),
          seekBy: () => {},
          seekTo: () => {},
        },
        { chapterSkip: false, skipSeconds: SKIP_SECONDS }
      );
      media.metadata = null;
      media.playbackState = "none";
    };
  }, [dispatch, mediaSession]);

  // Element listeners, attached once to the one element.
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    try {
      audio.volume = ELEMENT_VOLUME;
    } catch {
      /* read-only on some platforms */
    }

    /**
     * Keep the stored position moving while the player page is gone.
     *
     * The page owns the paced save while it is mounted: it writes the local row
     * *and* the server row, and it knows which part the element is on. Once the
     * listener walks to Library, only this clock is left, and without it the
     * stored position froze at the moment of navigation — closing the browser
     * from the mini player reopened the book at that stale spot.
     *
     * This writes only the local row, and only while the element is actually
     * playing, so a paused tab does not creep forward. `updatedAt` moves with
     * it, which is what makes `preferResume` pick it over an older server copy.
     */
    let lastSavedAt = 0;
    const saveResume = () => {
      if (reportRef.current) return; // the page owns the save while mounted
      const jobId = jobIdRef.current;
      if (!jobId || audio.paused || audio.ended || shellSeekRef.current) return;
      const now = Date.now();
      if (now - lastSavedAt < SHELL_RESUME_INTERVAL_MS) return;
      const saved = saveShellResume(browserPrefStore(), {
        jobId,
        elementSeconds: audio.currentTime,
        elementOffset: liveSessionAttached(audio) ? 0 : bookOffsetRef.current,
        readyState: audio.readyState,
        nowSeconds: now / 1000,
      });
      if (saved) lastSavedAt = now;
    };

    // With the page mounted, `reportSession` owns the position (book clock).
    // Without it, this is the only place left that can move the scrubber.
    const publish = () => {
      // A released element has no book. Publishing its `pause` would put the
      // platform session back to `paused` after Close set it to `none`, which
      // is a notification that keeps a Play button and its slot.
      if (!jobIdRef.current || !srcRef.current) return;
      const live = liveSessionAttached(audio);
      const clock = shellMediaClock({
        live,
        elementSeconds: pendingLiveSeek(audio)?.at ?? audio.currentTime,
        elementDuration: audio.duration,
        bufferedSeconds: live
          ? Math.max(liveBufferedSeconds(audio), livePublishedSeconds(audio))
          : 0,
        bookOffset: bookOffsetRef.current,
      });
      const report = reportRef.current;
      const position = report?.active ? report.position : shellSeekRef.current?.at ?? clock.position;
      const duration = report?.active && report.duration > 0 ? report.duration
        : shellSeekRef.current ? Math.max(clock.duration, durationRef.current) : clock.duration;
      // The same rule the page uses, so the strip and the platform never
      // disagree with the transport about whether audio is running.
      const playing = pendingLiveSeek(audio)?.play ?? shellSeekRef.current?.play ?? elementIsPlaying(audio);
      if (position > 0.5 && !shellSeekRef.current) lastPositionRef.current = position;
      publishSession(position, duration, playing);
      saveResume();
      // The end of a part with the page gone: keep the book going on the one
      // element. `publish` runs on `ended`, where the report is null, so this
      // is the shell's own continuation.
      if (audio.ended && !report && !handingOffRef.current && !shellSeekRef.current) {
        if (live) {
          extendLivePlayback(audio);
        } else if (partsRef.current.length > 0) {
          const next = partsRef.current.find(
            (part) => part.startSeconds > bookOffsetRef.current + 0.5
          );
          if (next?.url) {
            handingOffRef.current = true;
            moveElementToBookSeconds(next.startSeconds + 0.01, true);
            window.setTimeout(() => {
              handingOffRef.current = false;
            }, 1000);
          }
        }
      }
      setIdentity((prev) => {
        // A book the listener has not started has no strip to come back to,
        // so opening a player and walking away leaves the page as it was.
        const started = prev.started || playing;
        if (
          prev.playing === playing &&
          prev.canSeek === (duration > 0) &&
          prev.started === started
        ) {
          return prev;
        }
        return { ...prev, playing, canSeek: duration > 0, started };
      });
    };

    // A tab closed from the mini player never fires a final `timeupdate`, and
    // the page that would have written on `pagehide` is already gone.
    const saveNow = () => {
      if (reportRef.current) return;
      const jobId = jobIdRef.current;
      if (!jobId || audio.readyState === 0 || shellSeekRef.current) return;
      saveShellResume(browserPrefStore(), {
        jobId,
        elementSeconds: audio.currentTime,
        elementOffset: liveSessionAttached(audio) ? 0 : bookOffsetRef.current,
        readyState: audio.readyState,
        nowSeconds: Date.now() / 1000,
      });
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") saveNow();
    };

    audio.addEventListener("play", publish);
    audio.addEventListener("playing", publish);
    audio.addEventListener("pause", publish);
    audio.addEventListener("timeupdate", publish);
    audio.addEventListener("seeked", publish);
    audio.addEventListener("durationchange", publish);
    audio.addEventListener("loadedmetadata", publish);
    audio.addEventListener("ended", publish);
    // A source clear can land here without a pause the listener already saw.
    audio.addEventListener("emptied", publish);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", saveNow);
    return () => {
      audio.removeEventListener("play", publish);
      audio.removeEventListener("playing", publish);
      audio.removeEventListener("pause", publish);
      audio.removeEventListener("timeupdate", publish);
      audio.removeEventListener("seeked", publish);
      audio.removeEventListener("durationchange", publish);
      audio.removeEventListener("loadedmetadata", publish);
      audio.removeEventListener("ended", publish);
      audio.removeEventListener("emptied", publish);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", saveNow);
    };
    // `publishSession` already reads the current rate through its own deps;
    // re-attaching on every rate change would drop a `timeupdate`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    assignPlaybackRate(audio, speed);
    // A rate change is not a `timeupdate`: publish it now so the platform's
    // scrubber does not report the old rate until the next playhead move.
    // The page's report wins while it is mounted — it knows whether the book
    // is playable, while the element is only "not paused" for a moment.
    const report = reportRef.current;
    if (report?.active) {
      // The element decides whether this is playing; the page only reports
      // where the book clock is.
      publishSession(report.position, report.duration, elementIsPlaying(audioRef.current));
      return;
    }
    const live = liveSessionAttached(audio);
    const clock = shellMediaClock({
      live,
      elementSeconds: audio.currentTime,
      elementDuration: audio.duration,
        bufferedSeconds: live
          ? Math.max(liveBufferedSeconds(audio), livePublishedSeconds(audio))
          : 0,
      bookOffset: bookOffsetRef.current,
    });
    publishSession(clock.position, clock.duration, elementIsPlaying(audio));
    // `publishSession` reads everything else through refs on purpose.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [speed]);

  const setSource = useCallback((src: string, jobId: string) => {
    const audio = audioRef.current;
    srcRef.current = src;
    jobIdRef.current = jobId;
    setDismissed(false);
    if (audio && playbackSourceKey(audio.getAttribute("src")) !== playbackSourceKey(src)) {
      const previous = audio.getAttribute("src") || "";
      const samePath = playbackSourceKey(previous).split("\0")[0] === playbackSourceKey(src).split("\0")[0];
      const at = samePath && Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
      const wasPlaying = samePath && elementIsPlaying(audio);
      if (!samePath) {
        if (!src.startsWith("blob:") && !src.includes("/live.m3u8")) releaseLiveSession(audio);
        shellSeekRef.current?.cleanup?.();
        shellSeekRef.current = null;
        setSeekNotice(null);
        bookOffsetRef.current = 0;
        lastPositionRef.current = 0;
      }
      audio.src = src;
      if (samePath && at > 0) {
        const restore = () => {
          if (srcRef.current !== src) return;
          if (Math.abs(audio.currentTime - at) < 0.25) return;
          try {
            audio.currentTime = at;
          } catch {
            /* canplay retries once the range exists */
          }
          if (wasPlaying) void audio.play().catch(() => undefined);
        };
        audio.addEventListener("loadedmetadata", restore, { once: true });
        audio.addEventListener("canplay", restore, { once: true });
      }
    }
    setIdentity((prev) =>
      prev.jobId === jobId ? prev : { ...prev, jobId, started: false }
    );
  }, []);

  const release = useCallback(() => {
    const audio = audioRef.current;
    // Pause first: the `pause` listener publishes `playbackState`, and it must
    // not overwrite the `none` below with a leftover `paused` (an Android
    // notification that reports paused keeps its Play button and its slot).
    if (audio) {
      // The one place a source is released on purpose: an explicit close or
      // a book that may not play. Never on pause or a hidden tab.
      releaseLiveSession(audio);
      audio.pause();
    }
    shellSeekRef.current?.cleanup?.();
    shellSeekRef.current = null;
    setSeekNotice(null);
    fullUrlRef.current = null;
    srcRef.current = null;
    jobIdRef.current = null;
    reportRef.current = null;
    bookOffsetRef.current = 0;
    lastPositionRef.current = 0;
    durationRef.current = 0;
    partsRef.current = [];
    metadataKeyRef.current = "";
    stateKeyRef.current = "";
    positionKeyRef.current = "";
    const media = mediaSession();
    if (media) {
      media.metadata = null;
      media.playbackState = "none";
    }
    clearNativeMediaSession();
    if (audio) {
      audio.removeAttribute("src");
      audio.load();
    }
    setIdentity(EMPTY_NOW_PLAYING);
  }, [mediaSession]);

  const releaseForJob = useCallback(
    (jobId: string) => {
      if (jobIdRef.current !== jobId) return;
      release();
    },
    [release]
  );

  const reportSession = useCallback(
    (report: PlaybackReport) => {
      reportRef.current = report.active && report.jobId ? report : null;
      if (!report.active || !report.jobId) return;

      bookOffsetRef.current = Math.max(0, report.elementOffset);
      // Remember the part list so the shell can change parts after this page
      // unmounts. It is the page that knows each part's URL.
      partsRef.current = report.parts ?? [];
    fullUrlRef.current = report.fullUrl ?? null;
      if (Number.isFinite(report.duration) && report.duration > 0) {
        durationRef.current = report.duration;
      }
      if (report.position > 0.5) lastPositionRef.current = report.position;

      const media = mediaSession();
      const metadata = mediaSessionMetadata({
        title: report.title,
        artist: report.artist,
        album: report.album,
        artwork: PLAYBACK_ARTWORK,
      });
      const metadataKey = `${metadata.title}|${metadata.artist ?? ""}|${metadata.album ?? ""}`;
      publishNativeMediaMetadata({
        title: metadata.title,
        artist: metadata.artist,
        album: metadata.album,
        artwork: PLAYBACK_ARTWORK,
      });
      if (
        media &&
        typeof MediaMetadata === "function" &&
        metadataKey !== metadataKeyRef.current &&
        jobIdRef.current === report.jobId
      ) {
        metadataKeyRef.current = metadataKey;
        media.metadata = new MediaMetadata(metadata);
      }

      // The element decides whether this is playing; the page only reports
      // where the book clock is.
      publishSession(report.position, report.duration, elementIsPlaying(audioRef.current));

      setIdentity((prev) => {
        const voice = metadata.artist ?? null;
        if (
          prev.jobId === report.jobId &&
          prev.title === metadata.title &&
          prev.voice === voice &&
          prev.canSeek === report.seekable
        ) {
          return prev;
        }
        return {
          jobId: report.jobId,
          title: metadata.title,
          voice,
          playing: prev.playing,
          canSeek: report.seekable,
          started: prev.started,
        };
      });
    },
    [audioRef, mediaSession, publishSession]
  );

  const detachSession = useCallback(() => {
    reportRef.current = null;
  }, []);

  /** Stable identity: the mini strip re-subscribes only if this changes. */
  const readBookOffset = useCallback(() => bookOffsetRef.current, []);

  const closeMiniPlayer = useCallback(() => {
    setDismissed(true);
    release();
  }, [release]);

  const value = useMemo<PlaybackShell>(
    () => ({
      audioRef,
      playing: identity.playing,
      setSource,
      releaseForJob,
      release,
      reportSession,
      detachSession,
    }),
    [audioRef, identity.playing, release, releaseForJob, reportSession, detachSession, setSource]
  );

  const routeJobId = playerIdFromPathname(pathname);
  // The mobile tab bar belongs to the dashboard chrome only. Everywhere else
  // the strip sits on the bottom edge, so it does not float above a gap.
  const aboveTabBar = pathname?.startsWith("/dashboard") ?? false;
  /**
   * The tab bar's real height, measured. A fixed `bottom-*` value drifted from
   * the bar it was clearing (the bar is 4.5rem, the strip sat at 4.25rem, so
   * the two overlapped by a few pixels on every phone).
   */
  const [tabBarHeight, setTabBarHeight] = useState(0);
  useEffect(() => {
    if (!aboveTabBar || typeof window === "undefined") {
      setTabBarHeight(0);
      return;
    }
    const read = () => {
      const bar = document.querySelector<HTMLElement>("[data-tab-bar]");
      setTabBarHeight(bar ? Math.round(bar.getBoundingClientRect().height) : 0);
    };
    read();
    let observer: ResizeObserver | null = null;
    const bar = document.querySelector<HTMLElement>("[data-tab-bar]");
    if (bar && typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(read);
      observer.observe(bar);
    }
    window.addEventListener("resize", read);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", read);
    };
  }, [aboveTabBar, pathname]);
  const showMini =
    !dismissed &&
    identity.started &&
    identity.jobId != null &&
    identity.title !== "" &&
    routeJobId !== identity.jobId;

  return (
    <PlaybackContext.Provider value={value}>
      {/* The one element. Rendered once, never keyed, never conditional. */}
      <audio ref={audioRef} preload="auto" />
      {children}
      {showMini ? (
        <MiniPlayer
          audioRef={audioRef}
          jobId={identity.jobId!}
          title={identity.title}
          voice={identity.voice}
          playing={identity.playing}
          canSeek={identity.canSeek}
          notice={seekNotice}
          tabBarHeight={aboveTabBar ? tabBarHeight : 0}
          bookOffset={readBookOffset}
          onToggle={() => {
            if (identity.playing) pauseFromShell();
            else playFromShell();
          }}
          onSeek={(seconds) => seekBookSeconds(seconds)}
          onSkip={skipBy}
          onClose={closeMiniPlayer}
        />
      ) : null}
    </PlaybackContext.Provider>
  );
}

/**
 * The slim bottom strip.
 *
 * It is a labelled landmark, its transport buttons are real buttons with
 * names, and the progress control is a native range input so a keyboard and
 * a screen reader can both move it. It reads the playhead from the element
 * itself, so a 4 Hz clock never re-renders the page under it. It carries its
 * own height as a spacer and sits above the mobile tab bar, so it never
 * covers page content.
 */
function MiniPlayer({
  audioRef,
  jobId,
  title,
  voice,
  playing,
  canSeek,
  notice,
  tabBarHeight,
  bookOffset,
  onToggle,
  onSeek,
  onSkip,
  onClose,
}: {
  audioRef: RefObject<HTMLAudioElement | null>;
  jobId: string;
  title: string;
  voice: string | null;
  playing: boolean;
  canSeek: boolean;
  notice: string | null;
  /**
   * Pixels of mobile tab bar to clear. 0 outside the dashboard, or on a wide
   * screen where the bar is not rendered. Measured, not assumed, so the strip
   * cannot overlap the bar it is meant to sit above.
   */
  tabBarHeight: number;
  bookOffset: () => number;
  onToggle: () => void;
  onSeek: (seconds: number) => void;
  onSkip: (delta: number) => void;
  onClose: () => void;
}) {
  const [clock, setClock] = useState({ position: 0, duration: 0 });
  const readClockRef = useRef<(force?: boolean) => void>(() => {});

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const read = (force = false) => {
      const live = liveSessionAttached(audio);
      const next = shellMediaClock({
        live,
        elementSeconds: pendingLiveSeek(audio)?.at ?? audio.currentTime,
        elementDuration: audio.duration,
        bufferedSeconds: live
          ? Math.max(liveBufferedSeconds(audio), livePublishedSeconds(audio))
          : 0,
        bookOffset: bookOffset(),
      });
      setClock((prev) =>
        !force && Math.abs(prev.position - next.position) < 0.4 && prev.duration === next.duration
          ? prev
          : next
      );
    };
    readClockRef.current = () => read(true);
    const onTimeUpdate = () => read(false);
    const onSeeked = () => read(true);
    read(true);
    audio.addEventListener("timeupdate", onTimeUpdate);
    audio.addEventListener("seeked", onSeeked);
    audio.addEventListener("loadedmetadata", onSeeked);
    audio.addEventListener("durationchange", onSeeked);
    return () => {
      readClockRef.current = () => {};
      audio.removeEventListener("timeupdate", onTimeUpdate);
      audio.removeEventListener("seeked", onSeeked);
      audio.removeEventListener("loadedmetadata", onSeeked);
      audio.removeEventListener("durationchange", onSeeked);
    };
  }, [audioRef, bookOffset]);

  const max = Math.max(1, Math.floor(clock.duration));
  const value = Math.min(Math.max(0, Math.floor(clock.position)), max);

  /**
   * The strip's real height, so the spacer below a page is exactly as tall as
   * what covers it. A hard-coded height drifted from the rendered strip and
   * left the last line of the page under it.
   */
  const sectionRef = useRef<HTMLElement | null>(null);
  const [stripHeight, setStripHeight] = useState(0);
  useEffect(() => {
    const el = sectionRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const read = () => setStripHeight(Math.round(el.getBoundingClientRect().height));
    read();
    const observer = new ResizeObserver(read);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return (
    <>
      {/* The strip's own height, plus the tab bar on mobile, so the last line
          of a page is never hidden under either. */}
      <div
        aria-hidden="true"
        style={{ height: `${stripHeight + tabBarHeight}px` }}
      />
      <section
        ref={sectionRef}
        aria-label="Now playing"
        data-testid="mini-player"
        style={tabBarHeight ? { bottom: `${tabBarHeight}px` } : undefined}
        className={`fixed inset-x-0 z-40 border-t border-border/60 bg-background/95 backdrop-blur md:bottom-0 ${
          tabBarHeight ? "" : "bottom-0"
        }`}
      >
        <div className="container mx-auto flex items-center gap-1 px-3 py-2 sm:gap-3 sm:px-4 md:py-2.5">
          <button
            type="button"
            onClick={() => {
              onSkip(-SKIP_SECONDS);
              readClockRef.current();
            }}
            disabled={!canSeek}
            aria-label={skipAriaLabel("back")}
            className="inline-flex h-11 w-11 shrink-0 items-center justify-center text-foreground transition-opacity hover:opacity-70 disabled:cursor-not-allowed disabled:opacity-30"
          >
            <SkipTenIcon direction="back" />
          </button>
          <button
            type="button"
            onClick={onToggle}
            aria-label={playing ? "Pause" : "Play"}
            className="inline-flex h-11 w-11 shrink-0 items-center justify-center text-foreground transition-opacity hover:opacity-70"
          >
            {playing ? (
              <Pause aria-hidden="true" className="h-5 w-5" strokeWidth={1.5} />
            ) : (
              <Play aria-hidden="true" className="ml-0.5 h-5 w-5" />
            )}
          </button>
          <button
            type="button"
            onClick={() => {
              onSkip(SKIP_SECONDS);
              readClockRef.current();
            }}
            disabled={!canSeek}
            aria-label={skipAriaLabel("forward")}
            className="inline-flex h-11 w-11 shrink-0 items-center justify-center text-foreground transition-opacity hover:opacity-70 disabled:cursor-not-allowed disabled:opacity-30"
          >
            <SkipTenIcon direction="forward" />
          </button>

          <div className="min-w-0 flex-1">
            {notice && <p role="status" className="text-xs text-muted-foreground">{notice}</p>}
            <div className="flex items-baseline gap-2">
              <Link
                href={`/dashboard/player/${encodeURIComponent(jobId)}`}
                className="min-w-0 flex-1 truncate font-serif text-sm text-foreground hover:opacity-80"
              >
                {title}
              </Link>
              {voice ? (
                <span className="hidden shrink-0 truncate text-[11px] text-muted-foreground sm:inline">
                  {voice}
                </span>
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              <span className="hidden shrink-0 font-mono text-[11px] text-muted-foreground sm:inline">
                {formatPlayClock(clock.position)}
              </span>
              <input
                type="range"
                aria-label="Seek"
                aria-valuemin={0}
                aria-valuemax={max}
                aria-valuenow={value}
                aria-valuetext={`${formatPlayClock(clock.position)} of ${formatPlayClock(clock.duration)}`}
                min={0}
                max={max}
                step={1}
                value={value}
                disabled={!canSeek}
                onChange={(event) => {
                  onSeek(Number(event.target.value));
                  readClockRef.current();
                }}
                className="mini-seek h-1 w-full min-w-0 flex-1 cursor-pointer appearance-none rounded-full bg-border accent-foreground disabled:cursor-default disabled:opacity-40"
              />
              <span className="hidden shrink-0 font-mono text-[11px] text-muted-foreground sm:inline">
                {formatPlayClock(clock.duration)}
              </span>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close player"
            className="inline-flex h-11 w-11 shrink-0 items-center justify-center text-muted-foreground transition-colors hover:text-foreground"
          >
            <X aria-hidden="true" className="h-4 w-4" />
          </button>
        </div>
      </section>
    </>
  );
}

/** The shell. A page outside the root layout is a bug, and it says so. */
export function usePlayback(): PlaybackShell {
  const shell = useContext(PlaybackContext);
  if (!shell) throw new Error("usePlayback must be used inside PlaybackProvider");
  return shell;
}
