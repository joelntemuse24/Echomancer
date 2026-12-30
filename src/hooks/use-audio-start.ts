"use client";

import { useCallback, useEffect, useRef, type RefObject } from "react";
import {
  START_FAILED_NOTICE,
  START_WATCHDOG_MS,
  liveStartRecovery,
  mediaSnapshot,
  planStart,
  startFailureNotice,
  startIsStuck,
  type MediaSnapshot,
} from "@/lib/player/audio-start";
import { isPlayInterruption } from "@/lib/preview-audio";
import { listenerWantsPlayback } from "@/lib/player/live-session";

/** The seek the page wants applied once the new source's metadata lands. */
export interface PendingSeekRef {
  current: { seconds: number | null; fraction: number } | null;
}

interface AudioStartOptions {
  audioRef: RefObject<HTMLAudioElement | null>;
  /** Set when a reload must resume by itself (`canplay` starts it). */
  playAfterLoadRef: RefObject<boolean>;
  pendingSeekRef: PendingSeekRef;
  /** Quiet line under the title; null clears it. */
  onNotice: (message: string | null) => void;
  /** Browser-policy hook (no AudioContext any more, but callers may await). */
  resume?: () => Promise<void>;
  /**
   * True while the element holds a live session (a Media Source `blob:` or a
   * native HLS playlist). `load()` destroys those, so recovery has to go
   * through the player's live re-attach instead.
   */
  liveAttached?: (audio: HTMLAudioElement) => boolean;
  /**
   * Release the stalled live session and attach it again through
   * `syncLivePlayback`. Returning true means this start is handled and the
   * element must not be `load()`ed. Returning false falls back to a reload.
   */
  recoverLive?: (audio: HTMLAudioElement) => boolean;
}

/**
 * Starting playback on an `<audio>` element that may not be able to start.
 *
 * `audio.play()` looks like the answer and is not. The production transport
 * showed Play over a 0:00 clock, with no toast, for as long as the listener
 * waited, because the element was in one of two states and neither one
 * reports through the promise:
 *
 *  - **Source selection failed** (`error` set, `networkState` NO_SOURCE). The
 *    promise rejects at once; without a fresh `load()` every later tap
 *    rejects the same way.
 *  - **The load hangs.** The promise stays pending, no `play` / `canplay` /
 *    `error` event arrives, and elapsed time never moves.
 *
 * Tapping a Parts row repaired both, because it replaces `src` (or resets the
 * playhead when the URL is unchanged) and makes the browser select the
 * resource again. This hook gives the transport that same repair, once per
 * start request, and then says so instead of tapping at a dead element.
 *
 * A live session is the exception. A generating book plays a Media Source
 * (`src="blob:…"`) on Android Chrome and Firefox, or `live.m3u8` on Safari,
 * and `load()` detaches that source rather than re-selecting it — the element
 * lands in NO_SOURCE with an error, which is the mobile "Couldn't start this
 * part. Try again." banner. Those starts are released and re-attached
 * through the player's live session instead.
 *
 * `lib/player/audio-start.ts` holds the decisions; this file only owns the
 * element, the watchdog timer, and how many repairs this start has spent.
 */
