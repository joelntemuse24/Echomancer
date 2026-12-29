import { JOB_POLL_MIN_MS } from "@/lib/player/poll-schedule";
import { RESUME_EDGE_SECONDS } from "@/lib/player/playback-position";
import {
  chooseLiveTransport,
  evictionEnd,
  LIVE_AHEAD_SECONDS,
  liveAttachAllowed,
  liveSectionHold,
  pendingSegmentUris,
  playlistDurationSeconds,
  sectionEndedJoinsLive,
  readHlsPlaylist,
  segmentWindow,
  seekTargetIfCovered,
  shouldResumeLive,
  type LiveSegment,
  type LiveTransport,
} from "@/lib/player/live-playlist";

type SourceBufferLike = {
  mode: string;
  updating: boolean;
  /** Book time of the next append. Sequence mode continues from here. */
  timestampOffset?: number;
  appendBuffer(data: Uint8Array): void;
  abort?(): void;
  remove?(start: number, end: number): void;
  addEventListener(
    type: "updateend" | "error",
    listener: () => void,
    options?: { once?: boolean }
  ): void;
};

type MediaSourceLike = {
  readyState: string;
  addSourceBuffer(type: string): SourceBufferLike;
  endOfStream(): void;
  addEventListener(type: "sourceopen", listener: () => void, options?: { once?: boolean }): void;
};

type SourceCtor = {
  isTypeSupported?: (type: string) => boolean;
  new (): MediaSourceLike;
};

type Session = {
  jobId: string;
  url: string;
  transport: LiveTransport;
  /** Segment URIs whose append has finished, in order. */
  appended: string[];
  mediaSource?: MediaSourceLike;
  buffer?: SourceBufferLike;
  resumeAt: number;
  /** Seek, then play. A pause before that seek lands clears this. */
  play: boolean;
  /** The listener paused. An underrun must not press play. */
  hold: boolean;
  resumed: boolean;
  watching: boolean;
  /** The playlist has ENDLIST. The source stays open until the playhead arrives. */
  complete: boolean;
  closed: boolean;
  revoked: boolean;
  /** Element src before this session replaced it. Restored when no audio lands. */
  previousSrc?: string;
  /** Playhead and play state from before that replacement. A reload starts at 0. */
  previousTime?: number;
  keepPlaying?: boolean;
  onGrow?: () => void;
  onEnd?: () => void;
  onAhead?: () => void;
  /** Segment list from the last playlist read. The append window grows with the playhead. */
  segments: LiveSegment[];
  sectionParts?: boolean;
  playlistUrl: string;
  extending: boolean;
  /** When the playlist was last read. A growing book is not re-fetched on every tick. */
  fetchedAt: number;
  seek?: { at: number; play: boolean };
};

const sessions = new WeakMap<HTMLAudioElement, Session>();

export function pendingLiveSeek(audio: HTMLAudioElement | null): { at: number; play: boolean } | undefined {
  return audio ? sessions.get(audio)?.seek : undefined;
}

export function cancelLiveSeek(audio: HTMLAudioElement): void {
  const session = sessions.get(audio);
  if (session?.seek) {
    session.seek = undefined;
    session.play = false;
  }
}
/**
 * Play or pause the listener asked for, including before a session exists.
 * The attach that replaces the section file reads this, because `paused`
 * flips back when that load aborts the pending `play()`.
 */
const playIntent = new WeakMap<HTMLAudioElement, boolean>();
const playIntentVersions = new WeakMap<HTMLAudioElement, number>();
const turns = new WeakMap<HTMLAudioElement, Promise<unknown>>();
/** Bumped by every release, including one that finds no session yet. */
const attachTokens = new WeakMap<HTMLAudioElement, number>();
/** The job the element is polling. A different job invalidates the previous poll. */
const activeJob = new WeakMap<HTMLAudioElement, string>();
/**
 * Book time a navigation left the live element for, for that job only.
 * A later poll of the same job must not attach at an older playhead, and
 * must not attach until the playlist covers this time.
 */
const departedAt = new WeakMap<
  HTMLAudioElement,
  { jobId: string; at: number; bufferedEnd: number }
>();

export function liveSessionAttached(audio: HTMLAudioElement | null): boolean {
  return Boolean(audio && sessions.has(audio));
}

/** The playlist's own clock, only when each part is a complete section. */
export function liveTranscriptParts(audio: HTMLAudioElement | null): readonly LiveSegment[] | null {
  const session = audio ? sessions.get(audio) : undefined;
  return session?.sectionParts ? session.segments : null;
}

/** Captured when a poll starts. Release changes it, so that poll must stop. */
export function liveAttachToken(audio: HTMLAudioElement): number {
  return attachTokens.get(audio) ?? 0;
}

function bumpAttachToken(audio: HTMLAudioElement): void {
  attachTokens.set(audio, liveAttachToken(audio) + 1);
}

