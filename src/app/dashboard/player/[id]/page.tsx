"use client";

import { ArrowLeft, Loader2, List } from "lucide-react";
import { useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { playbackForResume } from "@/lib/nav/cached-playback";
import { detailFailureIsFinal } from "@/lib/nav/detail-failure";
import { useClientSearchParams } from "@/lib/nav/client-search";
import { playerIdFromPathname } from "@/lib/nav/player-path";
import { LIBRARY_HREF, PREFETCH_SCREEN } from "@/lib/nav/routes";
import {
  SCREEN_JOBS,
  forgetJob,
  invalidateScreen,
  peekJob,
  rememberJobDetail,
} from "@/lib/nav/screen-cache";
import { useAudioProcessor } from "@/hooks/useAudioProcessor";
import { usePlayback } from "@/components/playback-provider";
import { useViewerIdentity } from "@/components/viewer-identity";
import { customerBookStatus, userFriendlyError } from "@/lib/errors-ui";
import {
  mediaSessionActive,
  partRowCanPlay,
  partRowLabel,
  playbackAllowed,
  playbackUrlForStatus,
  playerShowsPlay,
} from "@/lib/library/card-play";import { EditableBookTitle } from "@/components/editable-book-title";
import { bookTitleHeadingClass } from "@/lib/book-title";
import { cn } from "@/lib/utils";
import { playerStatusLine, UX } from "@/lib/ux-copy";
import { useSmoothedEtaLabel } from "@/hooks/use-smoothed-eta";
import {
  audiobookDownloadUrl,
  audiobookFilename,
  isIosDownload,
  startAudiobookDownload,
} from "@/lib/download-client";
import { JOB_POLL_FIRST_AUDIO_MS, JOB_POLL_MIN_MS, nextJobPollDelay, shouldPollJob } from "@/lib/player/poll-schedule";
import { shouldFetchLivePlaylist } from "@/lib/player/live-attach-gate";
import { advanceAfterSection, continuePastPublishedPrefix, readySnapshotHandoff } from "@/lib/player/section-advance";
import { growingFileDuration } from "@/lib/player/growing-file";
import { liveAttachResumeAt, liveEdgeSeconds, liveReadyTransition, restoreLiveEdge, seekTargetIfCovered } from "@/lib/player/live-playlist";
import { cancelLiveSeek, extendLivePlayback, liveAttachToken, liveBufferedSeconds, liveSessionAttached, liveTranscriptParts, pendingLiveSeek, playbackMediaSeconds, releaseLiveSession, retargetLiveResume, seekAttachedLivePart, setLivePlayIntent, syncLivePlayback } from "@/lib/player/live-session";
import { acceptJobPoll, commitUserStop, generationStatus } from "@/lib/player/generation-status";
import { nextPlayableIndex } from "@/lib/tts/section-index";
import { shouldReloadStorageAfterError } from "@/lib/player/storage-reload";
import {
  cacheBustPlaybackUrl,
  playbackRecoveryCount,
  withPlaybackGrant,
  versionedAudioUrl,
} from "@/lib/player/playback-url";
import { createTranscriptResource, transcriptRevision } from "@/lib/player/transcript-resource";
import { charIndexForPlayback, passageSeekForChar, sectionHandoffSeconds, sectionSeekSeconds } from "@/lib/player/read-along";
import {
  newStreamConn,
  streamClockDocument,
  streamCoveredSeconds,
  streamUrlWithConn,
  timelineMatchesConn,
  type StreamTimeline,
} from "@/lib/player/stream-clock";
import { clampSeekSeconds, seekableDuration } from "@/lib/player/seek";
import { consumeAutoplayIntent } from "@/lib/player/autoplay-intent";
import { AUTOPLAY_BLOCKED_NOTICE, START_BLOCKED_NOTICE } from "@/lib/player/audio-start";
import { useAudioStart } from "@/hooks/use-audio-start";
import {
  elementIsPlaying,
  partIndexForSrc,
  samePlaybackSource,
} from "@/lib/player/element-playback";
import {
  prepareChapterView,
  mediaSessionFields,
  type PlayerChapter,
} from "@/lib/player/chapter-nav";
import { GenerationSubtitle } from "@/components/generation-subtitle";
import { PlayerSeekGroup } from "@/components/player-seek-group";
import { PlayerSpeedControl } from "@/components/player-speed-control";
import { assignPlaybackRate } from "@/lib/player/playback-speed";
import { PlayerTransport } from "@/components/player-transport";
import {
  NowPlayingLine,
  PlayerChapterSheet,
  useChapterListOpen,
} from "@/components/player-chapter-sheet";
import { ReadAlongTranscript } from "@/components/read-along-transcript";
import { StudioPanel } from "@/components/studio-panel";
import { prefetchStudio } from "@/lib/studio/prefetch";
import { stopStudioAudition } from "@/lib/studio/audition";
import { isStudioEnabled } from "@/lib/features/studio";
import { ReadAlongFocus } from "@/components/read-along-focus";
import { PlayerBookmarks } from "@/components/player-bookmarks";
import { useReadAlongFocus } from "@/hooks/use-read-along-focus";
import { useJobBookmarks } from "@/hooks/use-job-bookmarks";
import { usePlaybackResume } from "@/hooks/use-playback-resume";
import { type JobBookmark } from "@/lib/player/bookmarks";
import {
  RESUME_EDGE_SECONDS,
  RESUME_SAVE_INTERVAL_MS,
  absoluteBookmarkSeconds,
  availableBookSeconds,
  bookTimeFromElement,
  displayedBookDuration,
  elementClockOffset,
  bookmarkClockLabel,
  bookmarkOnAbsoluteClock,
  placeOnTimeline,
  positionToPersist,
  resumeTickAllowed,
  sectionBookSpans,
  sectionFileSeconds,
  sectionOnBookClock,
  snapshotForPersist,
  withPinnedStart,
  shouldApplyDetailSeek,
  sortBookmarksByClock,
  type ResumeSaveReason,
  type SectionSpan,
  type StoredResume,
} from "@/lib/player/playback-position";
import { usePreciseSeek } from "@/hooks/use-precise-seek";
import { transcriptTimingKey, useTranscriptTiming } from "@/hooks/use-transcript-timing";
import { sectionAtPlayback, withSectionPartsClock, type ReadAlongDocument, type ReadAlongMode, type ReadAlongPosition } from "@/lib/player/read-along";

function readyByIndex(
  segments: Array<{ index: number; path: string; status: string }> | null | undefined
): Map<number, { index: number; path: string; status: string }> {
  const map = new Map<number, { index: number; path: string; status: string }>();
  for (const s of segments || []) {
    if (s.status === "ready" && s.path) map.set(s.index, s);
  }
  return map;
}

/**
 * Next section to advance to, using the shared rule.
 *
 * The player used to hold its own copy of this: advance only when every earlier
 * index was ready. On a finished book with a hole that stranded every remaining
 * section behind one that would never render, so the shared helper takes the
 * job status into account (`job 1f0137a1`).
 */
function nextIndexAfter(
  segments: Array<{ index: number; path: string; status: string }> | null | undefined,
  from: number,
  jobStatus: string | undefined
): number | null {
  return nextPlayableIndex((segments ?? []) as never, from, {
    skipUnavailable: jobStatus === "ready",
  });
}

/** Anything the listener can hear yet: a section file or the assembled book. */
function hasPlayableAudio(job: Job | null | undefined): boolean {
  if (!job) return false;
  if (job.audio_url) return true;
  return (job.segments || []).some((segment) => Boolean(segment.path));
}

/**
 * `live.m3u8` is written only for the prefix that starts at section 0.
 * A later section with a path is not enough to fetch the playlist.
 */
function sectionZeroReady(job: Job | null | undefined): boolean {
  if (!job) return false;
  if (job.audio_url) return true;
  return (job.segments || []).some(
    (segment) => segment.index === 0 && Boolean(segment.path)
  );
}

/** Live stream: budget/status only. */
const STREAM_POLL_MS = 10_000;
/** Live stream with the transcript open: pick up measured window lengths quickly. */
const STREAM_SYNC_POLL_MS = 3_000;
/** Poll for the next window length when the playhead is this close to the end of the known ones. */
const STREAM_LENGTH_LEAD_SECONDS = 8;
/** Playback seconds a reconnected stream may keep the previous passage highlighted. */
const STREAM_HOLD_SECONDS = 20;
/** Give up on the fast interval after this many polls without news. */
const STREAM_SYNC_IDLE_POLLS = 5;
/** Ready books: refresh the presigned download link well inside its 12–13h life. */
const DOWNLOAD_URL_REFRESH_MS = 30 * 60 * 1000;

interface Job {
  id: string;
  book_title: string;
  voice_name: string | null;
  status: "queued" | "waiting" | "processing" | "ready" | "failed" | "cancelled";
  progress: number;
  current_section: number;
  total_sections: number;
  audio_url?: string | null;
  /** Presigned R2 attachment link for a finished book (see direct-download.ts). */
  download_url?: string;
  download_preparing?: boolean;
  duration_seconds: number | null;
  error_message: string | null;
  warning?: string | null;
  /** Take-home created while its upload was still extracting. */
  waiting_for_text?: boolean;
  created_at: string;
  updated_at: string;
  job_kind?: string | null;
  tts_provider?: string | null;
  stream_url?: string;
  segments?: Array<{
    index: number;
    path: string;
    status: string;
    durationSeconds?: number | null;
  }> | null;
  resume_position_seconds?: number | null;
  resume_section_index?: number | null;
  resume_updated_at?: number | null;
  chapters?: PlayerChapter[] | null;
  stream_chars_used?: number | null;
  stream_max_chars?: number | null;
  stream_cursor?: number | null;
  stream_timeline?: StreamTimeline | null;
  /** Server-owned estimate; the library card shows this same label. */
  eta_seconds?: number | null;
  eta_label?: string | null;
  catalog_voice_id?: string | null;
  generation_started_at?: number | null;
  first_section_at?: number | null;
  last_section_at?: number | null;
  eta_state?: "estimating" | "live" | "finalizing" | "done" | null;
  playback_grant?: string | null;
}

function PlayerLoadingShell() {
  return (
    <div className="mx-auto w-full max-w-3xl pt-8 pb-20 font-sans" aria-busy="true">
      <Link
        href={LIBRARY_HREF}
        prefetch={PREFETCH_SCREEN}
        className="tap mb-8 inline-flex items-center gap-2 text-xs text-muted-foreground transition-colors hover:text-foreground"
      >
        <ArrowLeft aria-hidden="true" className="h-3.5 w-3.5" />
        Library
      </Link>
      <div className="flex items-center justify-center py-20">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        <span className="sr-only">Loading</span>
      </div>
    </div>
  );
}

export default function PlayerPage() {
  const id = playerIdFromPathname(usePathname());
  if (!id) return <PlayerLoadingShell />;
  return <PlayerPageInner id={id} />;
}

type PendingChapterSeek = {
  seconds: number | null;
  fraction: number;
  charIndex?: number;
  document?: ReadAlongDocument;
  bookSeconds?: number | null;
  sectionIndex?: number | null;
  persistOnLand?: boolean;
  source?: string;
};

/**
 * A pending seek that metadata can already apply, and still has not,
 * must not block later saves. The clock stays off while the element is
 * HAVE_NOTHING: a slow file has not failed to seek, it has not started.
 */
const PENDING_SEEK_LIMIT_MS = 12_000;

function PlayerPageInner({ id }: { id: string }) {
  const router = useRouter();
  const identity = useViewerIdentity();
  const pathname = usePathname();
  const searchParams = useClientSearchParams();
  const forceStream = searchParams.get("mode") === "stream";
  const forceSegments = searchParams.get("mode") === "segments";
  const studioEnabled = isStudioEnabled();
  const openStudioFromQuery = studioEnabled && searchParams.get("studio") === "1";
  /**
   * `playing` is the shared element's own state, and the page's only source for
   * the transport icon.
   *
   * This page unmounts on navigation while the root-layout element keeps
   * playing, and a book that never stopped fires no `play` event. A local
   * `useState(false)` therefore came back showing Play over playing audio, and
   * its tap called `play()` on an already-playing element, which resolves
   * without doing anything — the button looked dead.
   */
  const {
    audioRef,
    playing: isPlaying,
    setSource,
    releaseForJob,
    reportSession,
    detachSession,
  } = usePlayback();
  const processorInitialized = useRef(false);

  const [job, setJob] = useState<Job | null>(() => peekJob<Job>(id));
  const [stopping, setStopping] = useState(false);
  const [stopErrorJobId, setStopErrorJobId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const audioUrlRef = useRef<string | null>(null);
  audioUrlRef.current = audioUrl;
  const [isDragging, setIsDragging] = useState(false);
  const [segmentIndex, setSegmentIndex] = useState(0);
  const segmentIndexRef = useRef(0);
  const [spawningTakehome, setSpawningTakehome] = useState(false);
  const [streamEnded, setStreamEnded] = useState(false);
  /** Id of the current stream connection; its audio timeline starts at 0. */
  const [streamConn, setStreamConn] = useState<string | null>(null);
  /** Set while the open transcript is waiting on window lengths. */
  /** Passage on screen when the last stream connection ended. */
  const [heldStreamChar, setHeldStreamChar] = useState<number | null>(null);
  const streamCharRef = useRef<number | null>(null);
  const streamFastPollRef = useRef(false);
  const streamIdlePollsRef = useRef(0);
  /** Last playback or action problem, shown quietly under the title. */
  const [notice, setNotice] = useState<string | null>(null);
  /**
   * The just-created book's first audio arrived but the browser refused
   * the automatic start. Drives the "tap play" prompt and the emphasized
   * Play transport until playback actually starts.
   */
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const [showSections, setShowSections] = useState(false);
  /**
   * Precise seek is a disclosure, remembered between visits. Off by
   * default: the main bar is what a listener reaches for.
   */
  const { preciseSeek, setPreciseSeek } = usePreciseSeek();
  const [showTranscript, setShowTranscript] = useState(false);
  const [studioOpen, setStudioOpen] = useState(false);
  const openedStudioFromQuery = useRef(false);
  const closeStudio = useCallback(() => {
    setStudioOpen(false);
    if (searchParams.get("studio") !== "1") return;
    const next = new URLSearchParams(searchParams.toString());
    next.delete("studio");
    const query = next.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
  }, [pathname, router, searchParams]);
  useEffect(() => {
    if (!studioEnabled || !openStudioFromQuery || !job) return;
    if (job.job_kind === "stream") return;
    if (openedStudioFromQuery.current) return;
    openedStudioFromQuery.current = true;
    setStudioOpen(true);
  }, [studioEnabled, openStudioFromQuery, job]);
  const studioPrefetchJobId =
    studioEnabled && job && job.job_kind !== "stream" ? job.id : null;
  useEffect(() => {
    if (!studioPrefetchJobId) return;
    void prefetchStudio(studioPrefetchJobId).catch(() => undefined);
  }, [studioPrefetchJobId]);
  useEffect(() => {
    if (studioEnabled && isPlaying) stopStudioAudition();
  }, [studioEnabled, isPlaying]);
  /** Read-along fills the viewport with its own slim player bar. */
  const { focus: focusTranscript, setFocus: setFocusTranscript } = useReadAlongFocus();
  const jobBookmarks = useJobBookmarks(id);
  const [transcript, setTranscript] = useState<ReadAlongDocument | null>(null);
  const [transcriptLoading, setTranscriptLoading] = useState(false);
  const [transcriptError, setTranscriptError] = useState(false);
  const [transcriptRetry, setTranscriptRetry] = useState(0);
  const transcriptResource = useMemo(() => createTranscriptResource(id), [id]);
  const revision = useMemo(() => job ? transcriptRevision(job) : "", [job]);
  const playAfterLoadRef = useRef(false);
  /**
   * Autoplay for a book created a moment ago on the voice page. The mark
   * is consumed for this job id exactly once, on first sight of the book,
   * and arming `playAfterLoadRef` here (before any seed or poll can attach
   * a source) is what lets `canplay` start the first section. `pending`
   * is cleared by the first start, by a pause, or by the book changing;
   * `attempted` makes that first start the only automatic one, so a later
   * section, a handoff to the finished file, or a second `canplay` never
   * re-triggers it. Opening the book again reads no mark and stays paused.
   */
  const autoplayRef = useRef<{ jobId: string; pending: boolean; attempted: boolean }>({
    jobId: "",
    pending: false,
    attempted: false,
  });
  /** An automatic start is in flight: its blocked rejection is ours to word. */
  const autoplayStartInFlightRef = useRef(false);
  if (autoplayRef.current.jobId !== id) {
    const pending = consumeAutoplayIntent(id);
    autoplayRef.current = { jobId: id, pending, attempted: false };
    autoplayStartInFlightRef.current = false;
    // A new book starts with no load-time play intent of its own, except
    // this fresh-book one: an intent armed for the previous book must not
    // carry across the id change and start this one.
    playAfterLoadRef.current = pending;
  }
  /**
   * Seek to apply once the file's metadata is loaded.
   * `bookSeconds` is the absolute time that seek stands for, so a source
   * change that resets the element can store that time instead of 0.
   */
  const pendingChapterSeekRef = useRef<PendingChapterSeek | null>(null);
  const liveSeekRequestRef = useRef(0);
  const [liveSeekPlaying, setLiveSeekPlaying] = useState<boolean | null>(null);
  const [seekNotice, setSeekNotice] = useState<string | null>(null);
  const liveSeekInFlightRef = useRef(false);
  const seekSectionFallbackRef = useRef<string | null>(null);
  const pendingSeekTimerRef = useRef<number | null>(null);
  /**
   * The expiry dropped a target that was not the start of the file.
   * Ticks stay quiet until the listener seeks or playback moves on from
   * a position this tab already confirmed.
   */
  const droppedSeekHoldRef = useRef(false);
  /** Element time last accepted by a landed seek or by playback itself. */
  const confirmedPlayheadRef = useRef<number | null>(null);
  const seenAudioUrlRef = useRef<string | null>(null);
  const clearPendingSeekRef = useRef<() => void>(() => {});
  const armPendingSeekRef = useRef<(value: PendingChapterSeek) => void>(() => {});
  const ensurePendingExpiryRef = useRef<() => void>(() => {});
  clearPendingSeekRef.current = () => {
    pendingChapterSeekRef.current = null;
    if (pendingSeekTimerRef.current != null) {
      window.clearTimeout(pendingSeekTimerRef.current);
      pendingSeekTimerRef.current = null;
    }
  };
  ensurePendingExpiryRef.current = () => {
    const pending = pendingChapterSeekRef.current;
    if (!pending || pendingSeekTimerRef.current != null) return;
    const audio = audioRef.current;
    if (!audio || audio.readyState < 1) return;
    pendingSeekTimerRef.current = window.setTimeout(() => {
      pendingSeekTimerRef.current = null;
      if (pendingChapterSeekRef.current !== pending) return;
      const now = audioRef.current;
      if (!now || now.readyState < 1) return;
      const book = pending.bookSeconds;
      const seconds = pending.seconds;
      const knownStart =
        (book == null || book <= 0.05) &&
        (seconds == null || seconds <= 0.05) &&
        pending.fraction <= 0.001;
      pendingChapterSeekRef.current = null;
      if (!knownStart) droppedSeekHoldRef.current = true;
      if (pending.persistOnLand) {
        playAfterLoadRef.current = false;
        setLiveSeekPlaying(null);
        setCurrentTime(now.currentTime);
        setSeekNotice("Couldn't seek to that position. Try again.");
      }
    }, PENDING_SEEK_LIMIT_MS);
  };
  armPendingSeekRef.current = (value) => {
    pendingChapterSeekRef.current = value;
    if (typeof value.bookSeconds === "number" && value.bookSeconds > 0.05) {
      confirmedPlayheadRef.current = value.bookSeconds;
    }
    droppedSeekHoldRef.current = false;
    if (pendingSeekTimerRef.current != null) {
      window.clearTimeout(pendingSeekTimerRef.current);
      pendingSeekTimerRef.current = null;
    }
    ensurePendingExpiryRef.current();
  };
  useEffect(() => () => {
    if (pendingSeekTimerRef.current != null) window.clearTimeout(pendingSeekTimerRef.current);
  }, []);
  useEffect(() => {
    const audio = audioRef.current;
    return () => {
      liveSeekRequestRef.current++;
      if (audio && liveSeekInFlightRef.current) cancelLiveSeek(audio);
    };
  }, [id, audioRef]);
  /** Last seek this page asked for, so a reload never returns to the old spot. */
  const lastRequestedSeekRef = useRef<number | null>(null);
  const waitingForNextRef = useRef(false);
  /** Start of the section file now playing. A later hole measurement does not move it. */
  const [pinnedStart, setPinnedStart] = useState<{ index: number; start: number } | null>(null);
  /** Play at the generated edge. A restart that slips backward is put back. */
  const edgeHoldRef = useRef<number | null>(null);
  const storageReloadRef = useRef(0);
  const heardPlayingRef = useRef(false);
  /**
   * This visit found the shell already on this book with a real playhead
   * (playing, past the start, or on a later part). The detail response must
   * not move that element: the stored row is behind a listen that never stopped.
   */
  const adoptedLiveRef = useRef(false);
  /** True only after the listener pauses. Running off the buffer leaves it false. */
  const listenerPausedRef = useRef(false);

  // Reset the page chrome when the book id changes. The playhead itself is
  // restored by the layout effect, which runs before this and before paint.
  useEffect(() => {
    setJob(peekJob<Job>(id));
    setTranscript(null);
    setTranscriptError(false);
    setShowTranscript(false);
    // Focus mode is a remembered preference, so a different book keeps it.
    waitingForNextRef.current = false;
    setPinnedStart(null);
    setStreamConn(null);
    setHeldStreamChar(null);
    setError(null);
    setAutoplayBlocked(false);
    processorInitialized.current = false;
  }, [id]);

  // Use ref for isDragging to avoid effect re-registration
  const isDraggingRef = useRef(false);
  useEffect(() => {
    isDraggingRef.current = isDragging;
  }, [isDragging]);

  const { initialize, resume, setSpeed, speed } = useAudioProcessor();

  /**
   * Live re-attach for the start recovery. `load()` destroys a live source, so
   * a stalled live start is released and attached again through
   * `syncLivePlayback` instead. Assigned below, once the page has a job.
   */
  const liveRecoveryRef = useRef<(audio: HTMLAudioElement) => boolean>(() => false);
  const liveAttachedCheck = useCallback(
    (audio: HTMLAudioElement) => liveSessionAttached(audio),
    []
  );
  const recoverLive = useCallback(
    (audio: HTMLAudioElement) => liveRecoveryRef.current(audio),
    []
  );

  // A failure notice is terminal for the start that produced it: drop the
  // load-time play-intent override so the transport falls back to the
  // element (paused) instead of showing Pause over stopped audio.
  // The one automatic start this page makes — a just-created book's first
  // audio — words its blocked rejection as a ready prompt with an
  // emphasized Play, instead of the generic retry line a tap produces.
  // Every other terminal outcome (started, or a real failure) clears the
  // blocked state: playback is flowing, or its own notice now applies.
  const onStartNotice = useCallback((message: string | null) => {
    if (message) setLiveSeekPlaying(null);
    if (autoplayStartInFlightRef.current && message === START_BLOCKED_NOTICE) {
      autoplayStartInFlightRef.current = false;
      setAutoplayBlocked(true);
      setNotice(AUTOPLAY_BLOCKED_NOTICE);
      return;
    }
    autoplayStartInFlightRef.current = false;
    setAutoplayBlocked(false);
    setNotice(message);
  }, []);

  const {
    start: startAudio,
    stop: stopAudio,
    settle: settleAudioStart,
    reset: resetAudioStart,
    markGesturePlay,
  } = useAudioStart({
      audioRef,
      playAfterLoadRef,
      pendingSeekRef: pendingChapterSeekRef,
      onNotice: onStartNotice,
      resume,
      liveAttached: liveAttachedCheck,
      recoverLive,
    });

  const openStreamUrl = useCallback((base: string) => {
    const conn = newStreamConn();
    setStreamConn(conn);
    return streamUrlWithConn(base, conn);
  }, []);

  const resumeEnabled =
    playbackAllowed(job?.status) && job?.job_kind !== "stream" && !forceStream;
  const playbackResume = usePlaybackResume(id, resumeEnabled);
  const spans = useMemo(
    () => withPinnedStart(sectionBookSpans(job?.segments ?? []), pinnedStart),
    [job?.segments, pinnedStart]
  );
  const spansRef = useRef<SectionSpan[]>([]);
  spansRef.current = spans;
  const [scrubBookTime, setScrubBookTime] = useState<number | null>(null);
  const captureRef = useRef<(reason: ResumeSaveReason) => void>(() => {});
  const markMovedRef = useRef<() => void>(() => {});
  markMovedRef.current = playbackResume.markMoved;
  const refreshResumeRef = useRef<() => Promise<void>>(async () => {});
  const livePlayheadRef = useRef<
    () => { positionSeconds: number; sectionIndex: number | null } | null
  >(() => null);
  const adoptResumeRef = useRef<(row: StoredResume) => void>(() => {});
  refreshResumeRef.current = () => playbackResume.refreshFromServer();
  playbackResume.bindHost({
    playing: () => Boolean(audioRef.current && !audioRef.current.paused),
    live: () => livePlayheadRef.current(),
    adopt: (row) => adoptResumeRef.current(row),
  });
  adoptResumeRef.current = (row) => {
    const audio = audioRef.current;
    const onSection = Boolean(audioUrlRef.current?.includes("/sections/"));
    let local = row.positionSeconds;
    let targetSection = row.sectionIndex;
    if (onSection && row.sectionIndex == null) {
      const place = placeOnTimeline({
        bookSeconds: row.positionSeconds,
        spans: spansRef.current,
      });
      if (place) {
        local = place.localSeconds;
        targetSection = place.sectionIndex;
      }
    }
    const fileMatches = !onSection || targetSection === segmentIndexRef.current;
    if (audio && audio.readyState >= 1 && fileMatches) {
      clearPendingSeekRef.current();
      audio.currentTime = local;
      setCurrentTime(local);
      confirmedPlayheadRef.current = local;
      if (local > 0.5) restoreLandedRef.current = true;
      return;
    }
    armPendingSeekRef.current({
      seconds: local,
      fraction: 0,
      bookSeconds: row.sectionIndex == null ? row.positionSeconds : null,
      sectionIndex: targetSection,
    });
  };
  /** A real playhead has been heard. A load that reports 0 is not one. */
  const restoreLandedRef = useRef(false);

  const armPlayback = (
    seeded: { url: string; segmentIndex: number | null; localSeconds: number; restart?: boolean } | null,
    status: string | null | undefined
  ) => {
    if (!seeded) return;
    const url = playbackUrlForStatus(status, seeded.url);
    if (!url) return;
    if (seeded.restart) {
      playbackResume.remember({ positionSeconds: 0, sectionIndex: null }, "seek");
    }
    if (seeded.localSeconds > 0.05) {
      const onSection = seeded.segmentIndex != null;
      const mapped = onSection
        ? bookTimeFromElement({
            mode: "section",
            elementSeconds: seeded.localSeconds,
            sectionIndex: seeded.segmentIndex,
            spans: spansRef.current,
          })
        : { seconds: seeded.localSeconds, absolute: true };
      armPendingSeekRef.current({
        seconds: seeded.localSeconds,
        fraction: 0,
        bookSeconds: mapped.absolute ? mapped.seconds : null,
        sectionIndex: seeded.segmentIndex,
      });
      playAfterLoadRef.current = false;
      setCurrentTime(seeded.localSeconds);
    }
    if (seeded.segmentIndex != null) setSegmentIndex(seeded.segmentIndex);
    setAudioUrl(url);
  };

  // Local resume runs before paint so a refresh does not flash 0:00.
  // The hook's layout effect has already filled savedRef. savedRef is a ref;
  // re-running when the callback identity changes would seek again after the
  // listener has already moved.
  useLayoutEffect(() => {
    restoreLandedRef.current = false;
    adoptedLiveRef.current = false;
    const cached = peekJob<Job>(id);
    if (liveSessionAttached(audioRef.current)) return;
    const seeded = playbackForResume(cached, playbackResume.savedRef.current, {
      forceStream,
      forceSegments,
    });
    if (!seeded) {
      clearPendingSeekRef.current();
      setCurrentTime(0);
      setSegmentIndex(0);
      setAudioUrl(null);
      // This page does not pause the shared element. A book whose status
      // forbids playback releases it (the effect below), and a book that is
      // merely not seeded yet has nothing of its own to stop.
      return;
    }
    // Returning to a book the shell still holds: the element is the truth.
    // The stored row is up to one save interval behind, and the page has just
    // remounted with nothing of its own, so seeking to that row would rewind a
    // listen that never stopped. A cache-busting `?r=n` on the element, and an
    // absolute attribute the browser stored for the same path, are still the
    // same file.
    const live = audioRef.current;
    const elementSrc = live?.getAttribute("src") ?? "";
    // Which part is the element holding? A part book's resume seed always
    // names part 0, but the shell may have advanced to a later part while no
    // page was mounted. Comparing only against the seed would call that a
    // different book and re-point the element at part 0, restarting the file.
    const heldPart = partIndexForSrc(
      (cached?.segments ?? []).map((segment) => ({
        index: segment.index,
        url: `/api/storage/${segment.path}`,
      })),
      elementSrc
    );
    const sameFile = samePlaybackSource(elementSrc, seeded.url) || heldPart != null;
    if (live && sameFile) {
      const at = Number.isFinite(live.currentTime) ? live.currentTime : 0;
      // A later part is a move the seed did not see, even when its clock is
      // still 0 because the shell just handed the file off.
      const differentPart = heldPart != null && heldPart !== seeded.segmentIndex;
      // Playing, or already past the start: do not apply the stored row.
      // Paused on this same file at the start still takes the resume seek,
      // and it keeps the element's own URL so a `?r=` is not stripped.
      const trustLive = elementIsPlaying(live) || at > 0.5 || differentPart;
      setSegmentIndex(heldPart ?? seeded.segmentIndex ?? 0);
      seenAudioUrlRef.current = elementSrc;
      setAudioUrl(elementSrc);
      if (Number.isFinite(live.duration) && live.duration > 0) setDuration(live.duration);
      if (trustLive) {
        adoptedLiveRef.current = true;
        clearPendingSeekRef.current();
        setCurrentTime(at);
        confirmedPlayheadRef.current = at;
        if (at > 0.5) restoreLandedRef.current = true;
        return;
      }
      if (seeded.restart) {
        playbackResume.remember({ positionSeconds: 0, sectionIndex: null }, "seek");
      }
      if (seeded.localSeconds > 0.05) {
        const onSection = seeded.segmentIndex != null;
        const mapped = onSection
          ? bookTimeFromElement({
              mode: "section",
              elementSeconds: seeded.localSeconds,
              sectionIndex: seeded.segmentIndex,
              spans: spansRef.current,
            })
          : { seconds: seeded.localSeconds, absolute: true as const };
        armPendingSeekRef.current({
          seconds: seeded.localSeconds,
          fraction: 0,
          bookSeconds: mapped.absolute ? mapped.seconds : null,
          sectionIndex: seeded.segmentIndex,
        });
        playAfterLoadRef.current = false;
        setCurrentTime(seeded.localSeconds);
      } else {
        clearPendingSeekRef.current();
        setCurrentTime(at);
      }
      return;
    }
    armPlayback(seeded, cached?.status);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, forceStream, forceSegments]);

  // Fetch job data via REST API. A library row already on screen starts
  // its file now; the detail request fills chapters in behind it. A network
  // or server failure keeps that row and says so. 401, 403, and 404 clear
  // it: the book is gone, and a seeded file with no explanation is worse.
  // The server copy is applied once per book. An explicit seek is kept.
  // Play before the row arrives still takes a newer server time.
  useEffect(() => {
    let stopped = false;
    async function fetchJob() {
      try {
        const response = await fetch(`/api/jobs/${id}`);
        if (!response.ok) {
          if (!stopped) playbackResume.noteServerFailed();
          if (detailFailureIsFinal(response.status)) {
            forgetJob(id);
            if (stopped) return;
            setJob(null);
            setAudioUrl(null);
            setError("Couldn't load this audiobook.");
            return;
          }
          throw new Error(String(response.status));
        }
        const data = await response.json();
        const j = data.job as Job;
        rememberJobDetail(id, { job: j });
        if (stopped) return;
        setJob(j);
        if (!playbackAllowed(j.status)) {
          setAudioUrl(null);
          return;
        }

        const isStream = forceStream || j.job_kind === "stream";
        if (isStream) {
          setAudioUrl(openStreamUrl(j.stream_url || `/api/jobs/${id}/stream`));
          return;
        }

        const remote =
          typeof j.resume_position_seconds === "number"
            ? {
                positionSeconds: j.resume_position_seconds,
                sectionIndex: j.resume_section_index ?? null,
                updatedAt: j.resume_updated_at ?? 0,
              }
            : null;
        const localUpdated = playbackResume.savedRef.current?.updatedAt ?? null;
        const explicit = playbackResume.movedRef.current;
        const chosen = playbackResume.noteServer(remote);
        try {
        const next = playbackForResume(j, chosen, { forceStream, forceSegments });
        if (liveSessionAttached(audioRef.current)) return;
        if (!next) return;
        // The shell was already on this book. A newer server row must not
        // rewind or re-point an element the listener is hearing.
        if (adoptedLiveRef.current) return;
        if (!audioUrlRef.current) {
          armPlayback(next, j.status);
          return;
        }
        const audio = audioRef.current;
        const sameFile =
          audioUrlRef.current != null &&
          audioUrlRef.current.split("?")[0] === next.url.split("?")[0];
        const elementOnSection = Boolean(audioUrlRef.current?.includes("/sections/"));
        const elementMapped = bookTimeFromElement({
          mode: elementOnSection ? "section" : "full",
          elementSeconds: audio?.currentTime ?? 0,
          sectionIndex: elementOnSection ? segmentIndexRef.current : null,
          spans: spansRef.current,
        });
        const targetMapped =
          next.segmentIndex == null
            ? { seconds: next.localSeconds, absolute: true }
            : bookTimeFromElement({
                mode: "section",
                elementSeconds: next.localSeconds,
                sectionIndex: next.segmentIndex,
                spans: spansRef.current,
              });
        const comparable = sameFile || (elementMapped.absolute && targetMapped.absolute);
        const elementSeconds = sameFile
          ? (audio?.currentTime ?? 0)
          : comparable
            ? elementMapped.seconds
            : 0;
        const targetSeconds = sameFile
          ? next.localSeconds
          : comparable
            ? targetMapped.seconds
            : next.localSeconds;
        const wasPlaying = Boolean(audio && !audio.paused);
        const serverNewer =
          remote != null && (localUpdated == null || remote.updatedAt > localUpdated);
        if (
          !shouldApplyDetailSeek({
            explicitSeek: explicit,
            playing: wasPlaying,
            elementSeconds,
            targetSeconds,
            serverNewer,
          })
        ) {
          return;
        }
        if (sameFile) {
          if (audio && audio.readyState >= 1) {
            clearPendingSeekRef.current();
            lastRequestedSeekRef.current = next.localSeconds;
            audio.currentTime = next.localSeconds;
            setCurrentTime(next.localSeconds);
            confirmedPlayheadRef.current = next.localSeconds;
            if (next.localSeconds > 0.5) restoreLandedRef.current = true;
            if (wasPlaying && audio.paused) void audio.play().catch(() => {});
          } else {
            armPendingSeekRef.current({
              seconds: next.localSeconds,
              fraction: 0,
              bookSeconds: targetMapped.absolute ? targetMapped.seconds : null,
              sectionIndex: next.segmentIndex,
            });
            playAfterLoadRef.current = wasPlaying;
            setCurrentTime(next.localSeconds);
          }
          return;
        }
        if (wasPlaying) playAfterLoadRef.current = true;
        armPlayback(next, j.status);
        } finally {
          playbackResume.releaseUnrestored();
        }
      } catch (err) {
        if (stopped) return;
        playbackResume.noteServerFailed();
        console.error("Failed to fetch job:", err);
        if (!peekJob(id)) setError("Couldn't load this audiobook.");
        else setNotice("Couldn't load this audiobook.");
      }
    }

    void fetchJob();
    return () => { stopped = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, forceStream, forceSegments, openStreamUrl]);

  useEffect(() => { audioUrlRef.current = audioUrl; }, [audioUrl]);

  // Polling for updates (adaptive, see below) - only re-render if data actually changed
  const jobRef = useRef<Job | null>(null);
  useEffect(() => { jobRef.current = job; }, [job]);
  const pinSection = (index: number, start: number) => {
    if (!Number.isInteger(index) || index < 0 || !Number.isFinite(start)) return;
    const pin = { index, start: Math.max(0, start) };
    spansRef.current = withPinnedStart(sectionBookSpans(jobRef.current?.segments ?? []), pin);
    setPinnedStart(pin);
  };
  const readSnapshot = (reason: ResumeSaveReason) => {
    const audio = audioRef.current;
    if (liveSeekInFlightRef.current || pendingChapterSeekRef.current?.persistOnLand) return null;
    const onSection =
      Boolean(audioUrlRef.current?.includes("/sections/")) && !liveSessionAttached(audio);
    const sectionIndex = onSection ? segmentIndexRef.current : null;
    const pending = pendingChapterSeekRef.current;
    const current = jobRef.current;
    const rawTime = audio && Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    const currentTime = onSection
      ? sectionFileSeconds({
          elementSeconds: rawTime,
          elementDuration: audio && Number.isFinite(audio.duration) ? audio.duration : 0,
          ended: Boolean(audio?.ended),
        })
      : rawTime;
    return snapshotForPersist({
      reason,
      currentTime,
      readyState: audio?.readyState ?? 0,
      ended: Boolean(audio?.ended),
      pendingActive: pending != null,
      pendingBookSeconds:
        typeof pending?.bookSeconds === "number" ? pending.bookSeconds : null,
      restoreLanded: restoreLandedRef.current,
      droppedSeek: droppedSeekHoldRef.current,
      confirmedSeconds: confirmedPlayheadRef.current,
      confirmedBookSeconds: confirmedPlayheadRef.current,
      onSection,
      sectionIndex,
      spans: spansRef.current,
      complete: current?.status === "ready",
      durationSeconds:
        typeof current?.duration_seconds === "number" ? current.duration_seconds : null,
      hasNextSection:
        onSection &&
        nextIndexAfter(current?.segments, segmentIndexRef.current, current?.status) != null,
    });
  };
  livePlayheadRef.current = () => readSnapshot("tick");
  captureRef.current = (reason) => {
    if (!resumeEnabled) return;
    const stored = readSnapshot(reason);
    if (!stored) return;
    playbackResume.remember(stored, reason);
  };
  const rememberBookRef = useRef<
    (bookSeconds: number, reason: ResumeSaveReason, sectionIndex: number | null) => void
  >(() => {});
  rememberBookRef.current = (bookSeconds, reason, sectionIndex) => {
    if (!resumeEnabled) return;
    const current = jobRef.current;
    const stored = positionToPersist({
      bookSeconds,
      durationSeconds:
        typeof current?.duration_seconds === "number" ? current.duration_seconds : null,
      complete: current?.status === "ready",
      ended: false,
    });
    if (bookSeconds > 0.5) restoreLandedRef.current = true;
    confirmedPlayheadRef.current = bookSeconds;
    droppedSeekHoldRef.current = false;
    const index = stored.finished ? null : sectionIndex;
    let positionSeconds = stored.positionSeconds;
    if (index != null) {
      const span = spansRef.current.find((item) => item.index === index);
      const local = span ? bookSeconds - span.startSeconds : 0;
      positionSeconds = Math.max(0, local);
    }
    playbackResume.remember({ positionSeconds, sectionIndex: index }, reason);
  };

  useEffect(() => {
    if (!resumeEnabled) return;
    let timer: number | null = null;
    const stopTimer = () => {
      if (timer != null) window.clearTimeout(timer);
      timer = null;
    };
    const tickAllowed = () => {
      const audio = audioRef.current;
      return resumeTickAllowed({
        playing: Boolean(audio && !audio.paused),
        hidden: document.visibilityState === "hidden",
      });
    };
    // A timeout chain, not an interval: each tick is armed only after the
    // previous attempt ran, so its elapsed time since the last write is
    // the full save interval instead of depending on timer phase jitter
    // landing either side of the gate (which doubled the cadence to ~10s).
    const armTick = () => {
      stopTimer();
      if (!tickAllowed()) return;
      timer = window.setTimeout(() => {
        timer = null;
        captureRef.current("tick");
        armTick();
      }, RESUME_SAVE_INTERVAL_MS);
    };
    const sync = () => {
      stopTimer();
      armTick();
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        captureRef.current("hide");
        sync();
        return;
      }
      void refreshResumeRef.current().finally(sync);
    };
    const hide = () => captureRef.current("hide");
    const audio = audioRef.current;
    sync();
    audio?.addEventListener("play", sync);
    audio?.addEventListener("pause", sync);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", hide);
    window.addEventListener("beforeunload", hide);
    return () => {
      stopTimer();
      audio?.removeEventListener("play", sync);
      audio?.removeEventListener("pause", sync);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("beforeunload", hide);
    };
  }, [resumeEnabled, id, audioUrl, audioRef]);
  useEffect(() => { segmentIndexRef.current = segmentIndex; }, [segmentIndex]);

  const jobStatus = job?.status;
  const jobKind = job?.job_kind;
  useEffect(() => {
    if (playbackAllowed(jobStatus)) return;
    if (jobStatus !== "failed") return;
    // A failed book never becomes playable, so its automatic start dies here.
    autoplayRef.current.pending = false;
    autoplayStartInFlightRef.current = false;
    if (audioUrl != null) setAudioUrl(null);
  }, [jobStatus, audioUrl]);
  // Opening a file that just became ready uses the same resume seed.
  useEffect(() => {
    if (!jobStatus) return;
    const isStream = forceStream || jobKind === "stream";
    // Section playback can be ready while the complete download is still being prepared.
    const finished =
      jobStatus === "ready" && !job?.download_preparing &&
      (forceSegments || Boolean(job?.audio_url));
    if (
      !isStream &&
      (jobStatus === "failed" || jobStatus === "cancelled" || finished)
    ) {
      return;
    }

    // Each poll is a Vercel invocation. A live stream only needs its budget
    // now and then; a generating book stays brisk until the first audio is
    // playable, then backs off while nothing changes. A hidden tab does not
    // poll unless audio is playing or the next section has not arrived yet,
    // and it polls on return.
    let delay = isStream ? STREAM_POLL_MS : JOB_POLL_FIRST_AUDIO_MS;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    let pollFailed = false;

    const schedule = () => {
      if (stopped) return;
      if (timer) clearTimeout(timer);
      const fastStream =
        streamFastPollRef.current && streamIdlePollsRef.current < STREAM_SYNC_IDLE_POLLS;
      timer = setTimeout(tick, isStream ? (fastStream ? STREAM_SYNC_POLL_MS : STREAM_POLL_MS) : delay);
    };

    const tick = async () => {
      if (stopped) return;
      try {
      const media = audioRef.current;
      if (
        typeof document !== "undefined" &&
        !shouldPollJob({
          visibility: document.visibilityState === "hidden" ? "hidden" : "visible",
          playing: Boolean(media && !media.paused && !media.ended),
          waitingForNext: waitingForNextRef.current,
        })
      ) {
        return;
      }
      pollFailed = false;
      const changed = await poll();
      if (isStream) {
        streamIdlePollsRef.current = changed ? 0 : streamIdlePollsRef.current + 1;
      } else {
        const atEnd =
          Boolean(media && media.duration > 0 && media.currentTime >= media.duration - 1.5) &&
          Boolean(audioUrlRef.current) &&
          !audioUrlRef.current!.includes("/sections/") &&
          jobRef.current?.status !== "ready";
        delay = nextJobPollDelay({
          delay,
          changed,
          failed: pollFailed,
          hasPlayableAudio: hasPlayableAudio(jobRef.current),
          waitingAtGap: waitingForNextRef.current || atEnd,
          urgent:
            generationStatus({
              status: jobRef.current?.status ?? "processing",
              currentSection: jobRef.current?.current_section,
              totalSections: jobRef.current?.total_sections,
              segments: jobRef.current?.segments,
              waitingForText: jobRef.current?.waiting_for_text,
            }).phase === "finishing",
        });
      }
      } finally {
        if (!stopped) schedule();
      }
    };

    const onVisible = () => {
      if (document.visibilityState === "visible") {
        delay = isStream
          ? STREAM_POLL_MS
          : hasPlayableAudio(jobRef.current)
            ? JOB_POLL_MIN_MS
            : JOB_POLL_FIRST_AUDIO_MS;
        void tick();
      }
    };

    /** One poll. Returns whether the job changed. */
    const poll = async (): Promise<boolean> => {
      let changed = false;
      try {
        const response = await fetch(`/api/jobs/${id}`, {
          cache: "no-store",
          signal: AbortSignal.timeout(12_000),
        });
        if (!response.ok) {
          pollFailed = true;
          return false;
        }
        const data = await response.json();
        if (stopped) return false;
        const prev = jobRef.current;
        const next = data.job as Job;
        if (!acceptJobPoll(prev?.status, next.status)) return false;

        if (!prev ||
            prev.status !== next.status ||
            prev.progress !== next.progress ||
            prev.current_section !== next.current_section ||
            prev.total_sections !== next.total_sections ||
            prev.audio_url !== next.audio_url ||
            prev.download_preparing !== next.download_preparing ||
            prev.generation_started_at !== next.generation_started_at ||
            prev.first_section_at !== next.first_section_at ||
            prev.last_section_at !== next.last_section_at ||
            prev.error_message !== next.error_message ||
            prev.duration_seconds !== next.duration_seconds ||
            prev.waiting_for_text !== next.waiting_for_text ||
            prev.stream_chars_used !== next.stream_chars_used ||
            prev.stream_max_chars !== next.stream_max_chars ||
            prev.stream_cursor !== next.stream_cursor ||
            // The display string, not the raw seconds: eta_seconds ticks on
            // every poll and would pin the Vercel poll backoff at its minimum.
            prev.eta_label !== next.eta_label ||
            prev.eta_state !== next.eta_state ||
            JSON.stringify(prev.stream_timeline) !== JSON.stringify(next.stream_timeline) ||
            JSON.stringify(prev.segments) !== JSON.stringify(next.segments) ||
            JSON.stringify(prev.chapters) !== JSON.stringify(next.chapters)) {
          changed = true;
          // Keep the ref current before the render effect runs: the delay
          // decision below reads it right after this poll returns.
          jobRef.current = next;
          setJob(next);
        }

        if (isStream) {
          const used = next.stream_chars_used ?? 0;
          const max = next.stream_max_chars ?? 0;
          if (max > 0 && used >= max) {
            setStreamEnded(true);
          }
          return changed;
        }

        if (!playbackAllowed(next.status)) {
          if (audioUrlRef.current) setAudioUrl(null);
          return changed;
        }

        if (!audioUrlRef.current && !liveSessionAttached(audioRef.current)) {
          const seeded = playbackForResume(next, playbackResume.savedRef.current, {
            forceStream,
            forceSegments,
          });
          armPlayback(seeded, next.status);
        }
      } catch {
        pollFailed = true;
      }
      return changed;
    };

    schedule();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, jobStatus, jobKind, job?.audio_url, job?.download_preparing, forceStream, forceSegments]);

  useEffect(() => {
    if (forceStream || forceSegments || jobStatus !== "ready" ||
        jobKind === "stream" || !job?.audio_url || !audioUrl) return;
    if (liveSessionAttached(audioRef.current)) return;
    // Keep the section chosen by a live seek through metadata and job polls.
    if (samePlaybackSource(seekSectionFallbackRef.current, audioUrl)) return;
    seekSectionFallbackRef.current = null;
    const fullUrl = versionedAudioUrl(job.audio_url, job.updated_at);
    if (!fullUrl) return;
    const playingNow = audioRef.current;
    const snapshot = readySnapshotHandoff({
      status: jobStatus,
      src: audioUrl,
      fullUrl,
      currentTime: playingNow?.currentTime ?? 0,
      playing: Boolean(playingNow && (!playingNow.paused || playingNow.ended)),
    });
    if (snapshot.action === "handoff") {
      armPendingSeekRef.current({
        seconds: snapshot.at,
        fraction: 0,
        bookSeconds: snapshot.at,
        source: snapshot.url,
      });
      playAfterLoadRef.current = snapshot.play;
      waitingForNextRef.current = false;
      setCurrentTime(snapshot.at);
      setAudioUrl(snapshot.url);
      return;
    }
    if (!audioUrl.includes("/sections/")) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    const handoff = async () => {
      try {
        const doc = await transcriptResource.load(revision);
        if (stopped) return;
        const audio = audioRef.current;
        const seconds = sectionHandoffSeconds(doc, segmentIndexRef.current,
          audio?.currentTime ?? 0, audio?.duration ?? 0);
        if (seconds == null) {
          transcriptResource.invalidate(revision);
          throw new Error("Section timing unavailable");
        }
        armPendingSeekRef.current({ seconds, fraction: 0, bookSeconds: seconds, source: fullUrl });
        playAfterLoadRef.current = Boolean(audio && (!audio.paused || waitingForNextRef.current));
        waitingForNextRef.current = false;
        setCurrentTime(seconds);
        setAudioUrl(fullUrl);
      } catch {
        if (stopped) return;
        if (++attempts < 3) timer = setTimeout(handoff, attempts * 2000);
        else {
          const fallbackFrac = (job.total_sections ?? 0) > 0 ? segmentIndexRef.current / job.total_sections : 0;
          const fullDuration = jobRef.current?.duration_seconds;
          const fallbackBookSeconds =
            typeof fullDuration === "number" && fullDuration > 0
              ? fallbackFrac * fullDuration
              : null;
          armPendingSeekRef.current({
            seconds: null,
            fraction: fallbackFrac,
            bookSeconds: fallbackBookSeconds,
            source: fullUrl,
          });
          playAfterLoadRef.current = Boolean(audioRef.current && (!audioRef.current.paused || waitingForNextRef.current));
          waitingForNextRef.current = false;
          if (fallbackBookSeconds != null) setCurrentTime(fallbackBookSeconds);
          setAudioUrl(fullUrl);
        }
      }
    };
    void handoff();
    return () => { stopped = true; if (timer) clearTimeout(timer); };
  }, [forceStream, forceSegments, jobStatus, jobKind, job?.audio_url, audioUrl, revision, transcriptResource]);

  // A ready book's download_url is minted once per fetch. Polling stops when
  // the book is ready, so a tab left open would hand out a dead signature.
  // Refresh on return and every half hour; the click itself cannot wait.
  useEffect(() => {
    if (jobStatus !== "ready") return;
    let stopped = false;
    const pull = async () => {
      if (stopped || document.visibilityState === "hidden") return;
      try {
        const response = await fetch(`/api/jobs/${id}`);
        if (!response.ok) return;
        const data = await response.json();
        const url = data.job?.download_url as string | undefined;
        if (!url) return;
        setJob((prev) =>
          prev && prev.download_url !== url ? { ...prev, download_url: url } : prev
        );
      } catch {
        /* the next tap can try again */
      }
    };
    const timer = setInterval(() => void pull(), DOWNLOAD_URL_REFRESH_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void pull();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [id, jobStatus]);

  useEffect(() => {
    if (!playbackAllowed(job?.status)) return;
    if (!waitingForNextRef.current || !job?.segments) return;
    const step = advanceAfterSection({
      segments: job.segments,
      from: segmentIndex,
      status: job.status,
    });
    if (step.action !== "play") return;
    waitingForNextRef.current = false;
    setSegmentIndex(step.index);
    playAfterLoadRef.current = true;
    setAudioUrl(withPlaybackGrant(`/api/storage/${step.path}`, job.playback_grant));
  }, [job, segmentIndex]);

  const handleSpawnTakehome = async () => {
    if (!identity?.signedIn) {
      router.push(
        `/sign-in?next=${encodeURIComponent(`/dashboard/player/${id}`)}`
      );
      return;
    }
    setSpawningTakehome(true);
    try {
      const res = await fetch(`/api/jobs/${id}/takehome`, { method: "POST" });
      const data = await res.json();
      if (res.status === 401 || data.code === "SIGN_IN_REQUIRED") {
        router.push(
          `/sign-in?next=${encodeURIComponent(`/dashboard/player/${id}`)}`
        );
        return;
      }
      if (!res.ok) throw new Error(data.error || "Failed");
      setNotice(null);
      invalidateScreen(SCREEN_JOBS);
      // Stay with the new take-home job so progress is visible immediately.
      router.push(`/dashboard/player/${data.jobId}`);
    } catch (e: unknown) {
      setNotice(userFriendlyError(e instanceof Error ? e.message : "Failed"));
    } finally {
      setSpawningTakehome(false);
    }
  };

  // Initialize audio processor when audio element is ready. The element
  // belongs to the root-layout shell and outlives this page.
  useEffect(() => {
    if (audioRef.current && audioUrl && !processorInitialized.current) {
      initialize(audioRef.current);
      processorInitialized.current = true;
    }
  }, [audioUrl, initialize, audioRef]);

  /**
   * Point the shell's one element at this book's source. Assigning the same
   * URL again is a no-op, so a re-render never restarts the audio. The
   * shell releases it only for an explicit close or a book that may not play.
   */
  useEffect(() => {
    if (!audioUrl) return;
    setSource(audioUrl, id);
  }, [audioUrl, id, setSource]);

  /**
   * A book that lost the right to play (failed or cancelled) gives up the
   * source. A pause is not a reason: the platform notification outlives one.
   */
  useEffect(() => {
    if (!job) return;
    if (playbackAllowed(job.status)) return;
    releaseForJob(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job?.status, id, releaseForJob]);

  // Leaving a book that is still playing keeps the source in the shell; the
  // mini player is what the listener sees. Leaving while paused also keeps
  // it, so a long lock-screen resume still has a source to re-acquire.

  useEffect(() => {
    storageReloadRef.current = 0;
    lastRequestedSeekRef.current = null;
    // A new source is a new start request: its own recovery and watchdog.
    resetAudioStart();
    // The previous source's start was superseded (its rejection, when it
    // comes, is an interruption the hook reports nowhere), so a later
    // blocked rejection must not borrow the autoplay wording.
    autoplayStartInFlightRef.current = false;
    if (seenAudioUrlRef.current === audioUrl) return;
    seenAudioUrlRef.current = audioUrl;
    // The element clock restarted. A timer armed on the previous file must
    // not expire this one while it is still HAVE_NOTHING. A resume that is
    // still waiting for metadata keeps its book time, so a pause at 0:00
    // of the part cannot replace the saved position.
    const pendingBook = pendingChapterSeekRef.current?.bookSeconds;
    confirmedPlayheadRef.current =
      typeof pendingBook === "number" && pendingBook > 0.05 ? pendingBook : null;
    const audio = audioRef.current;
    if (pendingChapterSeekRef.current && (!audio || audio.readyState < 1)) {
      if (pendingSeekTimerRef.current != null) {
        window.clearTimeout(pendingSeekTimerRef.current);
        pendingSeekTimerRef.current = null;
      }
    }
  }, [audioUrl, resetAudioStart, audioRef]);

  // Re-apply the remembered rate whenever the element or the choice
  // changes. The rate comes from the shared preference store, so it survives
  // a reload and is the same in the mini player. Pitch correction is asked
  // for explicitly: browsers default it on today, but the narration voice is
  // the product, and a rate that shifts pitch would change the narrator
  // rather than the tempo.
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    assignPlaybackRate(audio, speed);
  }, [speed, audioUrl, audioRef]);

  // Audio event listeners
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;

    const effectiveDuration = (raw: number): number => {
      const fallback = jobRef.current?.duration_seconds ?? null;
      // A demuxer that latched onto a short header reports a fraction of the
      // book. The measured length is right; a sections file is not.
      const truncated =
        fallback != null &&
        fallback > 0 &&
        Number.isFinite(raw) &&
        raw > 0 &&
        raw < fallback * 0.5 &&
        !audioUrlRef.current?.includes("/sections/");
      return seekableDuration(truncated ? fallback : raw, fallback);
    };
    const applyDuration = (raw: number) => {
      setDuration(effectiveDuration(raw));
    };
    const onTimeUpdate = () => {
      if (liveSeekInFlightRef.current || pendingChapterSeekRef.current?.persistOnLand) return;
      const back = restoreLiveEdge(edgeHoldRef.current, audio.currentTime);
      if (back != null) {
        // One correction. Assigning currentTime can fire this listener again,
        // and a seek the element will not take must not spin.
        edgeHoldRef.current = null;
        try {
          audio.currentTime = back;
        } catch {
          /* the playhead stays where the element left it */
        }
        if (!isDraggingRef.current) setCurrentTime(back);
        return;
      }
      if (audio.currentTime > 0.5) {
        restoreLandedRef.current = true;
        const sought = lastRequestedSeekRef.current;
        const seekPending = sought != null && Math.abs(audio.currentTime - sought) > 1.5;
        if (!droppedSeekHoldRef.current && !seekPending) {
          const onSection =
            Boolean(audioUrlRef.current?.includes("/sections/")) && !liveSessionAttached(audio);
          const next = bookTimeFromElement({
            mode: onSection ? "section" : "full",
            elementSeconds: audio.currentTime,
            sectionIndex: onSection ? segmentIndexRef.current : null,
            spans: spansRef.current,
          }).seconds;
          const prev = confirmedPlayheadRef.current;
          if (prev == null || next + 1.5 >= prev) confirmedPlayheadRef.current = next;
        }
      }
      if (!isDraggingRef.current) {
        setCurrentTime(audio.currentTime);
        if (liveSessionAttached(audio)) applyDuration(mediaSeconds());
      }
      // The requested seek landed once playback has moved on from it.
      if (
        lastRequestedSeekRef.current != null &&
        Math.abs(audio.currentTime - lastRequestedSeekRef.current) > 1.5
      ) {
        lastRequestedSeekRef.current = null;
      }
      if (storageReloadRef.current > 0 && audio.currentTime > 1) {
        storageReloadRef.current = 0;
      }
    };
    const consumePending = () => {
      const pending = pendingChapterSeekRef.current;
      if (!pending || (pending.source && !samePlaybackSource(audio.getAttribute("src"), pending.source))) return;
      const live = liveSessionAttached(audio);
      // A seek armed for a section file carries section-local seconds. If
      // the live session replaced that file before its metadata landed
      // (a reload resume racing the attach), applying the local offset to
      // the blob element would land at that offset on the book clock —
      // e.g. 9s into the book instead of 99s. The live session positions
      // itself from the saved book time instead; leave the pending seek
      // for the section file if the attach falls back to it.
      if (live && pending.sectionIndex != null) return;
      const elementDuration = live
        ? playbackMediaSeconds(audio)
        : Number.isFinite(audio.duration) && audio.duration > 0
          ? audio.duration
          : 0;
      const total = live ? elementDuration : effectiveDuration(audio.duration);
      if (!(total > 0 || pending.seconds != null)) return;
      const raw = pending.charIndex != null && pending.document
        ? sectionSeekSeconds(pending.document, pending.charIndex, total) ?? 0
        : pending.seconds ?? pending.fraction * total;
      // A growing Media Source reports the buffered length as duration.
      // Clamping a later resume onto the first segment would drop it.
      if (live && raw > 0.05 && seekTargetIfCovered(raw, elementDuration) == null) return;
      const seconds =
        total > 0 ? Math.min(raw, Math.max(0, total - 0.05)) : raw;
      // Duration can be known at loadedmetadata while the seekable range
      // still ends at 0. Assigning currentTime then is ignored and the part
      // stays at 0:00. A missing range (tests, or a file that has not
      // reported one) keeps the old attempt. canplay retries a real range.
      const ranges = audio.seekable;
      if (raw > 0.05 && ranges && ranges.length > 0) {
        let covers = false;
        for (let i = 0; i < ranges.length; i += 1) {
          if (seconds >= ranges.start(i) - 0.05 && seconds <= ranges.end(i) + 0.05) {
            covers = true;
            break;
          }
        }
        if (!covers) return;
      }
      const at = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
      if (Math.abs(at - seconds) > 0.5) {
        try {
          audio.currentTime = seconds;
        } catch {
          return;
        }
        const landed = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
        if (Math.abs(landed - seconds) > 0.5) return;
      }
      clearPendingSeekRef.current();
      lastRequestedSeekRef.current = seconds;
      setCurrentTime(seconds);
      const book =
        typeof pending.bookSeconds === "number" && Number.isFinite(pending.bookSeconds)
          ? pending.bookSeconds
          : seconds;
      confirmedPlayheadRef.current = book;
      if (seconds > 0.5 || book > 0.5) restoreLandedRef.current = true;
      // The seek landed: the transport reads the element again instead of
      // the intent recorded while it was loading.
      setLiveSeekPlaying(null);
      if (pending.persistOnLand) {
        const section = spansRef.current.find((span) => span.index === pending.sectionIndex);
        rememberBookRef.current((section?.startSeconds ?? 0) + audio.currentTime, "seek", pending.sectionIndex ?? null);
      }
    };
    const mediaSeconds = () =>
      liveSessionAttached(audio) ? playbackMediaSeconds(audio) : audio.duration;
    const onDurationChange = () => {
      applyDuration(mediaSeconds());
      consumePending();
      ensurePendingExpiryRef.current();
    };
    const clearNoticeIfHealthy = () => {
      if (!audio.error) setNotice(null);
    };
    const onLoadedMetadata = () => {
      clearNoticeIfHealthy();
      applyDuration(mediaSeconds());
      consumePending();
      ensurePendingExpiryRef.current();
    };
    const onCanPlay = () => {
      clearNoticeIfHealthy();
      consumePending();
      ensurePendingExpiryRef.current();
      const mayStart = !pendingChapterSeekRef.current?.persistOnLand;
      // A just-created book's one automatic start. Arming playAfterLoad at
      // consume time makes the branch below fire it; the second branch is
      // the same start for the case a seed or a handoff overwrote that
      // flag before the first canplay. Either way it fires once, only
      // while this book is the pending one and the listener has not
      // paused, and only on a paused element: an element already playing
      // was started by a tap (or the live session kept it), so the tap's
      // own outcome — never the autoplay wording — must report it.
      const autoplay = autoplayRef.current;
      const wantsAutoplay =
        mayStart &&
        autoplay.jobId === id &&
        autoplay.pending &&
        !autoplay.attempted &&
        !listenerPausedRef.current;
      if (playAfterLoadRef.current && mayStart) {
        playAfterLoadRef.current = false;
        if (wantsAutoplay) {
          autoplay.pending = false;
          autoplay.attempted = true;
          if (audio.paused) autoplayStartInFlightRef.current = true;
        }
        // Same guarded start as the transport: this is the reload path, and a
        // second failure here must not leave the button dead either.
        startAudio(audio);
        return;
      }
      if (!wantsAutoplay) return;
      autoplay.pending = false;
      autoplay.attempted = true;
      if (!audio.paused) return;
      autoplayStartInFlightRef.current = true;
      startAudio(audio);
    };
    const onEnded = () => {
      if (liveSeekInFlightRef.current || pendingChapterSeekRef.current?.persistOnLand) return;
      const isStream = forceStream || jobRef.current?.job_kind === "stream";
      if (isStream) {
        const j = jobRef.current;
        const used = j?.stream_chars_used ?? 0;
        const max = j?.stream_max_chars ?? 0;
        if (max > 0 && used >= max) {
          setStreamEnded(true);
        } else if (j?.status === "queued" || j?.status === "ready") {
          setHeldStreamChar(streamCharRef.current);
          const nextUrl = openStreamUrl(`/api/jobs/${id}/stream`);
          playAfterLoadRef.current = true;
          setAudioUrl(nextUrl);
        }
        return;
      }
      if (liveSessionAttached(audio)) {
        extendLivePlayback(audio);
        return;
      }
      if (
        audioUrlRef.current?.includes("/sections/") &&
        jobRef.current?.segments?.length
      ) {
        const current = segmentIndexRef.current;
        const span = spansRef.current.find((item) => item.index === current);
        const local = sectionFileSeconds({
          elementSeconds: Number.isFinite(audio.currentTime) ? audio.currentTime : 0,
          elementDuration: Number.isFinite(audio.duration) ? audio.duration : 0,
          ended: true,
        });
        const bookEnd = (span?.startSeconds ?? 0) + local;
        const status = jobRef.current.status;
        const generating =
          status === "processing" || status === "queued" || status === "waiting";
        const followSection = (depart: boolean) => {
          const step = advanceAfterSection({
            segments: jobRef.current?.segments ?? [],
            from: current,
            status: jobRef.current?.status,
          });
          // A finished book keeps the section the listener is on. A book
          // that is still being written does not: the next poll joins the stream.
          if (depart) releaseLiveSession(audio, bookEnd);
          if (step.action === "play") {
            waitingForNextRef.current = false;
            pinSection(step.index, bookEnd);
            rememberBookRef.current(bookEnd, "track", step.index);
            armPendingSeekRef.current({
              seconds: 0,
              fraction: 0,
              bookSeconds: bookEnd,
              sectionIndex: step.index,
            });
            setSegmentIndex(step.index);
            setCurrentTime(0);
            playAfterLoadRef.current = true;
            setAudioUrl(withPlaybackGrant(`/api/storage/${step.path}`, jobRef.current?.playback_grant));
          } else if (step.action === "wait") {
            waitingForNextRef.current = true;
            rememberBookRef.current(bookEnd, "track", current);
            setCurrentTime(local);
          } else {
            rememberBookRef.current(bookEnd, "track", current);
          }
        };
        if (
          generating &&
          !forceSegments &&
          shouldFetchLivePlaylist({
            section0Ready: sectionZeroReady(jobRef.current),
            attached: liveSessionAttached(audio),
          })
        ) {
          void syncLivePlayback({
            audio,
            playlistUrl: `/api/storage/audiobooks/${id}/live.m3u8`,
            jobId: id,
            resumeAt: bookEnd,
            play: true,
            listenerPaused: false,
          })
            .then((result) => {
              if (result.attached && result.url) {
                if (audioUrlRef.current !== result.url) setAudioUrl(result.url);
                return;
              }
              followSection(false);
            })
            .catch(() => followSection(false));
          return;
        }
        followSection(true);
      } else {
        captureRef.current("track");
        const endedAt =
          Number.isFinite(audio.currentTime) && audio.currentTime > 0
            ? audio.currentTime
            : audio.duration;
        const step = continuePastPublishedPrefix({
          src: audioUrlRef.current,
          endedAt,
          spans: spansRef.current,
          segments: jobRef.current?.segments,
          status: jobRef.current?.status,
        });
        if (step.action === "play") {
          waitingForNextRef.current = false;
          const span = spansRef.current.find((item) => item.index === step.index);
          armPendingSeekRef.current({
            seconds: step.localSeconds,
            fraction: 0,
            bookSeconds: span ? span.startSeconds + step.localSeconds : null,
            sectionIndex: step.index,
          });
          setSegmentIndex(step.index);
          playAfterLoadRef.current = true;
          setAudioUrl(withPlaybackGrant(`/api/storage/${step.path}`, jobRef.current?.playback_grant));
        } else if (step.action === "wait") {
          waitingForNextRef.current = true;
          setSegmentIndex(step.index);
        }
      }
    };
    const onPlay = () => {
      heardPlayingRef.current = true;
      markMovedRef.current();
    };
    /**
     * The start request settled: audio is genuinely flowing. `play` fires as
     * soon as `paused` flips — before a byte is decoded — so it cannot be the
     * signal that cancels the start watchdog.
     */
    const onPlaying = () => {
      settleAudioStart();
      setNotice(null);
      setAutoplayBlocked(false);
      // Audio is actually flowing: the transport reads the element, not the
      // intent recorded while a seek was loading.
      setLiveSeekPlaying(null);
    };
    const onPause = () => {
      if (!audio.error) heardPlayingRef.current = false;
      // `ended` also pauses. That handler owns the position at a boundary.
      if (!audio.ended) captureRef.current("pause");
    };
    const onError = () => {
      if (pendingChapterSeekRef.current?.persistOnLand) {
        playAfterLoadRef.current = false;
        setLiveSeekPlaying(null);
        setCurrentTime(audio.currentTime);
      }
      const code = audio.error?.code ?? null;
      const src = audioUrlRef.current;
      if (
        src &&
        shouldReloadStorageAfterError({
          src,
          errorCode: code,
          alreadyReloaded: playbackRecoveryCount(src) >= 1,
        })
      ) {
        storageReloadRef.current += 1;
        // A reload during a seek must land on the requested spot, not on the
        // pre-seek playhead the element still reports.
        const at =
          lastRequestedSeekRef.current ??
          (Number.isFinite(audio.currentTime) ? audio.currentTime : 0);
        const onSection = Boolean(src.includes("/sections/"));
        const sectionIndex = onSection ? segmentIndexRef.current : null;
        const mapped = bookTimeFromElement({
          mode: onSection ? "section" : "full",
          elementSeconds: at,
          sectionIndex,
          spans: spansRef.current,
        });
        armPendingSeekRef.current({
          seconds: at,
          fraction: 0,
          bookSeconds: mapped.absolute ? mapped.seconds : null,
          sectionIndex,
        });
        playAfterLoadRef.current =
          heardPlayingRef.current || at > 0.05;
        // A new query misses a cached 206 or 302. load() on the same URL
        // would play that entry again.
        setNotice(null);
        setAudioUrl(cacheBustPlaybackUrl(src));
        return;
      }
      clearPendingSeekRef.current();
      const isStream = forceStream || jobRef.current?.job_kind === "stream";
      if (isStream) {
        setStreamEnded(true);
      } else {
        setNotice("Couldn't play this part. Try another.");
      }
    };

    audio.addEventListener("timeupdate", onTimeUpdate);
    audio.addEventListener("durationchange", onDurationChange);
    audio.addEventListener("loadedmetadata", onLoadedMetadata);
    const onSeeked = () => {
      clearNoticeIfHealthy();
      consumePending();
    };
    // A pending seek whose target sits past the bytes loaded so far
    // (storage slices) exits consumePending until the seekable range
    // grows to cover it. Progress is that growth signal: without a retry
    // here the pending seek strands — the clock stays pinned to its
    // target while the element plays/finishes elsewhere.
    const onProgress = () => {
      consumePending();
    };

    audio.addEventListener("canplay", onCanPlay);
    audio.addEventListener("progress", onProgress);
    audio.addEventListener("seeked", onSeeked);
    audio.addEventListener("ended", onEnded);
    audio.addEventListener("play", onPlay);
    audio.addEventListener("playing", onPlaying);
    audio.addEventListener("pause", onPause);
    audio.addEventListener("error", onError);
    if (audio.readyState >= 1) onLoadedMetadata();

    return () => {
      audio.removeEventListener("timeupdate", onTimeUpdate);
      audio.removeEventListener("durationchange", onDurationChange);
      audio.removeEventListener("loadedmetadata", onLoadedMetadata);
      audio.removeEventListener("canplay", onCanPlay);
      audio.removeEventListener("progress", onProgress);
      audio.removeEventListener("seeked", onSeeked);
      audio.removeEventListener("ended", onEnded);
      audio.removeEventListener("play", onPlay);
      audio.removeEventListener("playing", onPlaying);
      audio.removeEventListener("pause", onPause);
      audio.removeEventListener("error", onError);
    };
  }, [audioUrl, forceStream, forceSegments, id, segmentIndex, openStreamUrl, settleAudioStart, startAudio, audioRef]);

  /**
   * The listener's own play/pause intent, for a seek that is still landing.
   * While a seek's file loads the element is paused, so `element.paused`
   * would read a playing listener as paused and throw the intent away on
   * the next seek. The pending seek's recorded intent is the truth then.
   */
  const listenerPlayIntent = (
    audio: HTMLAudioElement | null,
    start = false,
    endedAsIntent = false
  ): boolean => {
    if (start) return true;
    if (!audio) return false;
    const livePending = pendingLiveSeek(audio);
    if (livePending) return livePending.play;
    if (
      pendingChapterSeekRef.current &&
      !(liveSessionAttached(audio) && pendingChapterSeekRef.current.sectionIndex != null)
    ) {
      return playAfterLoadRef.current;
    }
    if (liveSeekInFlightRef.current) return !listenerPausedRef.current;
    if (endedAsIntent && audio.ended) return !listenerPausedRef.current;
    // No seek is pending any more, but a play-after-load may still be
    // armed: the previous seek landed at loadedmetadata (clearing its
    // pending seek) while its canplay start has not fired yet, so the
    // element is paused mid-start. That armed intent is the listener's
    // intent — reading element.paused here would discard it and strand
    // the next seek paused at its target.
    return elementIsPlaying(audio) || playAfterLoadRef.current;
  };

  const pausePlayback = () => {
    listenerPausedRef.current = true;
    playAfterLoadRef.current = false;
    // Pausing before the first audio lands cancels the automatic start:
    // the listener said stop, so a later canplay must not play over it.
    autoplayRef.current.pending = false;
    autoplayStartInFlightRef.current = false;
    setLivePlayIntent(audioRef.current, false);
    setLiveSeekPlaying(false);
    stopAudio();
  };

  /**
   * One tap, one decision, taken from the shared element at tap time.
   *
   * `isPlaying` is a render-time reading; reading the element again here means
   * a pause that landed between the last render and the tap can never send a
   * `play()` to an element that is already playing (which resolves without
   * doing anything, so the button would look dead), and a resume can never be
   * swallowed by a stale "playing" reading.
   */
  const togglePlayback = () => {
    const audio = audioRef.current;
    if (!audio || !audioUrl) return;

    const pending = pendingLiveSeek(audio);
    // A section seek left pending on a live element (see consumePending)
    // is not a file still opening: the live session owns the position, so
    // Play takes the normal path instead of deferring to a `canplay` that
    // already fired.
    const rawPendingSeek = pendingChapterSeekRef.current;
    const openingSeekFile =
      rawPendingSeek && !(liveSessionAttached(audio) && rawPendingSeek.sectionIndex != null)
        ? rawPendingSeek
        : null;
    if (pending?.play ?? (openingSeekFile ? playAfterLoadRef.current : elementIsPlaying(audio))) {
      pausePlayback();
      return;
    }
    listenerPausedRef.current = false;
    if (pending || openingSeekFile) {
      setLivePlayIntent(audio, true);
      setLiveSeekPlaying(true);
      playAfterLoadRef.current = true;
      if (openingSeekFile && !pending) {
        // The seek's file has not landed, so the deferred start would run
        // outside this tap's gesture and can be refused as autoplay. Call
        // `play()` on the loading element now, inside the gesture, so it
        // carries over the load. A live seek is excluded: its element is
        // still at the old position, and the landed seek starts it instead.
        if (audio.readyState < 3) startAudio(audio, { gesture: true });
        else markGesturePlay();
      } else {
        // The landed live seek starts playback; remember this tap so that
        // deferred start is not reported as blocked autoplay.
        markGesturePlay();
      }
      return;
    }
    const edge = liveSessionAttached(audio)
      ? liveEdgeSeconds(audio.currentTime, liveBufferedSeconds(audio))
      : null;
    edgeHoldRef.current = edge;
    if (edge != null && (audio.ended || audio.currentTime + 0.5 < edge)) {
      try {
        audio.currentTime = edge;
      } catch {
        /* timeupdate puts a slipped playhead back */
      }
    }
    if (edge != null) retargetLiveResume(audio, edge, true);
    setLivePlayIntent(audio, true);
    startAudio(audio, { gesture: true });
    if (edge != null) {
      window.setTimeout(() => {
        if (edgeHoldRef.current === edge) edgeHoldRef.current = null;
      }, 2000);
    }
  };

  const isStreamMode = forceStream || job?.job_kind === "stream";
  const readAlongMode: ReadAlongMode = isStreamMode
    ? "stream"
    : audioUrl?.includes("/sections/")
      ? "section"
      : "full";

  const streamTimeline = job?.stream_timeline ?? null;
  const streamSynced = isStreamMode && timelineMatchesConn(streamTimeline, streamConn);
  const streamClock = useMemo(
    () => (transcript && streamSynced && streamTimeline
      ? streamClockDocument(transcript, streamTimeline) : null),
    [transcript, streamSynced, streamTimeline]
  );
  const streamChar = useMemo(
    () => streamClock
      ? charIndexForPlayback(streamClock, {
          mode: "full", currentTime, duration: 0, sectionIndex: null, streamCursor: null,
        })
      : null,
    [streamClock, currentTime]
  );
  useEffect(() => { streamCharRef.current = streamChar; }, [streamChar]);
  // A reconnect restarts the audio clock. Until the new connection's plan
  // arrives, keep the passage the listener was on.
  const streamHold =
    isStreamMode && heldStreamChar != null && currentTime < STREAM_HOLD_SECONDS
      ? heldStreamChar : null;
  // The playhead is close to, or past, the audio whose length is known.
  const streamNeedsLengths = Boolean(
    streamSynced && streamTimeline && job?.status === "processing" &&
    currentTime > streamCoveredSeconds(streamTimeline) - STREAM_LENGTH_LEAD_SECONDS
  );
  const streamWantsFastPoll =
    isStreamMode && showTranscript && (!streamSynced || streamNeedsLengths);
  useEffect(() => {
    streamFastPollRef.current = streamWantsFastPoll;
    streamIdlePollsRef.current = 0;
  }, [streamWantsFastPoll]);

  const liveParts = isStreamMode ? null : liveTranscriptParts(audioRef.current);
  const onLiveTranscript = !isStreamMode && liveSessionAttached(audioRef.current);
  const sectionPartsDoc = useMemo(() => transcript && liveParts
    ? withSectionPartsClock(transcript, liveParts.map((part) => ({
        index: Number(part.uri.match(/(?:^|\/)live\/(\d+)\.mp3(?:\?|$)/)?.[1] ?? NaN),
        seconds: part.seconds,
      })))
    : null, [transcript, liveParts]);
  const playbackDoc = streamClock ?? sectionPartsDoc ?? transcript;
  const playbackPosition: ReadAlongPosition = {
    mode: streamClock || onLiveTranscript ? "full" : readAlongMode,
    currentTime: isDragging ? audioRef.current?.currentTime ?? currentTime : currentTime,
    duration,
    sectionIndex: readAlongMode === "section" ? segmentIndex : null,
    streamCursor: streamClock ? null : streamHold,
  };
  const activeTranscriptSection = playbackDoc && audioUrl && !isStreamMode &&
    jobStatus !== "failed" && jobStatus !== "cancelled" &&
    (showTranscript || focusTranscript) ? sectionAtPlayback(playbackDoc, playbackPosition)?.section : null;
  const readyTranscriptSegments = useMemo(() => new Map((job?.segments ?? [])
    .filter((segment) => segment.status === "ready" && segment.path)
    .map((segment) => [segment.index, segment])), [job?.segments]);
  const activeIndex = activeTranscriptSection?.index ?? null;
  const timingKey = (index: number) => {
    const segment = readyTranscriptSegments.get(index);
    return segment ? transcriptTimingKey(id, index, segment.path, segment.durationSeconds) : null;
  };
  const currentTimingKey = activeIndex == null ? null : timingKey(activeIndex);
  const nextTimingKey = activeIndex == null ? null : timingKey(activeIndex + 1);
  const timings = useTranscriptTiming(id, activeIndex, currentTimingKey,
    activeIndex == null ? null : activeIndex + 1, nextTimingKey);
  const timedTranscript = useMemo(() => {
    if (!playbackDoc || isStreamMode) return playbackDoc;
    return {
      ...playbackDoc,
      sections: playbackDoc.sections.map((section) => {
        const segment = readyTranscriptSegments.get(section.index);
        const timing = segment && timings[transcriptTimingKey(id, section.index, segment.path, segment.durationSeconds)];
        if (!timing || timing.cues.some((cue) => cue.start >= section.charEnd - section.charStart)) return section;
        // Published live parts can retain an older take after a section
        // is replaced, while timing is measured on the current section
        // file. On the live timeline only trust cues measured from the
        // same-length take the listener is hearing: the live part's
        // seconds are the section clock's duration here (EXTINF on the
        // parts doc, the row hint otherwise), and a replacement take of
        // the same text lands on a different length. Off the live
        // timeline the element plays that very section file, so the
        // cues always describe the audio.
        if (
          onLiveTranscript &&
          typeof section.durationSeconds === "number" &&
          section.durationSeconds > 0 &&
          Math.abs(timing.durationSeconds - section.durationSeconds) > RESUME_EDGE_SECONDS
        ) {
          return section;
        }
        return { ...section, timing };
      }),
    };
  }, [id, isStreamMode, onLiveTranscript, playbackDoc, readyTranscriptSegments, timings]);
  const alignedSection = activeIndex == null ? null : timedTranscript?.sections.find((section) => section.index === activeIndex);
  const alignedSegment = activeIndex == null ? null : readyTranscriptSegments.get(activeIndex);
  const fullyAligned = Boolean(alignedSection?.timing && alignedSection.sentences.length > 0 &&
    alignedSection.timing.cues.length === alignedSection.sentences.length &&
    playbackPosition.mode === "section" && alignedSegment &&
    samePlaybackSource(audioUrl, `/api/storage/${alignedSegment.path}`));
  const readAlongPosition: ReadAlongPosition = {
    ...playbackPosition,
    timingQuality: !audioUrl || jobStatus === "failed" || jobStatus === "cancelled" ||
      (isStreamMode ? !streamClock && streamHold == null : !activeTranscriptSection)
      ? "unavailable"
      : fullyAligned ? "audio" : "estimate",
  };
  /**
   * The same holds `onTimeUpdate` respects, for the transcript's frame loop:
   * a live seek still in flight or a seek that must persist on landing owns
   * the position, a scrub drag owns the seek bar, and a seek whose file has
   * no metadata yet still reports the old element clock. Reading the refs
   * (and the drag state through this render's closure) keeps the loop from
   * painting a stale frame over the page's committed position.
   */
  const transcriptLiveHold = () =>
    liveSeekInFlightRef.current ||
    pendingChapterSeekRef.current?.persistOnLand === true ||
    isDragging ||
    (pendingChapterSeekRef.current != null && (audioRef.current?.readyState ?? 0) < 1);

  const timedChapterStartMax = useMemo(() => {
    let furthest = 0;
    const visit = (rows: PlayerChapter[] | null | undefined) => {
      for (const row of rows ?? []) {
        if (!row.generating && typeof row.startSeconds === "number") {
          furthest = Math.max(furthest, row.startSeconds);
        }
        visit(row.children);
      }
    };
    visit(job?.chapters ?? null);
    return furthest;
  }, [job?.chapters]);
  // The element is the truth for which timeline is playing: the live
  // session points it at its own source directly, ahead of this page's
  // audioUrl state catching up. Reading the section mode off the state
  // alone clips the live book clock to the current part's length.
  const elementLive = liveSessionAttached(audioRef.current);
  const onSectionFile = Boolean(audioUrl?.includes("/sections/")) && !elementLive;
  const bookClock =
    onSectionFile && sectionOnBookClock(spans, segmentIndex) && !isStreamMode;
  const chaining =
    pendingChapterSeekRef.current?.seconds === 0 &&
    pendingChapterSeekRef.current.sectionIndex != null;
  const sectionLocal = onSectionFile
    ? sectionFileSeconds({
        elementSeconds: currentTime,
        elementDuration: duration,
        ended: Boolean(audioRef.current?.ended) && !chaining,
      })
    : currentTime;
  // While a seek's file is still loading, the element clock is the new
  // file's (or 0), so the pending book target is the committed position.
  // Reading it here keeps the clock and chapter label on the target instead
  // of flickering to the section start.
  const pendingSeekNow = pendingChapterSeekRef.current;
  const pendingBookSeconds = pendingSeekNow?.bookSeconds;
  const bookNow =
    typeof pendingBookSeconds === "number" &&
    pendingBookSeconds > 0.05 &&
    // A section-local pending seek stranded by the live attach can never
    // land (consumePending leaves it for the section file it replaced);
    // the live element's own clock is the position while it is attached.
    !(elementLive && pendingSeekNow?.sectionIndex != null)
      ? pendingBookSeconds
      : bookClock
        ? bookTimeFromElement({
            mode: "section",
            elementSeconds: sectionLocal,
            sectionIndex: segmentIndex,
            spans,
          }).seconds
        : currentTime;
  const fileDuration = duration > 0 ? duration : (job?.duration_seconds ?? 0);
  const shownTime = scrubBookTime ?? bookNow;
  const liveNow = audioRef.current;
  const bookDuration = displayedBookDuration({
    complete: job?.status === "ready",
    fullDuration: job?.duration_seconds,
    segmentRows: job?.segments ?? [],
    liveSeconds: liveNow && liveSessionAttached(liveNow) ? playbackMediaSeconds(liveNow) : 0,
    elementSeconds: !onSectionFile && !(liveNow && liveSessionAttached(liveNow)) ? duration : 0,
    sectionSpanSeconds: onSectionFile ? availableBookSeconds(spans, null, false) : 0,
    timedChapterStartSeconds: timedChapterStartMax,
    positionSeconds: shownTime,
  });

  const openLiveSeekFile = (audio: HTMLAudioElement, destination: {
    url: string;
    pending: PendingChapterSeek;
    at: number;
    sectionIndex?: number;
  }, play: boolean, gesturePlay = false) => {
    releaseLiveSession(audio, destination.pending.bookSeconds ?? undefined);
    listenerPausedRef.current = !play;
    if (destination.sectionIndex != null) {
      const span = spansRef.current.find((item) => item.index === destination.sectionIndex);
      if (span) pinSection(span.index, span.startSeconds);
      seekSectionFallbackRef.current = destination.url;
      setSegmentIndex(destination.sectionIndex);
    }
    armPendingSeekRef.current({ ...destination.pending, persistOnLand: true, source: destination.url });
    setLiveSeekPlaying(play);
    waitingForNextRef.current = false;
    playAfterLoadRef.current = play;
    setCurrentTime(destination.at);
    // Point the element at the destination now. When this runs inside the
    // listener's tap (the direct section-only case), the synchronous play
    // unlocks the destination file in the gesture. The async fallback
    // passes no gesture flag: its play is a deferred attempt, and if it
    // is blocked the notice surfaces instead of a silent stall.
    audio.src = destination.url;
    if (play) startAudio(audio, gesturePlay ? { gesture: true } : undefined);
    setAudioUrl(destination.url);
  };

  const seekLive = (audio: HTMLAudioElement, seconds: number, start = false, exactSection?: {
    index: number;
    fraction?: number;
    charIndex?: number;
    document?: ReadAlongDocument;
  }, sectionOnly = false) => {
    const at = Math.max(0, seconds);
    const request = ++liveSeekRequestRef.current;
    const token = liveAttachToken(audio);
    const play = listenerPlayIntent(audio, start, true);
    listenerPausedRef.current = !play;
    // Every seekLive caller is a listener action (chapter, read-along,
    // Parts, scrub, skip, bookmark, media-session seek). When playback is
    // intended, the landed/fallback start is that tap's start, however
    // long the target file takes to load.
    if (play) markGesturePlay();
    edgeHoldRef.current = null;
    resetAudioStart();
    clearPendingSeekRef.current();
    playAfterLoadRef.current = false;
    setSeekNotice(null);

    const current = () => jobRef.current?.id === id && request === liveSeekRequestRef.current &&
      audioRef.current === audio && liveAttachToken(audio) === token;
    const sectionDestination = () => {
      const latestJob = jobRef.current;
      const timeline = spansRef.current;
      const span = exactSection
        ? timeline.find((item) => item.index === exactSection.index)
        : timeline.find((item) => at >= item.startSeconds && at < item.startSeconds + item.durationSeconds);
      const index = exactSection?.index ?? span?.index;
      const seg = index == null ? undefined : readyByIndex(latestJob?.segments).get(index);
      const url = seg ? playbackUrlForStatus(latestJob?.status,
        withPlaybackGrant(`/api/storage/${seg.path}`, latestJob?.playback_grant)) : null;
      if (!url || index == null) return null;
      const fraction = exactSection?.fraction ?? 0;
      const local = exactSection ? (span?.durationSeconds ?? 0) * fraction : at - (span?.startSeconds ?? 0);
      const pending: PendingChapterSeek = {
        seconds: exactSection?.charIndex == null ? local : null,
        fraction,
        charIndex: exactSection?.charIndex,
        document: exactSection?.document,
        bookSeconds: span ? span.startSeconds + local : null,
        sectionIndex: index,
      };
      return { url, at: local, sectionIndex: index, pending };
    };

    const direct = sectionOnly ? sectionDestination() : null;
    if (direct) {
      liveSeekInFlightRef.current = false;
      setLiveSeekPlaying(null);
      openLiveSeekFile(audio, direct, play, start);
      return;
    }

    liveSeekInFlightRef.current = true;
    setLiveSeekPlaying(play);
    const pending = seekAttachedLivePart({ audio, at, play });
    setCurrentTime(pendingLiveSeek(audio)?.at ?? at);
    const failed = () => ({ action: "fallback", play: !listenerPausedRef.current, unpublished: false } as const);
    void pending.catch(failed).then((result) => {
      if (request !== liveSeekRequestRef.current) return;
      liveSeekInFlightRef.current = false;
      if (!current()) {
        setLiveSeekPlaying(null);
        return;
      }
      setLiveSeekPlaying(null);
      if (result.action === "superseded") {
        setCurrentTime(audio.currentTime);
        return;
      }
      if (result.action === "seek") {
        setCurrentTime(result.at);
        rememberBookRef.current(result.at, "seek", null);
        waitingForNextRef.current = false;
        if (result.play && audio.paused) startAudio(audio);
        return;
      }
      const latestJob = jobRef.current;
      const full = latestJob?.status === "ready" && latestJob.audio_url
        ? versionedAudioUrl(latestJob.audio_url, latestJob.updated_at) : null;
      const section = sectionDestination();
      if (exactSection?.charIndex != null && section) {
        openLiveSeekFile(audio, section, result.play);
      } else if (full) {
        openLiveSeekFile(audio, { url: full, at, pending: { seconds: at, fraction: 0, bookSeconds: at } }, result.play);
      } else if (section) {
        openLiveSeekFile(audio, section, result.play);
      } else {
        setCurrentTime(audio.currentTime);
        rememberBookRef.current(audio.currentTime, "seek", null);
        if (audio.paused) {
          listenerPausedRef.current = true;
          setLivePlayIntent(audio, false);
        }
        setSeekNotice(result.unpublished ? "That audio isn't ready yet." : "Couldn't seek to that position. Try again.");
      }
    });
  };

  const seekAbsolute = (bookSeconds: number, start = false) => {
    if (isStreamMode || !Number.isFinite(bookSeconds)) return;
    const liveAudio = audioRef.current;
    if (liveAudio && liveSessionAttached(liveAudio)) {
      seekLive(liveAudio, bookSeconds, start);
      return;
    }
    if (!bookClock) return;
    const place = placeOnTimeline({ bookSeconds, spans });
    if (!place) return;
    const seg = readyByIndex(job?.segments).get(place.sectionIndex);
    if (!seg) return;
    const nextUrl = playbackUrlForStatus(job?.status, `/api/storage/${seg.path}`);
    if (!nextUrl) return;
    // Read before the seek. The handler installed on the shell closes over
    // an older render, and a seek can pause the element; the flag from that
    // render would start a book the listener had just paused. While an
    // earlier seek's file is still loading the element is paused, so the
    // intent comes from that pending seek, not from `element.paused`:
    // otherwise a second quick drag throws away "playing".
    const wasPlaying = listenerPlayIntent(audioRef.current, start);
    listenerPausedRef.current = !wasPlaying;
    setLivePlayIntent(audioRef.current, wasPlaying);
    const span = spans.find((item) => item.index === place.sectionIndex);
    if (span) pinSection(span.index, span.startSeconds);
    rememberBookRef.current(place.bookSeconds, "seek", place.sectionIndex);
    const same =
      audioUrl != null &&
      samePlaybackSource(audioUrl, nextUrl) &&
      segmentIndex === place.sectionIndex;
    const audio = audioRef.current;
    if (!same || !audio || audio.readyState < 1) {
      armPendingSeekRef.current({
        seconds: place.localSeconds,
        fraction: 0,
        bookSeconds: place.bookSeconds,
        sectionIndex: place.sectionIndex,
      });
      playAfterLoadRef.current = wasPlaying;
      if (wasPlaying) markGesturePlay();
      setLiveSeekPlaying(wasPlaying);
      setSegmentIndex(place.sectionIndex);
      setCurrentTime(place.localSeconds);
      if (!same) {
        // Point the element at the new file now, inside this handler, so
        // the synchronous play below unlocks the element that will
        // actually play — never the old file at the old position. The
        // shell's setSource for the same URL later is a no-op.
        if (audio) audio.src = nextUrl;
        setAudioUrl(nextUrl);
      }
      if (wasPlaying && audio) startAudio(audio, { gesture: true });
      return;
    }
    clearPendingSeekRef.current();
    setLiveSeekPlaying(wasPlaying);
    lastRequestedSeekRef.current = place.localSeconds;
    audio.currentTime = place.localSeconds;
    setCurrentTime(place.localSeconds);
    if (wasPlaying) startAudio(audio, { gesture: true });
  };

  const handleScrub = (seconds: number) => {
    if (isStreamMode) return;
    if (bookClock) setScrubBookTime(seconds);
    else setCurrentTime(seconds);
  };

  const handleScrubCommit = (seconds: number) => {
    if (isStreamMode || !Number.isFinite(seconds)) return;
    setScrubBookTime(null);
    setSeekNotice(null);
    if (bookClock || (audioRef.current && liveSessionAttached(audioRef.current))) {
      seekAbsolute(seconds);
      return;
    }
    const audio = audioRef.current;
    if (!audio) return;
    const wasPlaying = listenerPlayIntent(audio);
    rememberBookRef.current(seconds, "seek", onSectionFile ? segmentIndex : null);
    // Before metadata the element has no seekable range. Hold the seek and
    // let loadedmetadata apply it against the real file.
    if (audio.readyState < 1) {
      const mapped = bookTimeFromElement({
        mode: onSectionFile ? "section" : "full",
        elementSeconds: seconds,
        sectionIndex: onSectionFile ? segmentIndex : null,
        spans,
      });
      armPendingSeekRef.current({
        seconds,
        fraction: 0,
        bookSeconds: mapped.absolute ? mapped.seconds : null,
        sectionIndex: onSectionFile ? segmentIndex : null,
      });
      playAfterLoadRef.current = wasPlaying;
      if (wasPlaying) {
        markGesturePlay();
        startAudio(audio, { gesture: true });
      }
      setCurrentTime(seconds);
      return;
    }
    if (
      job?.status !== "ready" &&
      audioUrl &&
      !audioUrl.includes("/sections/") &&
      Number.isFinite(audio.duration) &&
      audio.duration > 0 &&
      seconds > audio.duration
    ) {
      armPendingSeekRef.current({
        seconds,
        fraction: 0,
        bookSeconds: seconds,
        sectionIndex: null,
      });
      return;
    }
    clearPendingSeekRef.current();
    lastRequestedSeekRef.current = seconds;
    audio.currentTime = seconds;
    if (wasPlaying) {
      startAudio(audio, { gesture: true });
    }
  };

  const seekToChar = (charIndex: number) => {
    if (isStreamMode || !timedTranscript || !transcript) return;
    const audio = audioRef.current;
    if (!audioUrl) return;
    const targetSection = transcript.sections.find((section) => charIndex >= section.charStart && charIndex < section.charEnd);
    const live = liveSessionAttached(audio);
    const onLiveParts = Boolean(sectionPartsDoc && live);
    const outsideLiveParts = onLiveParts && targetSection != null &&
      !timedTranscript.sections.some((section) => section.index === targetSection.index);
    const seekDocument = outsideLiveParts ? transcript : timedTranscript;
    const seek = passageSeekForChar(seekDocument, charIndex);
    const knownDuration =
      audio && Number.isFinite(audio.duration) && audio.duration > 0
        ? audio.duration
        : duration;
    // The element can report a duration shorter than the book when the file
    // head lied about its length. Fractions need the real total.
    const totalDur =
      job?.duration_seconds && job.duration_seconds > 0
        ? Math.max(knownDuration, job.duration_seconds)
        : knownDuration;
    const onSection = !live && audioUrl.includes("/sections/");
    const openReadySection = () => {
      const index = targetSection?.index;
      const currentJob = jobRef.current;
      if (index == null || currentJob?.id !== id) return;
      const seg = readyByIndex(currentJob.segments).get(index);
      const nextUrl = seg ? playbackUrlForStatus(currentJob.status,
        withPlaybackGrant(`/api/storage/${seg.path}`, currentJob.playback_grant)) : null;
      if (!nextUrl) return;
      // Recalculate on the destination section's clock, not the live playlist clock.
      const localDoc = live ? transcript : seekDocument;
      const fraction = passageSeekForChar(localDoc, charIndex).sectionFraction ?? 0;
      const span = spansRef.current.find((item) => item.index === index);
      const bookSeconds = span ? span.startSeconds + fraction * span.durationSeconds : null;
      if (live && audio) {
        seekLive(audio, bookSeconds ?? 0, true, { index, fraction, charIndex, document: localDoc }, true);
        return;
      }
      if (bookSeconds != null) rememberBookRef.current(bookSeconds, "seek", null);
      armPendingSeekRef.current({ seconds: null, fraction, charIndex, document: localDoc, bookSeconds, sectionIndex: index });
      listenerPausedRef.current = false;
      playAfterLoadRef.current = true;
      markGesturePlay();
      setSegmentIndex(index);
      setCurrentTime(0);
      waitingForNextRef.current = false;
      releaseLiveSession(audio, bookSeconds ?? undefined);
      // Switch the element itself now so the in-gesture play unlocks the
      // destination file, not the section being left.
      if (audio) {
        audio.src = nextUrl;
        startAudio(audio, { gesture: true });
      }
      setAudioUrl(nextUrl);
    };
    if (outsideLiveParts || (live && !onLiveParts && targetSection) ||
        (onSection && targetSection && targetSection.index !== segmentIndex)) {
      openReadySection();
      return;
    }
    const seconds = onSection
      ? (() => {
          // A per-section file plays on its own clock, so the target has to
          // be scaled to that file's length — not the whole book's.
          const localDuration =
            audio && Number.isFinite(audio.duration) && audio.duration > 0
              ? audio.duration
              : (seekDocument.sections.find((s) => s.index === segmentIndex)?.durationSeconds ?? 0);
          return localDuration > 0
            ? sectionSeekSeconds(seekDocument, charIndex, localDuration)
            : null;
        })()
      : (seek.fullSeconds ?? (totalDur > 0 ? seek.fraction * totalDur : null));
    if (live && audio && seconds != null) {
      const exact = targetSection ? { index: targetSection.index,
        fraction: passageSeekForChar(transcript, charIndex).sectionFraction ?? 0,
        charIndex, document: transcript } : undefined;
      seekLive(audio, seconds, true, exact);
      return;
    }
    if (seconds == null && audio && audio.readyState >= 1) {
      clearPendingSeekRef.current();
      return;
    }
    if (!audio || audio.readyState < 1 || seconds == null) {
      armPendingSeekRef.current(onSection
        ? { seconds, fraction: seek.sectionFraction ?? 0, charIndex, document: seekDocument }
        : { seconds, fraction: seek.fraction });
      playAfterLoadRef.current = true;
      if (seconds != null) {
        setCurrentTime(seconds);
        const placed = bookTimeFromElement({
          mode: onSection ? "section" : "full",
          elementSeconds: seconds,
          sectionIndex: onSection ? segmentIndex : null,
          spans,
        });
        rememberBookRef.current(
          placed.seconds,
          "seek",
          placed.absolute ? null : onSection ? segmentIndex : null
        );
      }
      if (audio) startAudio(audio, { gesture: true });
      return;
    }
    clearPendingSeekRef.current();
    lastRequestedSeekRef.current = seconds;
    audio.currentTime = seconds;
    setCurrentTime(seconds);
    const placed = bookTimeFromElement({
      mode: onSection ? "section" : "full",
      elementSeconds: seconds,
      sectionIndex: onSection ? segmentIndex : null,
      spans,
    });
    rememberBookRef.current(placed.seconds, "seek", placed.absolute ? null : onSection ? segmentIndex : null);
    if (audio.paused) startAudio(audio, { gesture: true });
  };

  const openChapter = (chapter: {
    startFraction: number;
    startSeconds?: number;
    generating?: boolean;
  }): void => {
    if (isStreamMode || chapter.generating) return;
    const fraction = Math.min(1, Math.max(0, chapter.startFraction));
    const full = job?.audio_url ?? null;
    const audio = audioRef.current;
    const knownDuration =
      audio && Number.isFinite(audio.duration) && audio.duration > 0
        ? audio.duration
        : duration;
    const totalDur =
      job?.duration_seconds && job.duration_seconds > 0
        ? Math.max(knownDuration, job.duration_seconds)
        : knownDuration;
    const targetSeconds =
      chapter.startSeconds != null
        ? chapter.startSeconds
        : totalDur > 0
          ? fraction * totalDur
          : null;
    if (audio && liveSessionAttached(audio) && targetSeconds != null) {
      seekLive(audio, targetSeconds, true);
      return;
    }
    // On a section file the chapter time is book time, whatever the job
    // status: while a ready book's joined file is still preparing it
    // stays on the section/live path, and the generic branch below would
    // set the book time as element seconds on that section file (clamped
    // to its end, advancing a part instead of opening the chapter).
    if (bookClock && chapter.startSeconds != null) {
      seekAbsolute(chapter.startSeconds, true);
      return;
    }
    const pending = {
      seconds: chapter.startSeconds ?? null,
      fraction,
      bookSeconds: targetSeconds,
    };
    if (targetSeconds != null) rememberBookRef.current(targetSeconds, "seek", null);
    const switchingFile = Boolean(full && audioUrl?.split("?")[0] !== full);
    if (targetSeconds == null && audio && audio.readyState >= 1 && !switchingFile) {
      clearPendingSeekRef.current();
      return;
    }
    if (full && audioUrl?.split("?")[0] !== full && !liveSessionAttached(audio)) {
      armPendingSeekRef.current(pending);
      playAfterLoadRef.current = true;
      markGesturePlay();
      const fullUrl = versionedAudioUrl(full, job?.updated_at);
      if (audio && fullUrl) {
        audio.src = fullUrl;
        startAudio(audio, { gesture: true });
      }
      setAudioUrl(fullUrl);
      if (targetSeconds != null) setCurrentTime(targetSeconds);
      return;
    }
    if (!audio || audio.readyState < 1 || targetSeconds == null) {
      armPendingSeekRef.current(pending);
      playAfterLoadRef.current = true;
      if (targetSeconds != null) setCurrentTime(targetSeconds);
      if (audio) startAudio(audio, { gesture: true });
      return;
    }
    clearPendingSeekRef.current();
    lastRequestedSeekRef.current = targetSeconds;
    audio.currentTime = targetSeconds;
    setCurrentTime(targetSeconds);
    if (!audio.error) setNotice(null);
    if (audio.paused) {
      startAudio(audio, { gesture: true });
    }
  };

  const handleSkip = (delta: number) => {
    if (isStreamMode || !audioRef.current) return;
    if (liveSessionAttached(audioRef.current)) {
      const at = pendingLiveSeek(audioRef.current)?.at ?? audioRef.current.currentTime;
      seekLive(audioRef.current, Math.max(0, at + delta));
      return;
    }
    if (bookClock) {
      const elementSeconds = sectionFileSeconds({
        elementSeconds: audioRef.current.currentTime,
        elementDuration: Number.isFinite(audioRef.current.duration) ? audioRef.current.duration : 0,
        ended: audioRef.current.ended,
      });
      const at = bookTimeFromElement({
        mode: "section",
        elementSeconds,
        sectionIndex: segmentIndex,
        spans,
      }).seconds;
      seekAbsolute(clampSeekSeconds(at, delta, Math.max(bookDuration, at + Math.max(0, delta))));
      return;
    }
    const wasPlaying = listenerPlayIntent(audioRef.current);
    const next = clampSeekSeconds(
      audioRef.current.currentTime,
      delta,
      seekableDuration(audioRef.current.duration, fileDuration)
    );
    audioRef.current.currentTime = next;
    setCurrentTime(next);
    const placed = bookTimeFromElement({
      mode: onSectionFile ? "section" : "full",
      elementSeconds: next,
      sectionIndex: onSectionFile ? segmentIndex : null,
      spans,
    });
    rememberBookRef.current(placed.seconds, "seek", onSectionFile ? segmentIndex : null);
    if (wasPlaying && audioRef.current) {
      startAudio(audioRef.current, { gesture: true });
    }
  };

  const applySpeed = useCallback(
    (next: number) => {
      setSpeed(next);
      const audio = audioRef.current;
      if (!audio) return;
      assignPlaybackRate(audio, next);
    },
    [setSpeed, audioRef]
  );

  const handleDownload = () => {
    if (!job) return;
    const href = audiobookDownloadUrl(
      job.download_url,
      `/api/jobs/${job.id}/download`
    );
    if (!href) {
      setNotice("That download link expired. Try again.");
      void fetch(`/api/jobs/${id}`)
        .then((response) => (response.ok ? response.json() : null))
        .then((data) => {
          const url = data?.job?.download_url as string | undefined;
          if (!url) return;
          setJob((prev) =>
            prev && prev.download_url !== url ? { ...prev, download_url: url } : prev
          );
        })
        .catch(() => {});
      return;
    }
    try {
      startAudiobookDownload(href, audiobookFilename(job.book_title));
      setNotice(isIosDownload() ? UX.downloadOpened : null);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Download failed. Try again.");
    }
  };

  const openTranscript = () => setShowTranscript((shown) => !shown);

  /** Focus mode always has transcript text behind it, and leaving it reveals the panel. */
  const setFocus = useCallback(
    (next: boolean) => {
      setFocusTranscript(next);
      setShowTranscript(true);
    },
    [setFocusTranscript]
  );

  useEffect(() => {
    // Focus mode needs the same document, even when the inline panel is shut.
    if (!(showTranscript || focusTranscript) || !revision) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    const pull = async () => {
      setTranscriptLoading(true);
      setTranscriptError(false);
      try {
        const data = await transcriptResource.load(revision);
        if (!stopped) setTranscript(data);
      } catch {
        if (!stopped) {
          setTranscriptError(true);
          if (++attempts < 3) timer = setTimeout(pull, attempts * 2000);
        }
      } finally {
        if (!stopped) setTranscriptLoading(false);
      }
    };
    void pull();
    return () => { stopped = true; if (timer) clearTimeout(timer); };
  }, [showTranscript, focusTranscript, revision, transcriptResource, transcriptRetry]);

  const liveAttached = !isStreamMode && liveSessionAttached(audioRef.current);
  const onRollingFile =
    !isStreamMode &&
    Boolean(audioUrl) &&
    !audioUrl!.includes("/sections/") &&
    job?.status !== "ready";
  // Whole-book totals come from the book clock (see displayedBookDuration),
  // so they follow job polls while paused instead of freezing at the last
  // media event. Stream books keep the element's own length.
  const playDuration = isStreamMode
    ? onRollingFile || liveAttached
      ? growingFileDuration(duration, job?.duration_seconds)
      : duration > 0
        ? duration
        : (job?.duration_seconds ?? 0)
    : bookDuration;
  useEffect(() => {
    if (forceSegments || isStreamMode || !job || job.job_kind === "stream" ||
        pendingChapterSeekRef.current?.persistOnLand) return;
    const audio = audioRef.current;
    if (!audio) return;
    const attached = liveSessionAttached(audio);
    if (
      !shouldFetchLivePlaylist({
        section0Ready: sectionZeroReady(job),
        attached,
      })
    ) {
      return;
    }
    if (job.status === "ready" && !attached) return;
    if (
      job.status !== "processing" &&
      job.status !== "queued" &&
      job.status !== "waiting" &&
      !attached
    ) {
      return;
    }
    // The section playlist is written when the first section is mastered.
    // A missing playlist leaves the section file, so the first audio is not
    // held for the stream.
    let stopped = false;
    const onSection = Boolean(
      (audio.getAttribute("src") || audioUrlRef.current || "").includes("/sections/")
    );
    const elementSeconds = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    const saved = playbackResume.savedRef.current;
    const sectionStart = onSection ? elementClockOffset(spansRef.current, segmentIndexRef.current) : 0;
    const bookAt = liveAttachResumeAt({
      elementSeconds,
      onSection,
      sectionStart,
      saved,
      savedSectionStart:
        saved?.sectionIndex != null ? elementClockOffset(spansRef.current, saved.sectionIndex) : 0,
    });
    // A freshly created book may become playable as this live window
    // rather than as a section file, so its pending first start counts as
    // play intent here too. The canplay start above still owns the
    // once-only attempt and its blocked wording; this only lets the
    // session start the element as its buffer arrives.
    const autoplayPending =
      autoplayRef.current.jobId === job.id &&
      autoplayRef.current.pending &&
      !autoplayRef.current.attempted &&
      !listenerPausedRef.current;
    const playing =
      elementIsPlaying(audio) ||
      (audio.ended && !listenerPausedRef.current && onSection) ||
      autoplayPending;
    const token = liveAttachToken(audio);
    const seekRequest = liveSeekRequestRef.current;
    void syncLivePlayback({
      audio,
      playlistUrl: `/api/storage/audiobooks/${job.id}/live.m3u8`,
      jobId: job.id,
      resumeAt: bookAt,
      sectionStart,
      play: playing && !listenerPausedRef.current,
      listenerPaused: listenerPausedRef.current,
    }).then((result) => {
      // The element is already playing this source. Page state must catch
      // up even when this run was superseded by a newer poll, or the
      // section-mode reads below keep treating the live element as the
      // part file it replaced. The ready handoff decision stays behind
      // the stopped check: it reads the job this run started with.
      // The element-src match is the navigation guard: this page
      // instance is reused across book ids on the one shared element,
      // and a seed for the new book re-points the element before any
      // token bump lands, so a late completion for the old book must
      // not overwrite the new book's source.
      if (
        liveAttachToken(audio) === token &&
        liveSessionAttached(audio) &&
        result.attached &&
        result.url &&
        samePlaybackSource(audio.getAttribute("src") || audio.src, result.url) &&
        audioUrlRef.current !== result.url
      ) {
        setAudioUrl(result.url);
      }
      if (stopped || liveAttachToken(audio) !== token || !liveSessionAttached(audio)) return;
      if (!result.attached || !result.url) return;
      if (liveSeekInFlightRef.current || seekRequest !== liveSeekRequestRef.current) return;
      const decision = liveReadyTransition({
        transport: result.transport,
        complete: result.complete,
        ready: job.status === "ready",
        fullUrl: job.audio_url ?? null,
        currentSrc: audio.getAttribute("src"),
        currentTime: audio.currentTime,
        confirmedAt: confirmedPlayheadRef.current,
        playing: elementIsPlaying(audio),
        listenerPaused: listenerPausedRef.current,
      });
      if (decision.action === "handoff") {
        releaseLiveSession(audio);
        listenerPausedRef.current = !decision.play;
        armPendingSeekRef.current({
          seconds: decision.at,
          fraction: 0,
          bookSeconds: decision.at,
        });
        playAfterLoadRef.current = decision.play;
        setCurrentTime(decision.at);
        const next = versionedAudioUrl(decision.url, job.updated_at);
        if (next) setAudioUrl(next);
        return;
      }
    }).catch(() => undefined);
    return () => {
      stopped = true;
    };
  }, [forceSegments, isStreamMode, job, audioRef, playbackResume]);

  /**
   * A stalled live start is released and attached again, never `load()`ed.
   *
   * `load()` drops the Media Source or the native HLS session, so the element
   * lands in NO_SOURCE with an error and the start watchdog then shows
   * "Couldn't start this part. Try again." on mobile. Releasing the session
   * leaves the element on the section file; the next attach fetches the
   * playlist again and appends the window at the book clock. When there is no
   * job (or no playlist yet) this declines, and the caller reloads as before.
   */
  liveRecoveryRef.current = (audio) => {
    const playlistUrl = job ? `/api/storage/audiobooks/${job.id}/live.m3u8` : null;
    if (!job || !playlistUrl || isStreamMode || forceStream) return false;
    if (
      !shouldFetchLivePlaylist({
        section0Ready: sectionZeroReady(job),
        attached: liveSessionAttached(audio),
      })
    ) {
      return false;
    }
    const onSection = Boolean(
      (audio.getAttribute("src") || audioUrlRef.current || "").includes("/sections/")
    );
    const elementSeconds = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    const saved = playbackResume.savedRef.current;
    const sectionStart = onSection ? elementClockOffset(spansRef.current, segmentIndexRef.current) : 0;
    const bookAt = liveAttachResumeAt({
      elementSeconds,
      onSection,
      sectionStart,
      saved,
      savedSectionStart:
        saved?.sectionIndex != null ? elementClockOffset(spansRef.current, saved.sectionIndex) : 0,
    });
    const wasPlaying = elementIsPlaying(audio);
    // Release first: an abandoned attach token stops the old poll, and the
    // departed book time keeps a later attach from landing at 0:00.
    releaseLiveSession(audio, bookAt);
    listenerPausedRef.current = !wasPlaying;
    void syncLivePlayback({
      audio,
      playlistUrl,
      jobId: job.id,
      resumeAt: bookAt,
      sectionStart,
      play: wasPlaying,
      listenerPaused: !wasPlaying,
    })
      .then((result) => {
        if (!result.attached || !result.url) return;
        if (audioUrlRef.current !== result.url) setAudioUrl(result.url);
      })
      .catch(() => undefined);
    return true;
  };

  // Generating books carry titled chapters too; the server marks chapters
  // whose sections are not rendered as generating and leaves off their time,
  // so the player never scales a placeholder fraction by the loaded prefix.
  const chapterSource = job && !isStreamMode ? (job.chapters ?? null) : null;
  const chapterDuration =
    job?.status === "ready" &&
    typeof job.duration_seconds === "number" &&
    job.duration_seconds > 0
      ? job.duration_seconds
      : playDuration;
  const preparedChapters = useMemo(
    () => prepareChapterView(chapterSource, chapterDuration),
    [chapterSource, chapterDuration]
  );
  // The chapter label follows the same committed book position as the
  // clock: on a section file the raw element time is section-local, so
  // reading it here put every seek back in the first chapter.
  const view = preparedChapters(shownTime);
  const [chaptersOpen, toggleChapters] = useChapterListOpen(id);
  const chapterNav = view.enabled;
  const chapterKeys = useRef({
    enabled: false,
    previous: () => {},
    next: () => {},
  });
  const skipTo = (target: { startFraction: number; startSeconds?: number } | null) => {
    if (target) openChapter(target);
  };
  chapterKeys.current = {
    enabled: chapterNav,
    previous: () => skipTo(view.previous),
    next: () => skipTo(view.next),
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.repeat) return;
      if (event.key !== "[" && event.key !== "]") return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (target instanceof HTMLElement) {
        const tag = target.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable) {
          return;
        }
      }
      if (!window.matchMedia("(min-width: 768px)").matches) return;
      if (!chapterKeys.current.enabled) return;
      event.preventDefault();
      if (event.key === "[") chapterKeys.current.previous();
      else chapterKeys.current.next();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const sessionMeta = mediaSessionFields({
    bookTitle: job?.book_title ?? "",
    chapterLabel: chapterNav ? view.dragLabel : null,
    voiceName: job?.voice_name,
  });
  /**
   * Hand the shell what the platform needs: metadata, the book clock, and
   * the page's own transport. The shell keeps the metadata, handlers, and
   * the one media element after this page unmounts, which is what keeps the
   * Android notification alive while the listener is in another app.
   */
  const sessionActive = mediaSessionActive(job?.status, Boolean(audioUrl));
  const sessionPosition = shownTime;
  const sessionDuration = bookClock ? bookDuration : playDuration;
  /**
   * The parts with their playback URLs, so the shell can change parts after
   * this page unmounts (a mini-player seek across a boundary, or the end of a
   * part with no page to run the handoff).
   */
  const sessionParts = useMemo(() => {
    const ready = readyByIndex(job?.segments);
    return spans.map((span) => {
      const segment = ready.get(span.index);
      return segment ? { ...span, url: `/api/storage/${segment.path}` } : span;
    });
  }, [spans, job?.segments]);
  useEffect(() => {
    reportSession({
      active: sessionActive,
      jobId: sessionActive ? id : null,
      title: sessionMeta.title,
      artist: sessionMeta.artist ?? null,
      album: sessionMeta.album ?? null,
      duration: sessionDuration,
      position: sessionPosition,
      elementOffset: bookClock ? elementClockOffset(spans, segmentIndex) : 0,
      parts: sessionParts,
      fullUrl: job?.status === "ready" && job.audio_url ? versionedAudioUrl(job.audio_url, job.updated_at) : null,
      seekable: sessionActive && !isStreamMode,
      play: () => {
        const audio = audioRef.current;
        if (!audio) return;
        const playing = listenerPlayIntent(audio);
        if (!playing) togglePlayback();
      },
      pause: pausePlayback,
      seek: bookClock ? seekAbsolute : handleScrubCommit,
      skip: handleSkip,
      chapter: chapterNav ? (direction) => skipTo(direction === "previous" ? view.previous : view.next) : null,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    reportSession,
    detachSession,
    id,
    sessionActive,
    sessionMeta.title,
    sessionMeta.artist,
    sessionMeta.album,
    sessionDuration,
    sessionPosition,
    job?.status,
    job?.audio_url,
    job?.updated_at,
    isStreamMode,
    bookClock,
    currentTime,
    segmentIndex,
    spans,
    sessionParts,
    chapterNav,
    view.previous,
    view.next,
  ]);

  // Leaving this page stops the shell calling back into a page that is gone.
  // It does not stop the audio: the element, the metadata, and the handlers
  // stay in the root-layout shell, which is what keeps the Android
  // notification alive while the listener is in another app.
  useEffect(() => detachSession, [detachSession]);

  const smoothedEtaLabel = useSmoothedEtaLabel(
    job ?? { id: "", eta_seconds: null, eta_label: null, eta_state: null }
  );

  const shownBookmarks = useMemo(
    () => sortBookmarksByClock(jobBookmarks.bookmarks, spans),
    [jobBookmarks.bookmarks, spans]
  );

  const saveBookmark = () => {
    if (!audioUrl || isStreamMode) return;
    const audio = audioRef.current;
    const element =
      audio && Number.isFinite(audio.currentTime) ? audio.currentTime : currentTime;
    const mapped = bookTimeFromElement({
      mode: onSectionFile ? "section" : "full",
      elementSeconds: element,
      sectionIndex: onSectionFile ? segmentIndex : null,
      spans,
    });
    const positionSeconds = mapped.absolute ? mapped.seconds : Math.max(0, element);
    const sectionIndex = mapped.absolute ? null : onSectionFile ? segmentIndex : null;
    void jobBookmarks.save(
      { positionSeconds, sectionIndex, label: null },
      jobBookmarks.bookmarks.map((row) => bookmarkOnAbsoluteClock(row, spans))
    );
  };

  const jumpToBookmark = (bookmark: JobBookmark) => {
    if (isStreamMode) return;
    const absolute = absoluteBookmarkSeconds(bookmark, spans);
    if (absolute != null && (bookClock || liveSessionAttached(audioRef.current))) {
      seekAbsolute(absolute);
      return;
    }
    const seconds = Math.max(0, absolute ?? bookmark.positionSeconds);
    if (absolute == null && bookmark.sectionIndex != null) {
      const seg = readyByIndex(job?.segments).get(bookmark.sectionIndex);
      if (!seg) return;
      const onSection =
        Boolean(audioUrl?.includes("/sections/")) && segmentIndex === bookmark.sectionIndex;
      const audio = audioRef.current;
      rememberBookRef.current(seconds, "seek", bookmark.sectionIndex);
      if (onSection && audio && audio.readyState >= 1) {
        clearPendingSeekRef.current();
        lastRequestedSeekRef.current = seconds;
        audio.currentTime = seconds;
        setCurrentTime(seconds);
        if (audio.paused) startAudio(audio, { gesture: true });
        return;
      }
      armPendingSeekRef.current({
        seconds,
        fraction: 0,
        bookSeconds: null,
        sectionIndex: bookmark.sectionIndex,
      });
      playAfterLoadRef.current = true;
      markGesturePlay();
      setSegmentIndex(bookmark.sectionIndex);
      setCurrentTime(seconds);
      if (audio) {
        audio.src = `/api/storage/${seg.path}`;
        startAudio(audio, { gesture: true });
      }
      setAudioUrl(`/api/storage/${seg.path}`);
      return;
    }
    rememberBookRef.current(seconds, "seek", null);
    const full = job?.audio_url ? versionedAudioUrl(job.audio_url, job.updated_at) : null;
    if (!full) return;
    const onFull = audioUrl != null && !audioUrl.includes("/sections/");
    const audio = audioRef.current;
    if (!onFull || !audio || audio.readyState < 1) {
      armPendingSeekRef.current({ seconds, fraction: 0, bookSeconds: seconds });
      playAfterLoadRef.current = true;
      markGesturePlay();
      setCurrentTime(seconds);
      if (audio) {
        if (!onFull) audio.src = full;
        startAudio(audio, { gesture: true });
      }
      if (!onFull) setAudioUrl(full);
      return;
    }
    clearPendingSeekRef.current();
    lastRequestedSeekRef.current = seconds;
    audio.currentTime = seconds;
    setCurrentTime(seconds);
    if (!audio.error) setNotice(null);
    if (audio.paused) startAudio(audio, { gesture: true });
  };

  const bookmarkControl = (
    <PlayerBookmarks
      bookmarks={shownBookmarks}
      disabled={isStreamMode || !audioUrl}
      pending={jobBookmarks.pending}
      notice={jobBookmarks.notice}
      noticeText={jobBookmarks.noticeText}
      placeLabel={(bookmark) => bookmarkClockLabel(bookmark, spans)}
      onSave={saveBookmark}
      onJump={jumpToBookmark}
      onRemove={(bookmarkId) => {
        void jobBookmarks.remove(bookmarkId);
      }}
    />
  );

  if (error) {
    return (
      <div className="max-w-2xl mx-auto pt-8 pb-20 text-center space-y-4">
        <h1
          className="font-serif text-3xl tracking-tight text-foreground"
          style={{ fontWeight: 300 }}
        >
          {error}
        </h1>
        <Link
          href={LIBRARY_HREF}
          prefetch={PREFETCH_SCREEN}
          className="inline-flex min-h-11 items-center text-sm text-muted-foreground hover:text-foreground transition-colors"
        >
          Library
        </Link>
      </div>
    );
  }

  if (!job) {
    return <PlayerLoadingShell />;
  }

  const narration = generationStatus({
    status: job.status,
    jobKind: isStreamMode ? "stream" : job.job_kind,
    catalogVoiceId: job.catalog_voice_id,
    generationStartedAt: job.generation_started_at,
    firstSectionAt: job.first_section_at,
    audioUrl: job.audio_url,
    currentSection: job.current_section,
    totalSections: job.total_sections,
    segments: job.segments,
    etaLabel: smoothedEtaLabel,
    etaState: job.eta_state,
    waitingForText: job.waiting_for_text,
    downloadPreparing: job.download_preparing,
  });
  const statusLine = narration.activity
    ? (narration.percent ?? 0) > 0 ? narration.line : null
    : playerStatusLine(job, narration.line);
  const showFocus = Boolean(focusTranscript && timedTranscript);
  const showPlay = playerShowsPlay(job.status);

  return (
    <div className="mx-auto w-full max-w-3xl pt-8 pb-20 font-sans md:pt-6 md:pb-12">
      {/* Back button */}
      <Link
        href={LIBRARY_HREF}
        prefetch={PREFETCH_SCREEN}
        className="tap inline-flex items-center gap-2 text-xs text-muted-foreground hover:text-foreground transition-colors mb-8 md:mb-4"
      >
        <ArrowLeft aria-hidden="true" className="w-3.5 h-3.5" />
        Library
      </Link>

      <div className="md:flex md:min-h-[min(32rem,calc(100dvh-14rem))] md:flex-col md:justify-center">
        <div className="mb-10 space-y-2 text-center md:mb-14">
        <div className="flex min-w-0 items-start justify-center gap-1 px-4">
          <EditableBookTitle
            jobId={job.id}
            title={job.book_title}
            onRenamed={(title) =>
              setJob((prev) => (prev ? { ...prev, book_title: title } : prev))
            }
            inputClassName={cn(
              "text-center font-serif tracking-tight",
              bookTitleHeadingClass(job.book_title)
            )}
          >
            <h1
              // A long title steps down rather than running off a phone
              // screen, and always wraps on a space instead of mid-word.
              className={cn(
                "min-w-0 max-w-full wrap-break-word font-serif tracking-tight text-balance text-foreground",
                bookTitleHeadingClass(job.book_title)
              )}
              style={{ fontWeight: 300 }}
              title={job.book_title}
            >
              {job.book_title}
            </h1>
          </EditableBookTitle>
        </div>
        {job.voice_name ? (
          <p className="text-sm text-muted-foreground font-serif">{job.voice_name}</p>
        ) : null}
        {chapterNav && view.line ? (
          <NowPlayingLine line={view.line} open={chaptersOpen} onToggle={toggleChapters} />
        ) : null}
        <GenerationSubtitle activity={narration.activity} line={statusLine} announce={!showFocus} />
        {job.status === "failed" ? (
          <p className="text-xs text-muted-foreground" role="alert">
            {customerBookStatus(job.error_message, "failed") ?? UX.failed}
          </p>
        ) : job.status !== "cancelled" && customerBookStatus(job.warning, job.status) ? (
          <p className="text-xs text-muted-foreground" role="status">
            {customerBookStatus(job.warning, job.status)}
          </p>
        ) : null}
        {narration.showStop ? (
          <div className="space-y-1">
            <button
              type="button"
              disabled={stopping}
              onClick={async () => {
                setStopping(true);
                setStopErrorJobId(null);
                try {
                  const response = await fetch(`/api/jobs/${job.id}/cancel`, { method: "POST" });
                  if (!response.ok) throw new Error(String(response.status));
                  const current = jobRef.current;
                  if (current?.id === job.id) setJob(commitUserStop(jobRef, current));
                } catch {
                  setStopErrorJobId(job.id);
                } finally {
                  setStopping(false);
                }
              }}
              className="tap text-xs text-muted-foreground hover:text-foreground disabled:opacity-40"
            >
              {stopping ? "Stopping…" : "Stop"}
            </button>
            {stopErrorJobId === job.id ? (
              <p role="alert" className="text-sm text-destructive">Couldn&apos;t stop generation. Try again.</p>
            ) : null}
          </div>
        ) : null}
        {seekNotice || (!autoplayBlocked && notice) ? (
          <p className="text-xs text-muted-foreground" role="status">
            {seekNotice ?? notice}
          </p>
        ) : null}
        {autoplayBlocked && !seekNotice ? (
          <p className="text-sm font-medium text-foreground" role="status">
            {AUTOPLAY_BLOCKED_NOTICE}
          </p>
        ) : null}
      </div>

      {(forceStream || job.job_kind === "stream") && (
        <div className="mb-8 text-center space-y-2">
          {streamEnded ? (
            <p className="text-xs text-muted-foreground">{UX.listeningPaused}</p>
          ) : null}
          <button
            type="button"
            disabled={spawningTakehome}
            onClick={handleSpawnTakehome}
            className="tap text-sm text-muted-foreground hover:text-foreground transition-colors disabled:opacity-40"
          >
            {spawningTakehome ? UX.fullBookStarted : UX.saveFullBook}
          </button>
        </div>
      )}

      <div className={cn("flex flex-col items-center gap-8 md:gap-10", showTranscript && !focusTranscript ? "mb-4" : "mb-8")}>
        {showPlay ? (
        <PlayerTransport
          audioReady={Boolean(audioUrl)}
          playing={liveSeekPlaying ?? isPlaying}
          emphasizePlay={autoplayBlocked}
          skipDisabled={isStreamMode}
          showChapters={chapterNav}
          previousDisabled={!view.previous}
          nextDisabled={!view.next}
          onToggle={() => {
            void togglePlayback();
          }}
          onSkip={handleSkip}
          onPrevious={() => skipTo(view.previous)}
          onNext={() => skipTo(view.next)}
        />
        ) : null}

        {showPlay && audioUrl ? (
          <>
            <PlayerSeekGroup
              currentTime={shownTime}
              duration={bookClock ? bookDuration : playDuration}
              disabled={isStreamMode}
              fineVisible={preciseSeek}
              onFineVisibleChange={setPreciseSeek}
              ticks={chapterNav ? view.ticks : undefined}
              chapterLabel={chapterNav ? view.dragLabel : null}
              onScrub={handleScrub}
              onScrubCommit={handleScrubCommit}
              onScrubActiveChange={(active) => {
                setIsDragging(active);
                if (!active) setScrubBookTime(null);
              }}
            />
            <div className="flex items-center justify-center gap-1">
              {focusTranscript && transcript ? null : bookmarkControl}
              <PlayerSpeedControl
                speed={speed}
                onSpeedChange={applySpeed}
              />
            </div>
          </>
        ) : null}
        <div className="flex items-center justify-center gap-4">
        <button
          type="button"
          aria-expanded={showTranscript}
          onClick={() => {
            void openTranscript();
          }}
          className="tap text-xs text-muted-foreground/70 hover:text-foreground transition-colors"
        >
          {showTranscript ? "Hide transcript" : "Transcript"}
        </button>
        {studioEnabled && job.job_kind !== "stream" ? (
          <button
            type="button"
            id="studio-trigger"
            aria-expanded={studioOpen}
            aria-controls={studioOpen ? "studio-sheet" : undefined}
            onClick={() => setStudioOpen(true)}
            className="tap inline-flex min-h-11 items-center text-xs text-muted-foreground/70 hover:text-foreground transition-colors"
          >
            Studio
          </button>
        ) : null}
        </div>
        </div>
      </div>

      {/* The focus overlay carries its own copy, so the page panel steps aside. */}
      {showTranscript && !focusTranscript ? (
        <div className="mt-1 mb-8">
          {transcriptError ? (
            <p role="status" className="text-center text-sm text-muted-foreground">
              Couldn&apos;t refresh the transcript. <button type="button" onClick={() => setTranscriptRetry((n) => n + 1)}>Retry transcript</button>
            </p>
          ) : null}
          {!transcript && transcriptLoading ? (
            <p className="text-center text-sm text-muted-foreground">Opening…</p>
          ) : timedTranscript ? (
            <ReadAlongTranscript
              document={timedTranscript}
              onSeek={!showPlay || isStreamMode || !audioUrl ? undefined : seekToChar}
              onToggleFullscreen={() => setFocus(true)}
              position={readAlongPosition}
              audioRef={audioRef}
              liveHold={transcriptLiveHold}
              liveSource={audioUrl}
              studioJobId={
                studioEnabled && job.job_kind !== "stream" ? job.id : undefined
              }
            />
          ) : null}
        </div>
      ) : null}

      {focusTranscript && timedTranscript ? (
        <ReadAlongFocus
          document={timedTranscript}
          position={readAlongPosition}
          audioRef={audioRef}
          liveHold={transcriptLiveHold}
          liveSource={audioUrl}
          onSeek={!showPlay || isStreamMode || !audioUrl ? undefined : seekToChar}
          playback={showPlay}
          playing={liveSeekPlaying ?? isPlaying}
          speed={speed}
          currentTime={shownTime}
          duration={bookClock ? bookDuration : playDuration}
          streamMode={isStreamMode}
          onToggle={() => {
            void togglePlayback();
          }}
          onClose={() => setFocus(false)}
          onSkip={handleSkip}
          onScrub={handleScrub}
          onScrubCommit={handleScrubCommit}
          onScrubActiveChange={(active) => {
            setIsDragging(active);
            if (!active) setScrubBookTime(null);
          }}
          onSpeedChange={applySpeed}
          bookmarkControl={bookmarkControl}
        />
      ) : null}

      <PlayerChapterSheet
        open={chaptersOpen && chapterNav}
        rows={view.rows}
        activeId={view.activeId}
        activePartId={view.activePartId}
        onClose={toggleChapters}
        onSeek={openChapter}
      />

      {/* Segment playlist while the book is still generating, or when it has no chapters */}
      {!chapterNav &&
        (job.status !== "ready" || forceSegments) &&
        job.segments?.some((s) => s.status === "ready") &&
        !forceStream &&
        job.job_kind !== "stream" && (
        <div className="mt-6">
          <button
            type="button"
            aria-expanded={showSections}
            onClick={() => setShowSections(!showSections)}
            className="w-full py-3 text-xs text-muted-foreground hover:text-foreground transition-colors"
          >
            <span className="inline-flex items-center gap-2">
              <List aria-hidden="true" className="w-3.5 h-3.5" />
              {showSections ? "Hide parts" : "Parts"}
            </span>
          </button>

          {showSections && (
            <div className="max-h-64 overflow-y-auto space-y-1 mt-2">
              {Array.from({ length: job.total_sections || job.segments.length }, (_, index) => {
                const seg = [...job.segments!]
                  .sort((a, b) => a.index - b.index)
                  .find((s) => s.index === index);
                const isReady = Boolean(seg && seg.status === "ready");
                const canPlayRow = partRowCanPlay(job.status, isReady);
                const span = spans.find((item) => item.index === index);
                const isCurrent = liveAttached
                  ? Boolean(
                      span &&
                        currentTime + 0.05 >= span.startSeconds &&
                        currentTime < span.startSeconds + Math.max(span.durationSeconds, 0.05)
                    )
                  : Boolean(seg && audioUrl?.includes(seg.path));
                return (
                    <button
                      key={index}
                      onClick={() => {
                        if (!canPlayRow || !seg) return;
                        const rowSpan = spans.find((item) => item.index === seg.index);
                        const audio = audioRef.current;
                        const target = rowSpan?.startSeconds ?? 0;
                        if (audio && liveSessionAttached(audio)) {
                          seekLive(audio, target, true, { index: seg.index }, !rowSpan);
                          return;
                        }
                        if (rowSpan) pinSection(rowSpan.index, rowSpan.startSeconds);
                        playbackResume.remember({ positionSeconds: 0, sectionIndex: seg.index }, "track");
                        confirmedPlayheadRef.current = target;
                        const nextUrl = playbackUrlForStatus(job.status, `/api/storage/${seg.path}`);
                        if (!nextUrl) return;
                        armPendingSeekRef.current({
                          seconds: 0,
                          fraction: 0,
                          bookSeconds: rowSpan ? rowSpan.startSeconds : null,
                          sectionIndex: seg.index,
                        });
                        waitingForNextRef.current = false;
                        setSegmentIndex(index);
                        setCurrentTime(0);
                        playAfterLoadRef.current = true;
                        markGesturePlay();
                        if (audioUrl === nextUrl && audio) {
                          audio.currentTime = 0;
                          startAudio(audio, { gesture: true });
                        } else {
                          if (audio) {
                            audio.src = nextUrl;
                            startAudio(audio, { gesture: true });
                          }
                          setAudioUrl(nextUrl);
                        }
                      }}
                      data-testid={`player-part-${index}`}
                      disabled={!canPlayRow}
                      className={`w-full text-left px-3 py-2.5 rounded text-sm transition-all flex items-center gap-3 ${
                        isCurrent && canPlayRow
                          ? "bg-primary/10 text-primary font-medium"
                          : canPlayRow
                            ? "text-muted-foreground hover:text-foreground hover:bg-accent"
                            : "text-muted-foreground/40 cursor-not-allowed"
                      }`}
                    >
                      <span className="flex-1">
                        {partRowLabel(job.status, isReady)}
                      </span>
                      {isCurrent && isPlaying && (
                        <span className="flex gap-0.5 items-end h-3">
                          <span className="w-0.5 h-2 bg-primary animate-pulse" />
                          <span className="w-0.5 h-3 bg-primary animate-pulse" style={{ animationDelay: "0.15s" }} />
                          <span className="w-0.5 h-1.5 bg-primary animate-pulse" style={{ animationDelay: "0.3s" }} />
                        </span>
                      )}
                    </button>
                  );
                })}
            </div>
          )}
        </div>
      )}

      {/* Download button — ready jobs or any with ready segments */}
      {(job.status === "ready" || job.segments?.some((s) => s.status === "ready")) &&
        job.job_kind !== "stream" && (
        <div className="mt-10 text-center">
          <button
            type="button"
            onClick={handleDownload}
            className="tap text-sm text-muted-foreground hover:text-foreground transition-colors"
          >
            Download
          </button>
        </div>
      )}
      {studioEnabled ? (
        <StudioPanel
          jobId={job.id}
          open={studioOpen}
          onClose={closeStudio}
          currentSectionIndex={segmentIndex}
          onSeekSection={(index) => {
            const span = spans.find((item) => item.index === index);
            if (!span) return;
            handleScrubCommit(span.startSeconds);
          }}
        />
      ) : null}
    </div>
  );
}