export function useAudioStart({
  audioRef,
  playAfterLoadRef,
  pendingSeekRef,
  onNotice,
  resume,
  liveAttached,
  recoverLive,
}: AudioStartOptions) {
  /** Recovery `load()`s spent on the current start request. */
  const recoveryRef = useRef(0);
  /**
   * This start request began with a real listener tap (Play, a chapter or
   * read-along seek that intends playback, a Parts tap). It survives the
   * deferred retry after a seek's file loads (`canplay`, a landed live
   * seek) — including the source change that loads that file, which is
   * part of the same request — so a blocked rejection there is not
   * reported as "Tap play again." Cleared when audio actually starts,
   * when playback is stopped, or when the request fails terminally.
   * Automatic starts (reload restore, section advance) never set it.
   */
  const gestureRef = useRef(false);
  /**
   * A `play()` issued synchronously inside a gesture-flagged `start()` is
   * still in flight. Only while this is true (or while a deferred retry is
   * armed via `playAfterLoadRef`) may a blocked rejection stay quiet: the
   * tap's own play is still coming, so playback has not failed yet. The
   * first rejection clears it, so a later deferred attempt that is also
   * blocked surfaces the notice instead of leaving a silent dead state.
   */
  const syncGesturePlayPendingRef = useRef(false);
  /** When the current start request began. */
  const startedAtRef = useRef(0);
  /** The element as it looked when the request began (playhead, readyState). */
  const baselineRef = useRef<MediaSnapshot | null>(null);
  const watchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Read at recovery time, so a re-render cannot stale the live hooks. */
  const liveRef = useRef({ liveAttached, recoverLive });
  useEffect(() => {
    liveRef.current = { liveAttached, recoverLive };
  }, [liveAttached, recoverLive]);

  const clearWatchdog = useCallback(() => {
    if (watchdogRef.current != null) {
      clearTimeout(watchdogRef.current);
      watchdogRef.current = null;
    }
  }, []);

  /** The element answered: a new start request owns its own budget. */
  const settle = useCallback(() => {
    clearWatchdog();
    recoveryRef.current = 0;
    gestureRef.current = false;
    syncGesturePlayPendingRef.current = false;
  }, [clearWatchdog]);

  /** Remember that the listener tapped Play for the pending deferred start. */
  const markGesturePlay = useCallback(() => {
    gestureRef.current = true;
  }, []);

  /** Re-select the source; `canplay` then starts it. */
  const reloadForPlayback = useCallback(
    (audio: HTMLAudioElement) => {
      recoveryRef.current += 1;
      const attached = liveRef.current.liveAttached?.(audio) === true;
      const live = liveStartRecovery({
        attached,
        src: audio.currentSrc || audio.getAttribute("src") || audio.src || "",
      });
      // A live source has to be released and re-attached, not loaded: `load()`
      // destroys the Media Source (or the native HLS session) and leaves an
      // error behind, which is reported as an unrecoverable start.
      if (live && liveRef.current.recoverLive?.(audio) === true) return;
      // A reload resets the playhead. Keep a real position; a stuck start has none.
      if (audio.currentTime > 0.05) {
        pendingSeekRef.current = { seconds: audio.currentTime, fraction: 0 };
      }
      playAfterLoadRef.current = true;
      audio.load();
    },
    [pendingSeekRef, playAfterLoadRef]
  );

  const playElement = useCallback(
    (audio: HTMLAudioElement) => {
      function attempt(element: HTMLAudioElement) {
        const gesture = gestureRef.current;
        const syncGesturePendingAtStart = syncGesturePlayPendingRef.current;
        const startedSrc = element.currentSrc || element.getAttribute("src") || element.src || "";
        let pending: Promise<void>;
        try {
          pending = element.play();
        } catch (error) {
          syncGesturePlayPendingRef.current = false;
          const suppress =
            gesture && (syncGesturePendingAtStart || playAfterLoadRef.current);
          const notice = startFailureNotice(error, listenerWantsPlayback(element), suppress);
          if (notice) {
            clearWatchdog();
            gestureRef.current = false;
            onNotice(notice);
          }
          return;
        }
        pending.then(
          () => {
            settle();
            onNotice(null);
          },
          (error: unknown) => {
            const wants = listenerWantsPlayback(element);
            // A pause or a section change. The listener stopped; stay quiet.
            if (isPlayInterruption(error, wants)) {
              syncGesturePlayPendingRef.current = false;
              clearWatchdog();
              return;
            }
            const nowSrc = element.currentSrc || element.getAttribute("src") || element.src || "";
            // The live attach replaced the source and aborted this play().
            // Start the source that is on the element now. A real rejection
            // of that start still surfaces the usual notice.
            const replaced = isPlayInterruption(error, false) && wants;
            if (replaced && nowSrc !== startedSrc && element.paused && !element.ended) {
              syncGesturePlayPendingRef.current = false;
              attempt(element);
              return;
            }
            if (replaced) {
              syncGesturePlayPendingRef.current = false;
              return;
            }
            // Stay quiet only while the tap's synchronous play() is still
            // in flight or a deferred retry is still armed (its `canplay`
            // start may yet succeed). Otherwise this blocked result is
            // terminal for the request: surface the notice, clear the
            // gesture scope, and let the button fall back to the paused
            // element instead of leaving a silent dead state. A suppressed
            // rejection keeps the watchdog, so a stuck load still recovers
            // through the reload path and reaches a terminal result there.
            const suppress =
              gesture && (syncGesturePendingAtStart || playAfterLoadRef.current);
            syncGesturePlayPendingRef.current = false;
            const notice = startFailureNotice(error, false, suppress);
            if (notice) {
              clearWatchdog();
              recoveryRef.current = 0;
              gestureRef.current = false;
              onNotice(notice);
            }
          }
        );
      }
      attempt(audio);
    },
    [clearWatchdog, onNotice, playAfterLoadRef, settle]
  );

  const scheduleWatchdog = useCallback(
    (audio: HTMLAudioElement) => {
      clearWatchdog();
      watchdogRef.current = setTimeout(() => {
        watchdogRef.current = null;
        if (audioRef.current !== audio) return;
        const baseline = baselineRef.current;
        if (!baseline) return;
        const waited = Date.now() - startedAtRef.current;
        const now = mediaSnapshot(audio);
        if (!startIsStuck(baseline, now, waited)) return;
        if (planStart(now, recoveryRef.current, true) === "unavailable") {
          recoveryRef.current = 0;
          gestureRef.current = false;
          syncGesturePlayPendingRef.current = false;
          onNotice(START_FAILED_NOTICE);
          return;
        }
        reloadForPlayback(audio);
      }, START_WATCHDOG_MS);
    },
    [audioRef, clearWatchdog, onNotice, reloadForPlayback]
  );

  /** Play, or repair the element once and then play. */
  const start = useCallback(
    (audio: HTMLAudioElement, options?: { gesture?: boolean }) => {
      if (options?.gesture) gestureRef.current = true;
      // Never await before `play()`. Transient user activation is what lets a
      // tap start audio, and on stricter engines it does not survive an await
      // that crosses a task. The Parts row played synchronously inside its
      // handler for the same reason; the transport has to match it.
      void resume?.();
      const snapshot = mediaSnapshot(audio);
      baselineRef.current = snapshot;
      startedAtRef.current = Date.now();
      scheduleWatchdog(audio);

      const plan = planStart(snapshot, recoveryRef.current);
      if (plan === "unavailable") {
        clearWatchdog();
        recoveryRef.current = 0;
        gestureRef.current = false;
        syncGesturePlayPendingRef.current = false;
        onNotice(START_FAILED_NOTICE);
        return;
      }
      if (plan === "reload-and-play") {
        reloadForPlayback(audio);
        return;
      }
      // A gesture-flagged start that actually calls play() now: remember
      // that the call is in flight so its outcome can be told apart from
      // a later deferred attempt that fails on its own.
      if (options?.gesture) syncGesturePlayPendingRef.current = true;
      playElement(audio);
    },
    [clearWatchdog, onNotice, playElement, reloadForPlayback, resume, scheduleWatchdog]
  );

  const stop = useCallback(() => {
    clearWatchdog();
    gestureRef.current = false;
    syncGesturePlayPendingRef.current = false;
    audioRef.current?.pause();
  }, [audioRef, clearWatchdog]);

  /**
   * A new source is a new start request for recovery/watchdog purposes.
   * The gesture mark deliberately survives: loading the seek's file is
   * part of the listener-initiated request that armed it, and the
   * deferred start after that load must still know about the tap. It is
   * cleared by `settle` (audio flowing), `stop` (listener paused), or a
   * terminal failure above.
   */
  const reset = useCallback(() => {
    clearWatchdog();
    recoveryRef.current = 0;
    baselineRef.current = null;
  }, [clearWatchdog]);

  useEffect(() => clearWatchdog, [clearWatchdog]);

  return { start, stop, settle, reset, markGesturePlay };
}