/**
 * The listener moved on the live element. A later append must not seek back
 * to the position from the first attach. `placed` is false when the target
 * is still past the buffer: the landing seek then uses this time.
 */
export function retargetLiveResume(
  audio: HTMLAudioElement | null,
  at: number,
  placed: boolean
): void {
  if (!audio) return;
  const session = sessions.get(audio);
  if (!session) return;
  session.resumeAt = Number.isFinite(at) ? Math.max(0, at) : 0;
  if (placed) {
    session.resumed = true;
    session.play = false;
  }
}

/** A pause or play, including one that happens before any live session exists. */
export function setLivePlayIntent(audio: HTMLAudioElement | null, play: boolean): void {
  if (!audio) return;
  playIntentVersions.set(audio, (playIntentVersions.get(audio) ?? 0) + 1);
  if (play) playIntent.set(audio, true);
  else playIntent.delete(audio);
  const session = sessions.get(audio);
  if (!session) return;
  if (session.seek) session.seek.play = play;
  session.play = play;
  session.hold = !play;
}

/** The listener asked to play and has not paused, changed section, or changed book. */
export function listenerWantsPlayback(audio: HTMLAudioElement | null): boolean {
  return Boolean(audio && playIntent.get(audio) === true);
}

function clearPlayIntent(audio: HTMLAudioElement): void {
  playIntent.delete(audio);
}

/** `opts.play` or a click that landed before this session existed. */
function wantedPlay(
  audio: HTMLAudioElement,
  requested: boolean | undefined,
  listenerPaused: boolean
): boolean {
  if (listenerPaused) return false;
  return requested === true || playIntent.get(audio) === true;
}

function mayRestart(session: Session, listenerPaused: boolean, requested: boolean | undefined): boolean {
  if (listenerPaused || session.hold) return false;
  return !session.seek && requested !== false;
}

/**
 * The listener left the live element for a section. `leftAt` is the book
 * time they moved to. An in-flight poll stops. A later poll keeps that
 * section.
 */
export function releaseLiveSession(audio: HTMLAudioElement | null, leftAt?: number): void {
  if (!audio) return;
  bumpAttachToken(audio);
  clearPlayIntent(audio);
  const session = sessions.get(audio);
  const jobId = session?.jobId ?? activeJob.get(audio);
  if (typeof leftAt === "number" && Number.isFinite(leftAt) && jobId) {
    departedAt.set(audio, {
      jobId,
      at: Math.max(0, leftAt),
      bufferedEnd: liveBufferedSeconds(audio),
    });
  }
  if (!session) return;
  dropSession(audio, session);
}

/** The element is now playing a different book. The previous book's poll, departure, and pause do not apply. */
function adoptJob(audio: HTMLAudioElement, jobId: string): void {
  const previous = activeJob.get(audio);
  if (previous === jobId) return;
  if (previous != null) {
    bumpAttachToken(audio);
    clearPlayIntent(audio);
    const left = departedAt.get(audio);
    if (!left || left.jobId !== jobId) departedAt.delete(audio);
    const session = sessions.get(audio);
    if (session && session.jobId !== jobId) dropSession(audio, session);
  }
  activeJob.set(audio, jobId);
}

function staleAttach(audio: HTMLAudioElement, token: number): boolean {
  return liveAttachToken(audio) !== token;
}

/**
 * Drop a session this poll created after the listener had already left.
 * Leave a src the listener has since replaced.
 */
function abandonStaleAttach(
  audio: HTMLAudioElement,
  session: Session | undefined,
  assignedUrl: string | null,
  previousSrc: string
): void {
  if (session && sessions.get(audio) === session) dropSession(audio, session);
  if (assignedUrl && audio.src === assignedUrl) audio.src = previousSrc;
}

function serial<T>(audio: HTMLAudioElement, fn: () => Promise<T>): Promise<T> {
  const prev = turns.get(audio) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  turns.set(
    audio,
    run.then(
      () => undefined,
      () => undefined
    )
  );
  return run;
}

function constructors(): { managed: SourceCtor | null; media: SourceCtor | null } {
  const host = globalThis as typeof globalThis & {
    ManagedMediaSource?: SourceCtor;
    MediaSource?: SourceCtor;
  };
  return {
    managed: host.ManagedMediaSource ?? null,
    media: host.MediaSource ?? null,
  };
}

function waitOpen(source: MediaSourceLike): Promise<void> {
  if (source.readyState === "open") return Promise.resolve();
  return new Promise((resolve) => {
    source.addEventListener("sourceopen", () => resolve(), { once: true });
  });
}

function isQuotaError(err: unknown): boolean {
  return err instanceof Error && (err.name === "QuotaExceededError" || /quota/i.test(err.message));
}

const APPEND_TIMEOUT_MS = 8_000;

