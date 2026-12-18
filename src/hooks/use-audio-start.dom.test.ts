/**
 * @vitest-environment jsdom
 *
 * A start recovery must not run `load()` on a live element.
 *
 * A generating book plays a Media Source (`src="blob:…"`, Android Chrome and
 * Firefox) or the rolling playlist (`…/live.m3u8`, Safari). `load()` detaches
 * that source instead of re-selecting it: the element lands in NO_SOURCE with
 * an error, the watchdog gives up on its one recovery, and the listener sees
 * "Couldn't start this part. Try again." These cases drive the real hook.
 */
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { START_FAILED_NOTICE, START_WATCHDOG_MS, liveStartRecovery } from "@/lib/player/audio-start";
import { useAudioStart } from "@/hooks/use-audio-start";
import { setLivePlayIntent } from "@/lib/player/live-session";

const rows = new WeakMap<EventTarget, { loaded: number }>();

/**
 * The smallest element the hook reads. `load()` is what the fix must avoid
 * on a live source; it is counted, and it also leaves an error behind, which
 * is what the real one does when a Media Source is detached.
 */
function liveElement(src: string): HTMLAudioElement {
  const row = { loaded: 0 };
  const element = {
    src,
    getAttribute: (name: string) => (name === "src" ? element.src : null),
    currentSrc: src,
    currentTime: 0,
    paused: true,
    ended: false,
    readyState: 2,
    networkState: 2,
    error: null,
    play: () => Promise.resolve(),
    pause: () => undefined,
    load: () => {
      row.loaded += 1;
      element.error = { code: 4 };
    },
  } as unknown as HTMLAudioElement;
  rows.set(element, row);
  return element;
}

describe("liveStartRecovery", () => {
  it("treats an attached session and either live source as live", () => {
    expect(liveStartRecovery({ attached: true, src: "/api/storage/job/sections/0000.mp3" })).toBe(
      true
    );
    expect(liveStartRecovery({ attached: false, src: "blob:9c2f" })).toBe(true);
    expect(liveStartRecovery({ attached: false, src: "/api/storage/audiobooks/j/live.m3u8" })).toBe(
      true
    );
  });

  it("leaves a section file and a finished book on the reload path", () => {
    expect(
      liveStartRecovery({ attached: false, src: "/api/storage/audiobooks/j/sections/0004.mp3" })
    ).toBe(false);
    expect(liveStartRecovery({ attached: false, src: "/api/storage/audiobooks/j/full.mp3?v=2" })).toBe(
      false
    );
    expect(liveStartRecovery({ attached: false, src: "" })).toBe(false);
  });
});

describe("useAudioStart on a live session", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("re-attaches instead of calling load() when the start stalls", () => {
    const audio = liveElement("blob:live");
    const onNotice = vi.fn();
    const recoverLive = vi.fn(() => true);
    const { result } = renderHook(() =>
      useAudioStart({
        audioRef: { current: audio },
        playAfterLoadRef: { current: false },
        pendingSeekRef: { current: null },
        onNotice,
        liveAttached: () => true,
        recoverLive,
      })
    );
    act(() => {
      result.current.start(audio);
    });
    act(() => {
      vi.advanceTimersByTime(START_WATCHDOG_MS + 10);
    });

    expect(recoverLive).toHaveBeenCalledTimes(1);
    expect(rows.get(audio)!.loaded).toBe(0);
    // A recovery is not a failure: the banner stays away.
    expect(onNotice).not.toHaveBeenCalledWith(START_FAILED_NOTICE);
  });

  it("does not call load() on a live blob: source even without a session handle", () => {
    const audio = liveElement("blob:9c2f");
    const onNotice = vi.fn();
    const recoverLive = vi.fn(() => true);
    const { result } = renderHook(() =>
      useAudioStart({
        audioRef: { current: audio },
        playAfterLoadRef: { current: false },
        pendingSeekRef: { current: null },
        onNotice,
        liveAttached: () => false,
        recoverLive,
      })
    );
    act(() => {
      result.current.start(audio);
    });
    act(() => {
      vi.advanceTimersByTime(START_WATCHDOG_MS + 10);
    });
    expect(recoverLive).toHaveBeenCalledTimes(1);
    expect(rows.get(audio)!.loaded).toBe(0);
  });

  it("still reloads a section file the normal way", () => {
    const audio = liveElement("/api/storage/audiobooks/j/sections/0003.mp3");
    const onNotice = vi.fn();
    const recoverLive = vi.fn(() => true);
    const { result } = renderHook(() =>
      useAudioStart({
        audioRef: { current: audio },
        playAfterLoadRef: { current: false },
        pendingSeekRef: { current: null },
        onNotice,
        liveAttached: () => false,
        recoverLive,
      })
    );
    act(() => {
      result.current.start(audio);
    });
    act(() => {
      vi.advanceTimersByTime(START_WATCHDOG_MS + 10);
    });
    expect(recoverLive).not.toHaveBeenCalled();
    expect(rows.get(audio)!.loaded).toBe(1);
  });

  it("falls back to a reload when the live re-attach declines", () => {
    const audio = liveElement("blob:dead");
    const recoverLive = vi.fn(() => false);
    const { result } = renderHook(() =>
      useAudioStart({
        audioRef: { current: audio },
        playAfterLoadRef: { current: false },
        pendingSeekRef: { current: null },
        onNotice: () => undefined,
        liveAttached: () => true,
        recoverLive,
      })
    );
    act(() => {
      result.current.start(audio);
    });
    act(() => {
      vi.advanceTimersByTime(START_WATCHDOG_MS + 10);
    });
    expect(recoverLive).toHaveBeenCalledTimes(1);
    expect(rows.get(audio)!.loaded).toBe(1);
  });

  it("stays silent when play() aborts after the listener paused", async () => {
    const audio = liveElement("/api/storage/audiobooks/j/sections/0000.mp3");
    setLivePlayIntent(audio, true);
    setLivePlayIntent(audio, false);
    audio.play = () =>
      Promise.reject(new DOMException("The play() request was interrupted by a call to pause().", "AbortError"));
    const onNotice = vi.fn();
    const { result } = renderHook(() =>
      useAudioStart({
        audioRef: { current: audio },
        playAfterLoadRef: { current: false },
        pendingSeekRef: { current: null },
        onNotice,
      })
    );
    await act(async () => {
      result.current.start(audio);
      await Promise.resolve();
    });
    expect(onNotice).not.toHaveBeenCalled();
  });

  it("plays the source the attach just installed when that abort still wants audio", async () => {
    const audio = liveElement("/api/storage/audiobooks/j/sections/0000.mp3");
    setLivePlayIntent(audio, true);
    let calls = 0;
    audio.play = () => {
      calls += 1;
      if (calls === 1) {
        audio.src = "blob:live";
        audio.currentSrc = "blob:live";
        audio.paused = true;
        return Promise.reject(
          new DOMException(
            "The play() request was interrupted by a new load request.",
            "AbortError"
          )
        );
      }
      audio.paused = false;
      return Promise.resolve();
    };
    const onNotice = vi.fn();
    const { result } = renderHook(() =>
      useAudioStart({
        audioRef: { current: audio },
        playAfterLoadRef: { current: false },
        pendingSeekRef: { current: null },
        onNotice,
      })
    );
    await act(async () => {
      result.current.start(audio);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(calls).toBe(2);
    expect(audio.src).toBe("blob:live");
    expect(audio.paused).toBe(false);
    expect(onNotice).not.toHaveBeenCalledWith(START_FAILED_NOTICE);
  });
});