function bufferEvent(buffer: SourceBufferLike): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      try {
        buffer.abort?.();
      } catch {
        /* the buffer was already idle */
      }
      finish(() => reject(new Error("append timed out")));
    }, APPEND_TIMEOUT_MS);
    buffer.addEventListener("updateend", () => finish(resolve), { once: true });
    buffer.addEventListener("error", () => finish(() => reject(new Error("append failed"))), {
      once: true,
    });
  });
}

async function removePlayed(buffer: SourceBufferLike, audio: HTMLAudioElement): Promise<void> {
  const end = evictionEnd(audio.currentTime);
  if (end == null || typeof buffer.remove !== "function") {
    throw Object.assign(new Error("quota"), { name: "QuotaExceededError" });
  }
  const done = bufferEvent(buffer);
  buffer.remove(0, end);
  await done;
}

async function appendChunk(
  buffer: SourceBufferLike,
  bytes: Uint8Array,
  audio: HTMLAudioElement
): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const done = bufferEvent(buffer);
    try {
      buffer.appendBuffer(bytes);
      await done;
      return;
    } catch (err) {
      if (!isQuotaError(err) || attempt === 3) throw err;
      await removePlayed(buffer, audio);
    }
  }
}

/** Seconds the element can play without waiting. Sequence mode's duration is Infinity. */
export function liveBufferedSeconds(audio: HTMLAudioElement | null): number {
  if (!audio) return 0;
  return coveredSeconds(audio);
}

function coveredSeconds(audio: HTMLAudioElement): number {
  const buffered = audio.buffered;
  if (buffered && buffered.length > 0) {
    try {
      return buffered.end(buffered.length - 1);
    } catch {
      /* a detached range list */
    }
  }
  return Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
}

function rangeContains(ranges: TimeRanges | undefined, at: number): boolean {
  if (!ranges) return false;
  for (let index = 0; index < ranges.length; index++) {
    if (at >= ranges.start(index) && at < ranges.end(index)) return true;
  }
  return false;
}

function seekableLivePoint(audio: HTMLAudioElement, session: Session, at: number): boolean {
  return rangeContains(audio.buffered, at) ||
    (session.transport === "hls" && rangeContains(audio.seekable, at));
}

function startKeptPlayback(audio: HTMLAudioElement, session: Session): void {
  if (!session.play) return;
  session.play = false;
  void audio.play().catch(() => undefined);
}

function maybeResume(audio: HTMLAudioElement, session: Session): void {
  if (session.resumed || session.seek) return;
  const covered = coveredSeconds(audio);
  const at = seekTargetIfCovered(session.resumeAt, covered);
  if (at == null) {
    // The listener was already at the start. Play once the buffer has audio.
    if (session.play && !(session.resumeAt > 0.05) && covered > 0.05) {
      session.resumed = true;
      startKeptPlayback(audio, session);
    }
    return;
  }
  session.resumed = true;
  try {
    audio.currentTime = at;
  } catch {
    session.resumed = false;
    return;
  }
  startKeptPlayback(audio, session);
}

/** Book time of the last appended segment. A buffer that started mid-book includes that start. */
function appendedBookEnd(session: Session): number {
  const first = session.appended[0];
  if (!first) return 0;
  let sum = 0;
  let seen = false;
  for (const segment of session.segments) {
    const length = Number.isFinite(segment.seconds) ? Math.max(0, segment.seconds) : 0;
    if (segment.uri === first) seen = true;
    if (!seen) {
      sum += length;
      continue;
    }
    if (!session.appended.includes(segment.uri)) break;
    sum += length;
  }
  return sum;
}

/**
 * Keep appending a short window ahead of the playhead. A job poll is not
 * required: once the published length stops changing, timeupdate is what
 * fetches the next segments. Near the end of a book that is still being
 * written, the playlist is read again so a section mastered after the page
 * unmounted still joins this element.
 */
function watchAhead(audio: HTMLAudioElement, session: Session): void {
  if (session.onAhead || session.transport === "hls") return;
  const onAhead = () => {
    if (sessions.get(audio) !== session || session.extending || session.closed || session.seek) return;
    const have = appendedBookEnd(session);
    const at = Math.max(
      Number.isFinite(audio.currentTime) ? audio.currentTime : 0,
      session.resumeAt
    );
    const published = playlistDurationSeconds(session.segments);
    const nearEnd = !session.complete && at + LIVE_AHEAD_SECONDS + 0.5 >= published;
    const stale = !session.complete && Date.now() - session.fetchedAt >= JOB_POLL_MIN_MS;
    if (nearEnd || stale) {
      if (Date.now() - session.fetchedAt < JOB_POLL_MIN_MS) return;
    } else if (have + 0.5 >= at + LIVE_AHEAD_SECONDS || have + 0.5 >= published) {
      return;
    }
    session.extending = true;
    void syncLivePlayback({
      audio,
      playlistUrl: session.playlistUrl,
      jobId: session.jobId,
      resumeAt: Math.max(session.resumeAt, at),
      play: false,
      listenerPaused: session.hold,
    }).catch(() => undefined).finally(() => {
      session.extending = false;
    });
  };
  session.onAhead = onAhead;
  audio.addEventListener("timeupdate", onAhead);
}

/**
 * The shell's clock once the page is gone. A live element is already on the
 * book clock: its buffered end is the generated stream, and a section offset
 * must not be added on top.
 */
export function shellMediaClock(input: {
  live: boolean;
  elementSeconds: number;
  elementDuration: number;
  bufferedSeconds: number;
  bookOffset: number;
}): { position: number; duration: number } {
  const element = Number.isFinite(input.elementSeconds) ? Math.max(0, input.elementSeconds) : 0;
  const offset = Number.isFinite(input.bookOffset) ? Math.max(0, input.bookOffset) : 0;
  const file =
    Number.isFinite(input.elementDuration) && input.elementDuration > 0 ? input.elementDuration : 0;
  if (input.live) {
    const buffered =
      Number.isFinite(input.bufferedSeconds) && input.bufferedSeconds > 0
        ? input.bufferedSeconds
        : 0;
    return { position: element, duration: buffered > 0 ? buffered : file };
  }
  return { position: element + offset, duration: file + offset };
}

/** Seconds the published EVENT playlist covers. Zero when no live session is attached. */
export function livePublishedSeconds(audio: HTMLAudioElement | null): number {
  if (!audio) return 0;
  const session = sessions.get(audio);
  if (!session) return 0;
  return playlistDurationSeconds(session.segments);
}

/** Playable length. A live buffer's duration is Infinity; the published playlist is the scrubber. */
export function playbackMediaSeconds(audio: HTMLAudioElement): number {
  if (liveSessionAttached(audio)) {
    const published = livePublishedSeconds(audio);
    const buffered = liveBufferedSeconds(audio);
    const shown = Math.max(published, buffered);
    if (shown > 0) return shown;
  }
  const duration = audio.duration;
  return Number.isFinite(duration) && duration > 0 ? duration : 0;
}

/**
 * Read the playlist again and append whatever has been mastered since the
 * last read. The player page is not required: the shell calls this when the
 * element reaches the end of the bytes it already has.
 */
export function extendLivePlayback(audio: HTMLAudioElement): void {
  const session = sessions.get(audio);
  if (!session || session.extending || session.closed || session.seek) return;
  session.extending = true;
  const at = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
  const play = audio.ended ? !session.hold : !audio.paused;
  void syncLivePlayback({
    audio,
    playlistUrl: session.playlistUrl,
    jobId: session.jobId,
    resumeAt: Math.max(session.resumeAt, at),
    play,
    listenerPaused: session.hold,
  }).catch(() => undefined).finally(() => {
    const current = sessions.get(audio);
    if (current) current.extending = false;
  });
}

function watchResume(audio: HTMLAudioElement, session: Session): void {
  if (session.watching) return;
  session.watching = true;
  const onGrow = () => {
    if (sessions.get(audio) !== session) return;
    maybeResume(audio, session);
  };
  session.onGrow = onGrow;
  audio.addEventListener("loadedmetadata", onGrow);
  audio.addEventListener("canplay", onGrow);
  audio.addEventListener("durationchange", onGrow);
  audio.addEventListener("progress", onGrow);
  onGrow();
}

function unwatch(audio: HTMLAudioElement, session: Session): void {
  if (!session.onGrow) return;
  audio.removeEventListener("loadedmetadata", session.onGrow);
  audio.removeEventListener("canplay", session.onGrow);
  audio.removeEventListener("durationchange", session.onGrow);
  audio.removeEventListener("progress", session.onGrow);
  session.onGrow = undefined;
  session.watching = false;
}

/**
 * The page asks for `/api/storage/.../live.m3u8`. `fetch` accepts that path.
 * `new URL(segment, playlist)` does not: a path is not a base, so every
 * segment fetch threw and the failed attach reloaded the section.
 */
export function absoluteFromPlaylist(
  resource: string,
  playlistUrl: string,
  documentHref: string
): string {
  const playlist = new URL(playlistUrl, documentHref);
  return new URL(resource, playlist).toString();
}

function segmentFetchUrl(resource: string, playlistUrl: string): string {
  const href =
    typeof location !== "undefined" && location.href && !location.href.startsWith("about:")
      ? location.href
      : "http://localhost/";
  return absoluteFromPlaylist(resource, playlistUrl, href);
}

/**
 * Putting the section URL back loads it again. Chrome starts that load at
 * 0:00 and paused, which is the playhead jump the listener hears.
 */
function putSectionBack(audio: HTMLAudioElement, session: Session): void {
  const previous = session.previousSrc;
  const liveUrl = session.url;
  const at = session.previousTime ?? 0;
  const play = session.keepPlaying === true;
  dropSession(audio, session);
  if (!(previous && audio.src === liveUrl)) return;
  const apply = () => {
    if (at > 0.05) {
      try {
        if (Math.abs(audio.currentTime - at) > 0.25) audio.currentTime = at;
      } catch {
        /* the range is not seekable until metadata */
      }
    }
    if (play && audio.paused) void audio.play().catch(() => undefined);
  };
  audio.addEventListener("loadedmetadata", apply, { once: true });
  audio.addEventListener("canplay", apply, { once: true });
  audio.src = previous;
  if (audio.readyState >= 1) apply();
}

function dropSession(audio: HTMLAudioElement, session: Session): void {
  if (sessions.get(audio) === session) sessions.delete(audio);
  unwatch(audio, session);
  detachEnd(audio, session);
  detachAhead(audio, session);
  revokeBlob(session);
}

function detachAhead(audio: HTMLAudioElement, session: Session): void {
  if (!session.onAhead) return;
  audio.removeEventListener("timeupdate", session.onAhead);
  session.onAhead = undefined;
}

function detachEnd(audio: HTMLAudioElement, session: Session): void {
  if (!session.onEnd) return;
  audio.removeEventListener("timeupdate", session.onEnd);
  audio.removeEventListener("waiting", session.onEnd);
  session.onEnd = undefined;
}

function revokeBlob(session: Session): void {
  if (session.revoked || !session.url.startsWith("blob:")) return;
  session.revoked = true;
  try {
    URL.revokeObjectURL(session.url);
  } catch {
    /* already revoked */
  }
}

/**
 * The playlist is finished. Leave the source open while the playhead is
 * still inside the buffer. The element closes it: a job poll does not run
 * after Ready, so timeupdate and waiting are what reach the last byte.
 */
function markComplete(session: Session, audio: HTMLAudioElement): void {
  session.complete = true;
  if (session.onEnd) {
    closeIfHeard(session, audio);
    return;
  }
  const onEnd = () => closeIfHeard(session, audio);
  session.onEnd = onEnd;
  audio.addEventListener("timeupdate", onEnd);
  audio.addEventListener("waiting", onEnd);
  onEnd();
}

function closeIfHeard(session: Session, audio: HTMLAudioElement): void {
  if (!session.complete || session.closed) return;
  const covered = coveredSeconds(audio);
  const at = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
  if (!(covered > 0) || at + 1 < covered) return;
  session.closed = true;
  detachEnd(audio, session);
  if (session.mediaSource?.readyState === "open") {
    try {
      session.mediaSource.endOfStream();
    } catch {
      /* already closed */
    }
  }
  revokeBlob(session);
}

function resumeIfStalled(
  audio: HTMLAudioElement,
  listenerPaused: boolean,
  complete: boolean
): void {
  if (
    !shouldResumeLive({
      listenerPaused,
      complete,
      paused: audio.paused,
      ended: audio.ended,
      currentTime: audio.currentTime,
      covered: coveredSeconds(audio),
    })
  ) {
    return;
  }
  const at = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
  if (audio.ended && at > 0.05) {
    try {
      audio.currentTime = at;
    } catch {
      /* the next canplay still has the position */
    }
  }
  void audio.play().catch(() => undefined);
}

const MAX_SEEK_EXTENSION_SECONDS = 90;
const MAX_SEEK_EXTENSION_SEGMENTS = 8;

export type LiveSeekResult =
  | { action: "seek"; at: number; play: boolean }
  | { action: "fallback"; play: boolean; unpublished: boolean }
  | { action: "superseded" };

/** A seek owns its target and transport intent until it lands or a newer seek replaces it. */
export async function seekAttachedLivePart(opts: {
  audio: HTMLAudioElement;
  at: number;
  play: boolean;
}): Promise<LiveSeekResult> {
  const { audio } = opts;
  const session = sessions.get(audio);
  if (!session || !Number.isFinite(opts.at)) return { action: "superseded" };
  const at = Math.max(0, opts.at);
  const published = livePublishedSeconds(audio);
  const end = Math.max(published, coveredSeconds(audio));
  const seek = { at: at === end ? Math.max(0, end - RESUME_EDGE_SECONDS) : at, play: opts.play };
  session.seek = seek;
  setLivePlayIntent(audio, seek.play);
  const latest = () => sessions.get(audio) === session && session.seek === seek &&
    (audio.getAttribute?.("src") || audio.src) === session.url;
  const needsAppend = () =>
    seek.at - appendedBookEnd(session) <= MAX_SEEK_EXTENSION_SECONDS &&
    !seekableLivePoint(audio, session, seek.at) &&
    seek.at >= coveredSeconds(audio) && seek.at < livePublishedSeconds(audio) &&
    session.transport !== "hls" && !session.closed;
  try {
    if (needsAppend()) {
      // The existing append chain is contiguous. Missing bytes behind its end
      // (an eviction or a gap) are served by the caller's file fallback.
      await serial(audio, async () => {
        if (!latest() || !needsAppend()) return;
        await appendLiveWindow(audio, session, seek.at, liveAttachToken(audio), latest);
      });
    }
    if (!latest()) return { action: "superseded" };
    if (seekableLivePoint(audio, session, seek.at)) {
      const before = audio.currentTime;
      audio.currentTime = seek.at;
      if (Math.abs(audio.currentTime - seek.at) <= 0.5) {
        const landed = audio.currentTime;
        retargetLiveResume(audio, landed, true);
        return { action: "seek", at: landed, play: seek.play };
      }
      if (audio.currentTime !== before) audio.currentTime = before;
    }
  } catch {
    if (!latest()) return { action: "superseded" };
  } finally {
    if (session.seek === seek) {
      session.seek = undefined;
      session.play = false;
    }
  }
  return { action: "fallback", play: seek.play, unpublished: seek.at >= published };
}

/**
 * One media source for the whole generation. New sections are appended by
 * a single queue shared with explicit seeks. The element src is set once.
 */
export function syncLivePlayback(opts: {
  audio: HTMLAudioElement;
  playlistUrl: string;
  jobId: string;
  resumeAt: number;
  /**
   * Book time where the section file starts. On a swap the playhead is
   * this plus the element's time, read when the playlist returns.
   */
  sectionStart?: number;
  /** The listener was playing. The seek starts playback; a cold element stays paused. */
  play?: boolean;
  /** Set when the listener paused. An underrun leaves this false. */
  listenerPaused?: boolean;
}): Promise<{
  attached: boolean;
  url: string | null;
  complete: boolean;
  transport: LiveTransport | null;
}> {
  adoptJob(opts.audio, opts.jobId);
  const token = liveAttachToken(opts.audio);
  const playVersion = playIntentVersions.get(opts.audio);
  return serial(opts.audio, () => syncOnce(opts, token, playVersion));
}

/**
 * The captured book time is from before the playlist fetch. On a swap off
 * a section file, the element kept playing, so the position at swap time
 * is the section start plus the time on that file.
 */
function resumeAtForSwap(
  audio: HTMLAudioElement,
  captured: number,
  sectionStart: number | undefined
): number {
  const resumeAt = Number.isFinite(captured) ? Math.max(0, captured) : 0;
  const src = audio.src || "";
  if (!src.includes("/sections/")) return resumeAt;
  const previousTime = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
  const atSwap = Math.max(0, sectionStart ?? 0) + previousTime;
  return atSwap > resumeAt ? atSwap : resumeAt;
}

function leftBehind(
  audio: HTMLAudioElement,
  jobId: string,
  resumeAt: number,
  playlistSeconds: number
): boolean {
  const left = departedAt.get(audio);
  const same = left != null && left.jobId === jobId;
  if (same && resumeAt + 0.25 < left.at) return true;
  const gate = same ? Math.max(resumeAt, left.at) : resumeAt;
  return !liveAttachAllowed(gate, playlistSeconds);
}

function clearDeparture(audio: HTMLAudioElement, jobId: string): void {
  const left = departedAt.get(audio);
  if (left && left.jobId === jobId) departedAt.delete(audio);
}

async function syncOnce(
  opts: {
    audio: HTMLAudioElement;
    playlistUrl: string;
    jobId: string;
    resumeAt: number;
    sectionStart?: number;
    play?: boolean;
    listenerPaused?: boolean;
  },
  token: number,
  playVersion: number | undefined
): Promise<{
  attached: boolean;
  url: string | null;
  complete: boolean;
  transport: LiveTransport | null;
}> {
  const missed = (): {
    attached: false;
    url: null;
    complete: false;
    transport: null;
  } => ({ attached: false, url: null, complete: false, transport: null });
  const response = await fetch(opts.playlistUrl, { credentials: "same-origin", cache: "no-store" });
  if (staleAttach(opts.audio, token)) return missed();
  const current = sessions.get(opts.audio);
  if (!response.ok) {
    return {
      attached: Boolean(current),
      url: current?.url ?? null,
      complete: false,
      transport: current?.transport ?? null,
    };
  }
  const body = await response.text();
  if (staleAttach(opts.audio, token)) return missed();
  const intentChanged = playIntentVersions.get(opts.audio) !== playVersion;
  const playRequest = intentChanged ? playIntent.get(opts.audio) : opts.play;
  const listenerPaused = intentChanged ? !playRequest : opts.listenerPaused === true;
  if (listenerPaused && !current?.seek) clearPlayIntent(opts.audio);
  const playlist = readHlsPlaylist(body);
  const sectionParts = /^#ECH-PARTS:section\r?$/m.test(body);
  const left = departedAt.get(opts.audio);
  const chosen = left != null && left.jobId === opts.jobId;
  const resumeAt = Number.isFinite(opts.resumeAt) ? opts.resumeAt : 0;
  const src = opts.audio.currentSrc || opts.audio.src || "";
  const joinLive = sectionEndedJoinsLive({
    src,
    ended: opts.audio.ended,
    resumeAt,
    playlistSeconds: playlistDurationSeconds(playlist.segments),
  });
  if (
    !current &&
    !joinLive &&
    liveSectionHold({
      src,
      ended: opts.audio.ended,
      resumeAt,
      chosen,
      bufferedEnd: chosen ? left.bufferedEnd : 0,
    })
  ) {
    return { attached: false, url: null, complete: playlist.complete, transport: null };
  }
  if (playlist.segments.length === 0) {
    return {
      attached: Boolean(current),
      url: current?.url ?? null,
      complete: false,
      transport: current?.transport ?? null,
    };
  }
  let session = current;
  if (session && session.jobId !== opts.jobId) {
    dropSession(opts.audio, session);
    const left = departedAt.get(opts.audio);
    if (left && left.jobId !== opts.jobId) departedAt.delete(opts.audio);
    session = undefined;
  }
  if (!session) {
    const resumeAt = resumeAtForSwap(opts.audio, opts.resumeAt, opts.sectionStart);
    const covered = playlistDurationSeconds(playlist.segments);
    if (leftBehind(opts.audio, opts.jobId, resumeAt, covered)) {
      return { attached: false, url: null, complete: playlist.complete, transport: null };
    }
    if (staleAttach(opts.audio, token)) return missed();
    const available = constructors();
    const nativeHls =
      typeof opts.audio.canPlayType === "function" &&
      opts.audio.canPlayType("application/vnd.apple.mpegurl") !== "";
    const transport = chooseLiveTransport({
      managed: Boolean(available.managed),
      managedMpeg: available.managed?.isTypeSupported?.("audio/mpeg") === true,
      mediaSource: Boolean(available.media),
      mediaSourceMpeg: available.media?.isTypeSupported?.("audio/mpeg") === true,
      nativeHls,
    });
    // Safari can play the playlist once it exists and lists a segment.
    // This call is already past that check. Chrome and Firefox stay on the
    // file they have.
    if (transport === "hls") {
      const previousSrc = opts.audio.src;
      opts.audio.src = opts.playlistUrl;
      if (staleAttach(opts.audio, token)) {
        opts.audio.src = previousSrc;
        return missed();
      }
      const play = wantedPlay(opts.audio, playRequest, listenerPaused);
      session = {
        jobId: opts.jobId,
        url: opts.playlistUrl,
        transport,
        appended: [],

        resumeAt,
        play,
        hold: false,
        resumed: false,
        watching: false,
        complete: playlist.complete,
        closed: false,
        revoked: false,
        previousSrc,
        segments: playlist.segments,
        sectionParts,
        playlistUrl: opts.playlistUrl,
        extending: false,
        fetchedAt: Date.now(),
      };
      sessions.set(opts.audio, session);
      if (staleAttach(opts.audio, token)) {
        abandonStaleAttach(opts.audio, session, opts.playlistUrl, previousSrc);
        return missed();
      }
      clearDeparture(opts.audio, opts.jobId);
      watchResume(opts.audio, session);
      maybeResume(opts.audio, session);
      return {
        attached: true,
        url: session.url,
        complete: playlist.complete,
        transport: session.transport,
      };
    }
    if (transport !== "mms" && transport !== "mse") return missed();
    const Ctor = (transport === "mms" ? available.managed : available.media) as SourceCtor;
    const previousSrc = opts.audio.src;
    const previousTime = Number.isFinite(opts.audio.currentTime) ? opts.audio.currentTime : 0;
    // Attach defensively. `isTypeSupported("audio/mpeg")` is the only probe the
    // platform offers, and some Android Chrome builds answer it and then throw
    // from `addSourceBuffer`, or never fire `sourceopen`. An exception here
    // used to leave the element pointed at a dead `blob:` with no session, so
    // every later start looked like a failure. Put the section file back and
    // report a miss instead: the playlist is tried again on the next poll.
    let media: MediaSourceLike;
    let url: string;
    let buffer: SourceBufferLike;
    try {
      media = new Ctor();
      url = URL.createObjectURL(media as unknown as MediaSource);
      if (staleAttach(opts.audio, token)) return missed();
      opts.audio.src = url;
      await waitOpen(media);
      if (staleAttach(opts.audio, token)) {
        abandonStaleAttach(opts.audio, undefined, url, previousSrc);
        try {
          URL.revokeObjectURL(url);
        } catch {
          /* already revoked */
        }
        return missed();
      }
      buffer = media.addSourceBuffer("audio/mpeg");
      try {
        buffer.mode = "sequence";
      } catch {
        /* the implementation's default is already sequence */
      }
    } catch {
      if (previousSrc) opts.audio.src = previousSrc;
      return missed();
    }
    // Read after `src` is replaced. That load aborts the click's play(),
    // and the click may have landed during the fetch or sourceopen.
    const play = wantedPlay(opts.audio, playRequest, listenerPaused);
    const keepPlaying = play || (!opts.audio.paused && !opts.audio.ended);
    session = {
      jobId: opts.jobId,
      url,
      transport,
      appended: [],

      mediaSource: media,
      buffer,

      resumeAt,
      play,
      hold: false,
      resumed: false,
      watching: false,
      complete: false,
      closed: false,
      revoked: false,
      previousSrc,
      previousTime,
      keepPlaying,
      segments: playlist.segments,
      sectionParts,
      playlistUrl: opts.playlistUrl,
      extending: false,
      fetchedAt: Date.now(),
    };
    sessions.set(opts.audio, session);
    if (staleAttach(opts.audio, token)) {
      abandonStaleAttach(opts.audio, session, url, previousSrc);
      return missed();
    }
    clearDeparture(opts.audio, opts.jobId);
    watchResume(opts.audio, session);
  } else if (staleAttach(opts.audio, token)) {
    return missed();
  } else {
    session.segments = playlist.segments;
    session.sectionParts = sectionParts;
    session.playlistUrl = opts.playlistUrl;
    session.fetchedAt = Date.now();
    if (!session.resumed && !session.seek) {
      const next = Number.isFinite(opts.resumeAt) ? Math.max(0, opts.resumeAt) : 0;
      const at = Number.isFinite(opts.audio.currentTime) ? opts.audio.currentTime : 0;
      const playing = !listenerPaused && !opts.audio.paused && !opts.audio.ended;
      session.play = wantedPlay(opts.audio, playRequest, listenerPaused);
      if (listenerPaused) session.hold = true;
      else if (session.play) session.hold = false;
      // Playback already started from the attach. A later poll still has
      // the position it captured before that, and seeking there rewinds.
      if (playing && at > next) {
        session.resumed = true;
        session.resumeAt = at;
      } else {
        session.resumeAt = next;
      }
    }
  }
  watchAhead(opts.audio, session);
  if (session.transport === "hls") {
    maybeResume(opts.audio, session);
    if (!playlist.complete && mayRestart(session, listenerPaused, playRequest)) {
      resumeIfStalled(opts.audio, listenerPaused, false);
    }
    return {
      attached: true,
      url: session.url,
      complete: playlist.complete,
      transport: session.transport,
    };
  }
  const playhead = Math.max(
    Number.isFinite(opts.audio.currentTime) ? opts.audio.currentTime : 0,
    session.resumeAt
  );
  const target = session;
  if (!target.seek || target.appended.length === 0) {
    await appendLiveWindow(opts.audio, target, playhead, token);
  }
  if (staleAttach(opts.audio, token) || sessions.get(opts.audio) !== target) return missed();
  if (target.appended.length === 0) {
    putSectionBack(opts.audio, target);
    return missed();
  }
  if (playlist.complete) markComplete(target, opts.audio);
  if (!playlist.complete && mayRestart(target, listenerPaused, playRequest)) {
    resumeIfStalled(opts.audio, listenerPaused, false);
  }
  maybeResume(opts.audio, target);
  return {
    attached: true,
    url: target.url,
    complete: playlist.complete,
    transport: target.transport,
  };
}

async function appendLiveWindow(
  audio: HTMLAudioElement,
  session: Session,
  playhead: number,
  token: number,
  stillSeeking?: () => boolean
): Promise<void> {
  const buffer = session.buffer;
  if (!buffer || session.closed) return;
  const span = segmentWindow(
    session.segments,
    playhead + LIVE_AHEAD_SECONDS,
    session.appended[0] ?? null,
    playhead
  );
  if (session.appended.length === 0 && span.offset > 0) buffer.timestampOffset = span.offset;
  const missing = pendingSegmentUris(session.appended, span.uris);
  if (stillSeeking && missing.length > MAX_SEEK_EXTENSION_SEGMENTS) return;
  for (const uri of missing) {
    if (stillSeeking?.() === false) return;
    try {
      const part = await fetch(segmentFetchUrl(uri, session.playlistUrl), {
        credentials: "same-origin",
        cache: "no-store",
        signal: AbortSignal.timeout(20_000),
      });
      if (!part.ok) return;
      const bytes = new Uint8Array(await part.arrayBuffer());
      if (staleAttach(audio, token) || sessions.get(audio) !== session || stillSeeking?.() === false) return;
      await appendChunk(buffer, bytes, audio);
      if (staleAttach(audio, token) || sessions.get(audio) !== session) return;
      session.appended.push(uri);
      maybeResume(audio, session);
    } catch {
      return;
    }
  }
}
