import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hlsEventPlaylist,
  liveAttachResumeAt,
  liveSectionHold,
  segmentUrisAhead,
} from "@/lib/player/live-playlist";
import {
  absoluteFromPlaylist,
  liveAttachToken,
  liveBufferedSeconds,
  pendingLiveSeek,
  playbackMediaSeconds,
  releaseLiveSession,
  retargetLiveResume,
  seekAttachedLivePart,
  setLivePlayIntent,
  shellMediaClock,
  syncLivePlayback,
} from "@/lib/player/live-session";

type FakeAudio = HTMLAudioElement & {
  dispatch(type: string): void;
  state: { currentTime: number; duration: number; sets: number[] };
};

function fakeAudio(): FakeAudio {
  const listeners = new Map<string, Set<() => void>>();
  const state = { currentTime: 0, duration: 0, sets: [] as number[], plays: 0 };
  const audio = {
    src: "",
    paused: false,
    ended: false,
    buffered: { length: 0, end: () => 0 },
    addEventListener(type: string, fn: () => void) {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn);
    },
    play: async () => {
      state.plays += 1;
      audio.paused = false;
      audio.ended = false;
    },
    dispatch(type: string) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn();
    },
    state,
  };
  Object.defineProperty(audio, "currentTime", {
    get: () => state.currentTime,
    set(value: number) {
      state.sets.push(value);
      state.currentTime = value;
    },
  });
  Object.defineProperty(audio, "duration", {
    get: () => state.duration,
    set(value: number) {
      state.duration = value;
    },
  });
  return audio as unknown as FakeAudio;
}

class FakeBuffer {
  mode = "segments";
  updating = false;
  timestampOffset = 0;
  appends: Uint8Array[] = [];
  removes: number[] = [];
  quota = false;
  private listeners = new Map<string, Array<() => void>>();

  constructor(readonly element: FakeAudio) {}

  addEventListener(type: string, listener: () => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  private fire(type: string): void {
    const list = this.listeners.get(type) ?? [];
    this.listeners.set(type, []);
    for (const listener of list) listener();
  }

  appendBuffer(data: Uint8Array): void {
    if (this.quota) {
      this.quota = false;
      const err = new Error("quota");
      err.name = "QuotaExceededError";
      throw err;
    }
    this.appends.push(data);
    const piece = this.appends.length === 1 ? 12 : 90;
    this.element.duration = this.timestampOffset + piece;
    this.element.dispatch("durationchange");
    queueMicrotask(() => this.fire("updateend"));
  }

  remove(_start: number, end: number): void {
    this.removes.push(end);
    queueMicrotask(() => this.fire("updateend"));
  }
}

function installSource(buffer: FakeBuffer, ended?: { count: number }): void {
  class MediaSource {
    readyState = "open";
    addSourceBuffer(): FakeBuffer {
      return buffer;
    }
    endOfStream(): void {
      if (ended) ended.count += 1;
      this.readyState = "ended";
      // The platform fires ended once the playhead is at a closed source.
      buffer.element.ended = true;
      buffer.element.dispatch("ended");
    }
    addEventListener(type: string, fn: () => void): void {
      if (type === "sourceopen") fn();
    }
    static isTypeSupported(type: string): boolean {
      return type === "audio/mpeg";
    }
  }
  vi.stubGlobal("MediaSource", MediaSource);
  vi.stubGlobal("ManagedMediaSource", undefined);
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    writable: true,
    value: () => "blob:live",
  });
}

const nativeCreateObjectURL = URL.createObjectURL.bind(URL);
const nativeRevokeObjectURL = URL.revokeObjectURL.bind(URL);

afterEach(() => {
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    writable: true,
    value: nativeCreateObjectURL,
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    writable: true,
    value: nativeRevokeObjectURL,
  });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("playlist segment URLs", () => {
  it("resolves a page path against the document", () => {
    expect(
      absoluteFromPlaylist(
        "live/0000.mp3",
        "/api/storage/audiobooks/job/live.m3u8",
        "https://echomancer.xyz/dashboard/player/job"
      )
    ).toBe("https://echomancer.xyz/api/storage/audiobooks/job/live/0000.mp3");
  });
});

function ranges(...pairs: [number, number][]): TimeRanges {
  return { length: pairs.length, start: (i) => pairs[i]![0], end: (i) => pairs[i]![1] };
}

async function growingSeekFixture({ startAt = 6, playing = false, parts = 8 } = {}) {
  const audio = fakeAudio();
  audio.paused = !playing;
  audio.playbackRate = 1.65;
  audio.buffered = ranges();
  const segmentSeconds = 20;
  let complete = false;
  let fetchPart = async (_index: number): Promise<void> => {};
  class SeekBuffer extends FakeBuffer {
    override appendBuffer(data: Uint8Array) {
      const start = data[0]! * segmentSeconds;
      const previous = this.element.buffered;
      this.element.buffered = ranges([previous.length ? previous.start(0) : start, start + segmentSeconds]);
      super.appendBuffer(data);
    }
  }
  const buffer = new SeekBuffer(audio);
  installSource(buffer);
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.endsWith("live.m3u8")) {
      return new Response(hlsEventPlaylist(Array.from({ length: parts }, (_, i) => ({
        uri: "live/" + i + ".mp3", seconds: segmentSeconds,
      })), 100, complete));
    }
    const index = Number(url.split("/").at(-1)?.split(".")[0]);
    await fetchPart(index);
    return new Response(new Uint8Array([index]));
  });
  const opts = { audio, jobId: "job", playlistUrl: "/job/live.m3u8", resumeAt: startAt, play: playing };
  await syncLivePlayback(opts);
  return { audio, buffer, opts, markReady: () => { complete = true; }, gate: (fn: typeof fetchPart) => { fetchPart = fn; } };
}

describe("seekAttachedLivePart", () => {
  it("delegates a distant published seek without fetching intermediate segments", async () => {
    const { audio, gate } = await growingSeekFixture({ parts: 60 });
    const fetchPart = vi.fn(async () => {});
    gate(fetchPart);
    expect(await seekAttachedLivePart({ audio, at: 1000, play: true })).toEqual({
      action: "fallback", play: true, unpublished: false,
    });
    expect(fetchPart).not.toHaveBeenCalled();
    expect(audio.currentTime).toBe(6);
  });

  it.each([{ playing: false, ready: false }, { playing: true, ready: false }, { playing: false, ready: true }])(
    "lands outside the live window at 1.65× (playing=$playing, ready=$ready)", async ({ playing, ready }) => {
      const { audio, buffer, opts, markReady } = await growingSeekFixture({ playing });
      if (ready) {
        markReady();
        await syncLivePlayback(opts);
      }
      expect(liveBufferedSeconds(audio)).toBe(40);
      expect(audio.currentTime).toBe(6);
      const plays = audio.state.plays;
      expect(await seekAttachedLivePart({ audio, at: 105, play: playing })).toEqual({ action: "seek", at: 105, play: playing });
      expect(buffer.appends.map((bytes) => bytes[0])).toContain(5);
      expect(audio.currentTime).toBe(105);
      expect(audio.paused).toBe(!playing);
      expect(audio.state.plays).toBe(plays);
      if (!playing) await audio.play();
      expect(audio.currentTime).toBe(105);
      expect(audio.playbackRate).toBe(1.65);
    }
  );

  it("uses the latest Play/Pause intent and never lets an older poll or seek win", async () => {
    const { audio, opts, gate } = await growingSeekFixture();
    let release!: () => void;
    const wait = new Promise<void>((resolve) => { release = resolve; });
    gate(async () => wait);
    const first = seekAttachedLivePart({ audio, at: 105, play: false });
    expect(pendingLiveSeek(audio)?.at).toBe(105);
    setLivePlayIntent(audio, true);
    const poll = syncLivePlayback({ ...opts, listenerPaused: true });
    expect(audio.currentTime).toBe(6);
    expect(audio.paused).toBe(true);
    const latest = seekAttachedLivePart({ audio, at: 65, play: true });
    setLivePlayIntent(audio, false);
    release();
    expect(await first).toEqual({ action: "superseded" });
    expect(await latest).toEqual({ action: "seek", at: 65, play: false });
    await poll;
    expect(audio.currentTime).toBe(65);
    expect(audio.paused).toBe(true);
  });

  it("seeks backward inside a range and delegates gaps and evicted audio to the file fallback", async () => {
    const { audio, buffer } = await growingSeekFixture({ startAt: 105 });
    audio.buffered = ranges([100, 120], [125, 140]);
    expect(await seekAttachedLivePart({ audio, at: 102, play: false })).toMatchObject({ action: "seek", at: 102 });
    for (const at of [25, 122]) {
      expect(await seekAttachedLivePart({ audio, at, play: false })).toEqual({ action: "fallback", play: false, unpublished: false });
      expect(audio.currentTime).toBe(102);
    }
    expect(buffer.appends.map((bytes) => bytes[0])).toEqual([5, 6]);
  });

  it("leaves the playhead where it is when loading fails or the target is unpublished", async () => {
    const { audio, gate } = await growingSeekFixture();
    gate(async () => { throw new Error("offline"); });
    expect(await seekAttachedLivePart({ audio, at: 45, play: false })).toMatchObject({ action: "fallback", unpublished: false });
    expect(await seekAttachedLivePart({ audio, at: 175, play: false })).toMatchObject({ action: "fallback", unpublished: true });
    expect(audio.currentTime).toBe(6);
  });
});

describe("syncLivePlayback", () => {
  it("fetches a segment when the playlist URL is a page path", async () => {
    const audio = fakeAudio();
    const buffer = new FakeBuffer(audio);
    installSource(buffer);
    const playlist = hlsEventPlaylist([{ uri: "live/0000.mp3", seconds: 12 }], 10, false);
    const fetched: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      fetched.push(String(url));
      if (String(url).includes("live.m3u8")) return new Response(playlist, { status: 200 });
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    });
    const result = await syncLivePlayback({
      audio,
      playlistUrl: "/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-relative",
      resumeAt: 0,
      play: true,
    });
    expect(result.attached).toBe(true);
    expect(fetched.some((url) => url.startsWith("http") && url.endsWith("/live/0000.mp3"))).toBe(true);
    expect(buffer.appends).toHaveLength(1);
  });

  it("appends each segment once when two polls overlap", async () => {
    const audio = fakeAudio();
    const buffer = new FakeBuffer(audio);
    installSource(buffer);
    const playlist = hlsEventPlaylist(
      [
        { uri: "live/0000.mp3", seconds: 12 },
        { uri: "live/0001.mp3", seconds: 78 },
      ],
      100,
      false
    );
    let opened = false;
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).includes("live.m3u8")) {
        if (!opened) {
          opened = true;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        return new Response(playlist, { status: 200 });
      }
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    });
    const first = syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-a",
      resumeAt: 0,
    });
    const second = syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-a",
      resumeAt: 0,
    });
    await Promise.all([first, second]);
    expect(buffer.appends).toHaveLength(2);
  });

  it("waits to resume until the buffer covers the saved position", async () => {
    const audio = fakeAudio();
    const buffer = new FakeBuffer(audio);
    installSource(buffer);
    const playlist = hlsEventPlaylist(
      [
        { uri: "live/0000.mp3", seconds: 12 },
        { uri: "live/0001.mp3", seconds: 78 },
      ],
      100,
      false
    );
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).includes("live.m3u8")) return new Response(playlist, { status: 200 });
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    });
    await syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-b",
      resumeAt: 40,
    });
    expect(audio.state.sets).toEqual([40]);
    expect(audio.state.currentTime).toBe(40);
  });

  it("evicts played media and retries when the buffer is full", async () => {
    const audio = fakeAudio();
    audio.state.currentTime = 100;
    const buffer = new FakeBuffer(audio);
    buffer.quota = true;
    installSource(buffer);
    const playlist = hlsEventPlaylist([{ uri: "live/0000.mp3", seconds: 12 }], 20, false);
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).includes("live.m3u8")) return new Response(playlist, { status: 200 });
      return new Response(new Uint8Array([9, 9, 9, 9]), { status: 200 });
    });
    await syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-c",
      resumeAt: 0,
    });
    expect(buffer.removes).toEqual([70]);
    expect(buffer.appends).toHaveLength(1);
  });

  it("releases a segment reservation when the fetch fails, then retries it", async () => {
    const audio = fakeAudio();
    const buffer = new FakeBuffer(audio);
    installSource(buffer);
    const playlist = hlsEventPlaylist(
      [
        { uri: "live/0000.mp3", seconds: 4 },
        { uri: "live/0001.mp3", seconds: 4 },
      ],
      40,
      false
    );
    let segmentFetches = 0;
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).includes("live.m3u8")) return new Response(playlist, { status: 200 });
      segmentFetches += 1;
      if (segmentFetches === 1) return new Response(null, { status: 500 });
      if (segmentFetches === 2) throw new Error("network");
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    });
    const opts = {
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-retry",
      resumeAt: 0,
    };
    await syncLivePlayback(opts);
    expect(buffer.appends).toHaveLength(0);
    await syncLivePlayback(opts);
    expect(buffer.appends).toHaveLength(0);
    await syncLivePlayback(opts);
    expect(buffer.appends).toHaveLength(2);
  });

  it("does not close or rewind a live buffer when the playlist finishes", async () => {
    const audio = fakeAudio();
    audio.state.currentTime = 40;
    const buffer = new FakeBuffer(audio);
    const ended = { count: 0 };
    installSource(buffer, ended);
    const playlist = hlsEventPlaylist(
      [
        { uri: "live/0000.mp3", seconds: 25 },
        { uri: "live/0001.mp3", seconds: 400 },
      ],
      900_000,
      true
    );
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).includes("live.m3u8")) return new Response(playlist, { status: 200 });
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    });
    await syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-ready",
      resumeAt: 0,
    });
    expect(ended.count).toBe(0);
    expect(audio.state.currentTime).toBe(40);
    expect(audio.state.plays).toBe(0);
    expect(audio.src).toBe("blob:live");
  });

  it("ends the source when the playhead reaches the buffer after ready", async () => {
    const audio = fakeAudio();
    audio.state.currentTime = 40;
    const buffer = new FakeBuffer(audio);
    const ended = { count: 0 };
    const revoked: string[] = [];
    installSource(buffer, ended);
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      writable: true,
      value: (url: string) => {
        revoked.push(url);
        nativeRevokeObjectURL(url);
      },
    });
    const playlist = hlsEventPlaylist(
      [
        { uri: "live/0000.mp3", seconds: 25 },
        { uri: "live/0001.mp3", seconds: 65 },
      ],
      900_000,
      true
    );
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).includes("live.m3u8")) return new Response(playlist, { status: 200 });
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    });
    await syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-end",
      resumeAt: 0,
    });
    expect(ended.count).toBe(0);
    expect(revoked).toEqual([]);
    let endedEvent = false;
    audio.addEventListener("ended", () => {
      endedEvent = true;
    });
    audio.currentTime = audio.duration;
    audio.dispatch("timeupdate");
    expect(ended.count).toBe(1);
    expect(endedEvent).toBe(true);
    expect(audio.ended).toBe(true);
    expect(revoked).toEqual(["blob:live"]);
  });

  it("resumes when the playhead ran off the buffer and the listener did not pause", async () => {
    const playlist = hlsEventPlaylist([{ uri: "live/0000.mp3", seconds: 130 }], 200, false);
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).includes("live.m3u8")) return new Response(playlist, { status: 200 });
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    });
    const stalled = () => {
      const audio = fakeAudio();
      audio.paused = true;
      audio.ended = true;
      audio.state.currentTime = 11;
      installSource(new FakeBuffer(audio));
      return audio;
    };
    const held = stalled();
    await syncLivePlayback({
      audio: held,
      playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-held",
      resumeAt: 0,
      listenerPaused: true,
    });
    expect(held.state.plays).toBe(0);
    expect(held.state.currentTime).toBe(11);
    const audio = stalled();
    await syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-stall",
      resumeAt: 0,
    });
    expect(audio.state.plays).toBe(1);
    expect(audio.state.currentTime).toBe(11);
  });

  it("hands a playing later section to the live source at the book position", async () => {
    const audio = fakeAudio();
    audio.paused = true;
    audio.src = "https://app.test/api/storage/audiobooks/job/sections/0002.mp3";
    audio.state.currentTime = 25;
    const bookAt = liveAttachResumeAt({
      elementSeconds: audio.state.currentTime,
      onSection: true,
      sectionStart: 40,
      saved: { positionSeconds: 25, sectionIndex: 2 },
      savedSectionStart: 40,
    });
    expect(bookAt).toBe(65);
    const buffer = new FakeBuffer(audio);
    installSource(buffer);
    const playlist = hlsEventPlaylist(
      [
        { uri: "live/0000.mp3", seconds: 12 },
        { uri: "live/0001.mp3", seconds: 78 },
      ],
      100,
      false
    );
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).includes("live.m3u8")) return new Response(playlist, { status: 200 });
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    });
    const result = await syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-walk",
      resumeAt: bookAt,
      play: true,
    });
    expect(result.attached).toBe(true);
    expect(audio.src).toBe("blob:live");
    expect(audio.state.currentTime).toBe(65);
    expect(audio.state.plays).toBe(1);
    expect(audio.paused).toBe(false);
  });

  it("keeps the playhead that moved during the playlist fetch", async () => {
    const audio = fakeAudio();
    audio.paused = false;
    audio.src = "https://app.test/api/storage/audiobooks/job/sections/0002.mp3";
    audio.state.currentTime = 25;
    const buffer = new FakeBuffer(audio);
    installSource(buffer);
    const playlist = hlsEventPlaylist(
      [
        { uri: "live/0000.mp3", seconds: 12 },
        { uri: "live/0001.mp3", seconds: 78 },
      ],
      100,
      false
    );
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).includes("live.m3u8")) {
        await gate;
        audio.state.currentTime = 25.26;
        return new Response(playlist, { status: 200 });
      }
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    });
    const pending = syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-swap",
      resumeAt: 65,
      sectionStart: 40,
      play: true,
    });
    release();
    const result = await pending;
    expect(result.attached).toBe(true);
    expect(audio.state.currentTime).toBeCloseTo(65.26);
    expect(audio.state.sets).not.toContain(65);
  });

  it("does not seek behind a playhead that started after a paused attach", async () => {
    const audio = fakeAudio();
    audio.paused = true;
    const buffer = new FakeBuffer(audio);
    installSource(buffer);
    const playlist = hlsEventPlaylist([{ uri: "live/0000.mp3", seconds: 20 }], 100, false);
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).includes("live.m3u8")) return new Response(playlist, { status: 200 });
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    });
    const url = "https://app.test/api/storage/audiobooks/job/live.m3u8";
    await syncLivePlayback({
      audio,
      playlistUrl: url,
      jobId: "job-started",
      resumeAt: 0,
      play: false,
      listenerPaused: true,
    });
    audio.paused = false;
    audio.state.currentTime = 1.4;
    const setsBefore = audio.state.sets.length;
    await syncLivePlayback({
      audio,
      playlistUrl: url,
      jobId: "job-started",
      resumeAt: 0.7,
      play: true,
    });
    expect(audio.state.currentTime).toBe(1.4);
    expect(audio.state.sets.slice(setsBefore)).not.toContain(0.7);
  });

  it("keeps the section when the playlist has not reached that book position", async () => {
    const audio = fakeAudio();
    audio.paused = false;
    const section = "https://app.test/api/storage/audiobooks/job/sections/0003.mp3";
    audio.src = section;
    audio.state.currentTime = 25;
    const bookAt = liveAttachResumeAt({
      elementSeconds: 25,
      onSection: true,
      sectionStart: 80,
      saved: null,
      savedSectionStart: 0,
    });
    expect(bookAt).toBe(105);
    installSource(new FakeBuffer(audio));
    const playlist = hlsEventPlaylist(
      [
        { uri: "live/0000.mp3", seconds: 12 },
        { uri: "live/0001.mp3", seconds: 78 },
      ],
      100,
      false
    );
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).includes("live.m3u8")) return new Response(playlist, { status: 200 });
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    });
    const result = await syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-ahead",
      resumeAt: bookAt,
      play: true,
    });
    expect(result.attached).toBe(false);
    expect(audio.src).toBe(section);
    expect(audio.state.currentTime).toBe(25);
    expect(audio.state.plays).toBe(0);
  });

  it("seeks a buffered part and does not snap back to the live start", async () => {
    const audio = fakeAudio();
    audio.paused = true;
    audio.state.currentTime = 25;
    const buffer = new FakeBuffer(audio);
    installSource(buffer);
    const playlist = hlsEventPlaylist(
      [
        { uri: "live/0000.mp3", seconds: 12 },
        { uri: "live/0001.mp3", seconds: 78 },
      ],
      100,
      false
    );
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).includes("live.m3u8")) return new Response(playlist, { status: 200 });
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    });
    const opts = {
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-parts",
      resumeAt: 65,
      play: true,
    };
    await syncLivePlayback(opts);
    expect(audio.state.currentTime).toBe(65);
    audio.buffered = ranges([0, 90]);
    await seekAttachedLivePart({ audio, at: 80, play: true });
    const sets = audio.state.sets.length;
    await syncLivePlayback({ ...opts, resumeAt: 10 });
    expect(audio.src).toBe("blob:live");
    expect(audio.state.currentTime).toBe(80);
    expect(audio.state.sets).toHaveLength(sets);

    expect(await seekAttachedLivePart({ audio, at: 200, play: true })).toMatchObject({ action: "fallback" });
    const section = "https://app.test/api/storage/audiobooks/job/sections/0003.mp3";
    releaseLiveSession(audio, 200);
    audio.src = section;
    audio.state.currentTime = 0;
    const again = await syncLivePlayback({ ...opts, resumeAt: 200, play: true });
    expect(again.attached).toBe(false);
    expect(audio.src).toBe(section);
    expect(audio.state.currentTime).toBe(0);
  });

  it.each([
    ["Parts tap", 200, "https://app.test/api/storage/audiobooks/job/sections/0004.mp3"],
    ["scrub past the buffer", 180, "https://app.test/api/storage/audiobooks/job/sections/0003.mp3"],
    ["chapter handoff", 240, "https://app.test/api/storage/audiobooks/job/full.mp3"],
  ])(
    "a %s during a playlist fetch does not reattach or seek",
    async (_label, leftAt, nextUrl) => {
      const audio = fakeAudio();
      audio.paused = false;
      audio.src = "https://app.test/api/storage/audiobooks/job/sections/0002.mp3";
      audio.state.currentTime = 25;
      installSource(new FakeBuffer(audio));
      let releaseFetch: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        releaseFetch = resolve;
      });
      const playlist = hlsEventPlaylist(
        [
          { uri: "live/0000.mp3", seconds: 12 },
          { uri: "live/0001.mp3", seconds: 78 },
        ],
        100,
        false
      );
      vi.stubGlobal("fetch", async (url: string) => {
        if (String(url).includes("live.m3u8")) {
          await gate;
          return new Response(playlist, { status: 200 });
        }
        return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
      });
      const token = liveAttachToken(audio);
      const pending = syncLivePlayback({
        audio,
        playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
        jobId: "job-race",
        resumeAt: 65,
        play: true,
      });
      releaseLiveSession(audio, leftAt);
      audio.src = nextUrl;
      audio.state.currentTime = 0;
      releaseFetch();
      const result = await pending;
      let applied: string | null = null;
      if (liveAttachToken(audio) === token && result.attached && result.url) applied = result.url;
      expect(applied).toBeNull();
      expect(result.attached).toBe(false);
      expect(audio.src).toBe(nextUrl);
      expect(audio.state.currentTime).toBe(0);
      expect(audio.state.sets).not.toContain(65);
      expect(audio.state.plays).toBe(0);

      const again = await syncLivePlayback({
        audio,
        playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
        jobId: "job-race",
        resumeAt: 65,
        play: true,
      });
      expect(again.attached).toBe(false);
      expect(audio.src).toBe(nextUrl);
      expect(audio.state.currentTime).toBe(0);
    }
  );

  it("keeps a chosen section after the playlist covers the time the listener left for", async () => {
    const audio = fakeAudio();
    audio.paused = true;
    const section = "https://app.test/api/storage/audiobooks/job/sections/0002.mp3";
    audio.src = section;
    audio.state.currentTime = 10;
    installSource(new FakeBuffer(audio));
    let releaseFetch: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    const short = hlsEventPlaylist(
      [
        { uri: "live/0000.mp3", seconds: 12 },
        { uri: "live/0001.mp3", seconds: 78 },
      ],
      100,
      false
    );
    const caughtUp = hlsEventPlaylist(
      [
        { uri: "live/0000.mp3", seconds: 12 },
        { uri: "live/0001.mp3", seconds: 78 },
      ],
      100,
      false
    );
    let playlist = short;
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).includes("live.m3u8")) {
        await gate;
        return new Response(playlist, { status: 200 });
      }
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    });
    const pending = syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-catch",
      resumeAt: 40,
      play: true,
    });
    releaseLiveSession(audio, 80);
    audio.src = section;
    audio.state.currentTime = 0;
    releaseFetch();
    expect((await pending).attached).toBe(false);
    const stale = await syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-catch",
      resumeAt: 40,
      play: false,
    });
    expect(stale.attached).toBe(false);
    expect(audio.src).toBe(section);
    playlist = caughtUp;
    const landed = await syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-catch",
      resumeAt: 80,
      play: false,
    });
    expect(landed.attached).toBe(false);
    expect(audio.src).toBe(section);
    expect(audio.state.currentTime).toBe(0);
    expect(audio.state.plays).toBe(0);
  });

  it("joins the live element at the book time when a chosen section ends inside it", async () => {
    const audio = fakeAudio();
    audio.paused = true;
    audio.ended = false;
    const section = "https://app.test/api/storage/audiobooks/job/sections/0014.mp3";
    audio.src = section;
    audio.state.currentTime = 0;
    installSource(new FakeBuffer(audio));
    const playlist = hlsEventPlaylist(
      [
        { uri: "live/0000.mp3", seconds: 12 },
        { uri: "live/0001.mp3", seconds: 78 },
      ],
      100,
      false
    );
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).includes("live.m3u8")) return new Response(playlist, { status: 200 });
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    });
    await syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-end",
      resumeAt: 200,
      play: false,
    });
    releaseLiveSession(audio, 80);
    audio.src = section;
    audio.ended = true;
    audio.state.currentTime = 0;
    const joined = await syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-end",
      resumeAt: 80,
      play: true,
    });
    expect(joined.attached).toBe(true);
    expect(audio.state.currentTime).toBe(80);
    expect(audio.state.plays).toBeGreaterThan(0);
    expect(audio.src.startsWith("blob:")).toBe(true);
  });

  it("a departure on one book does not block the next book", async () => {
    const audio = fakeAudio();
    audio.paused = false;
    installSource(new FakeBuffer(audio));
    const playlist = hlsEventPlaylist(
      [
        { uri: "live/0000.mp3", seconds: 12 },
        { uri: "live/0001.mp3", seconds: 78 },
      ],
      100,
      false
    );
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).includes("live.m3u8")) return new Response(playlist, { status: 200 });
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    });
    const first = await syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/book-a/live.m3u8",
      jobId: "book-a",
      resumeAt: 40,
      play: true,
    });
    expect(first.attached).toBe(true);
    setLivePlayIntent(audio, false);
    releaseLiveSession(audio, 200);
    audio.src = "https://app.test/api/storage/audiobooks/book-a/sections/0004.mp3";
    audio.state.currentTime = 0;
    const plays = audio.state.plays;
    const next = await syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/book-b/live.m3u8",
      jobId: "book-b",
      resumeAt: 40,
      play: true,
    });
    expect(next.attached).toBe(true);
    expect(audio.state.currentTime).toBe(40);
    expect(audio.state.plays).toBe(plays + 1);
    expect(audio.src.startsWith("blob:")).toBe(true);
  });

  it("a book switch during a playlist fetch does not attach the book that was left", async () => {
    const audio = fakeAudio();
    audio.paused = true;
    audio.src = "https://app.test/api/storage/audiobooks/book-b/sections/0000.mp3";
    installSource(new FakeBuffer(audio));
    let releaseFetch: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    const playlist = hlsEventPlaylist(
      [
        { uri: "live/0000.mp3", seconds: 12 },
        { uri: "live/0001.mp3", seconds: 78 },
      ],
      100,
      false
    );
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).includes("live.m3u8")) {
        await gate;
        return new Response(playlist, { status: 200 });
      }
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    });
    const pendingA = syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/book-a/live.m3u8",
      jobId: "book-a",
      resumeAt: 40,
      play: true,
    });
    releaseLiveSession(audio, 200);
    const pendingB = syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/book-b/live.m3u8",
      jobId: "book-b",
      resumeAt: 40,
      play: false,
    });
    releaseFetch();
    const left = await pendingA;
    const next = await pendingB;
    expect(left.attached).toBe(false);
    expect(next.attached).toBe(true);
    expect(audio.state.currentTime).toBe(40);
    expect(audio.state.plays).toBe(0);
    expect(audio.src.startsWith("blob:")).toBe(true);
  });

  it("keeps the section file when the playlist is missing", async () => {
    const audio = fakeAudio();
    const section = "https://app.test/api/storage/audiobooks/job/sections/0000.mp3";
    audio.src = section;
    installSource(new FakeBuffer(audio));
    vi.stubGlobal("fetch", async () => new Response("missing", { status: 404 }));
    const result = await syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-missing",
      resumeAt: 0,
      play: true,
    });
    expect(result.attached).toBe(false);
    expect(audio.src).toBe(section);
  });

  it("plays the playlist on Safari once it lists a segment", async () => {
    const audio = fakeAudio();
    const section = "https://app.test/api/storage/audiobooks/job/sections/0000.mp3";
    audio.src = section;
    audio.canPlayType = (type: string) =>
      type === "application/vnd.apple.mpegurl" ? "maybe" : "";
    vi.stubGlobal("MediaSource", undefined);
    vi.stubGlobal("ManagedMediaSource", undefined);
    const playlist = hlsEventPlaylist([{ uri: "live/0000.mp3", seconds: 22 }], 100, false);
    vi.stubGlobal("fetch", async () => new Response(playlist, { status: 200 }));
    const result = await syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-safari",
      resumeAt: 0,
      play: true,
    });
    expect(result.attached).toBe(true);
    expect(result.transport).toBe("hls");
    expect(audio.src).toBe("https://app.test/api/storage/audiobooks/job/live.m3u8");
  });

  it("leaves the section file when Safari's playlist has no segment yet", async () => {
    const audio = fakeAudio();
    const section = "https://app.test/api/storage/audiobooks/job/sections/0000.mp3";
    audio.src = section;
    audio.canPlayType = () => "maybe";
    vi.stubGlobal("MediaSource", undefined);
    vi.stubGlobal("ManagedMediaSource", undefined);
    vi.stubGlobal("fetch", async () => new Response("#EXTM3U\n", { status: 200 }));
    const result = await syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-safari-empty",
      resumeAt: 0,
      play: true,
    });
    expect(result.attached).toBe(false);
    expect(audio.src).toBe(section);
  });

  it("keeps the section file when MPEG cannot be appended", async () => {
    const audio = fakeAudio();
    const section = "https://app.test/api/storage/audiobooks/job/sections/0000.mp3";
    audio.src = section;
    class MediaSource {
      static isTypeSupported(): boolean {
        return false;
      }
    }
    vi.stubGlobal("MediaSource", MediaSource);
    vi.stubGlobal("ManagedMediaSource", undefined);
    const playlist = hlsEventPlaylist([{ uri: "live/0000.mp3", seconds: 22 }], 100, false);
    vi.stubGlobal("fetch", async () => new Response(playlist, { status: 200 }));
    const result = await syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-chrome",
      resumeAt: 0,
      play: true,
    });
    expect(result.attached).toBe(false);
    expect(result.transport).toBeNull();
    expect(audio.src).toBe(section);
  });

  it("restores the section file when addSourceBuffer throws", async () => {
    // Some Android Chrome builds answer `isTypeSupported("audio/mpeg")` and
    // then refuse the buffer. The element must not be left on a dead blob:.
    const audio = fakeAudio();
    const section = "https://app.test/api/storage/audiobooks/job/sections/0000.mp3";
    audio.src = section;
    class MediaSource {
      readyState = "open";
      addSourceBuffer(): never {
        throw new DOMException("not supported", "NotSupportedError");
      }
      endOfStream(): void {}
      addEventListener(type: string, fn: () => void): void {
        if (type === "sourceopen") fn();
      }
      static isTypeSupported(): boolean {
        return true;
      }
    }
    vi.stubGlobal("MediaSource", MediaSource);
    vi.stubGlobal("ManagedMediaSource", undefined);
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      writable: true,
      value: () => "blob:dead",
    });
    const playlist = hlsEventPlaylist([{ uri: "live/0000.mp3", seconds: 22 }], 100, false);
    vi.stubGlobal("fetch", async () => new Response(playlist, { status: 200 }));
    const result = await syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-android",
      resumeAt: 0,
      play: true,
    });
    expect(result.attached).toBe(false);
    expect(result.transport).toBeNull();
    expect(audio.src).toBe(section);
  });

  it("restores the section file when the live segment never arrives", async () => {
    const audio = fakeAudio();
    const section = "https://app.test/api/storage/audiobooks/job/sections/0033.mp3";
    audio.src = section;
    installSource(new FakeBuffer(audio));
    const playlist = hlsEventPlaylist([{ uri: "live/0000.mp3", seconds: 22 }], 100, false);
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).includes("live.m3u8")) return new Response(playlist, { status: 200 });
      return new Response("missing", { status: 404 });
    });
    const first = await syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-segment",
      resumeAt: 0,
      play: true,
    });
    expect(first.attached).toBe(false);
    expect(audio.src).toBe(section);
    const second = await syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-segment",
      resumeAt: 0,
      play: true,
    });
    expect(second.attached).toBe(false);
    expect(audio.src).toBe(section);
  });

  it("restores a refresh from a part-local save without starting playback", async () => {
    const audio = fakeAudio();
    audio.paused = true;
    audio.state.currentTime = 0;
    const bookAt = liveAttachResumeAt({
      elementSeconds: 0,
      onSection: false,
      sectionStart: 0,
      saved: { positionSeconds: 25, sectionIndex: 2 },
      savedSectionStart: 40,
    });
    expect(bookAt).toBe(65);
    installSource(new FakeBuffer(audio));
    const playlist = hlsEventPlaylist(
      [
        { uri: "live/0000.mp3", seconds: 12 },
        { uri: "live/0001.mp3", seconds: 78 },
      ],
      100,
      false
    );
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).includes("live.m3u8")) return new Response(playlist, { status: 200 });
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    });
    await syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-refresh",
      resumeAt: bookAt,
      play: false,
    });
    expect(audio.state.currentTime).toBe(65);
    expect(audio.state.plays).toBe(0);
    expect(audio.paused).toBe(true);
  });

  it("reads the buffered end when the element duration is infinite", () => {
    const audio = fakeAudio();
    audio.state.duration = Number.POSITIVE_INFINITY;
    Object.defineProperty(audio, "buffered", { value: { length: 1, end: () => 320 } });
    expect(liveBufferedSeconds(audio)).toBe(320);
    expect(segmentUrisAhead(
      Array.from({ length: 6 }, (_, index) => ({ uri: `live/${index}.mp3`, seconds: 10 })),
      30
    )).toHaveLength(3);
    expect(
      liveSectionHold({
        src: "https://app.test/sections/0008.mp3",
        ended: false,
        resumeAt: 120,
      })
    ).toBe(false);
    expect(
      liveSectionHold({
        src: "https://app.test/sections/0000.mp3",
        ended: false,
        resumeAt: 12,
      })
    ).toBe(false);
    expect(
      liveSectionHold({
        src: "https://app.test/sections/0003.mp3",
        ended: false,
        resumeAt: 60,
        chosen: true,
        bufferedEnd: 20,
      })
    ).toBe(true);
    expect(
      liveSectionHold({
        src: "https://app.test/sections/0003.mp3",
        ended: false,
        resumeAt: 45,
        bufferedEnd: 20,
      })
    ).toBe(true);
  });

  it("appends the window ahead of the playhead and extends it as the clock moves", async () => {
    const audio = fakeAudio();
    const buffer = new FakeBuffer(audio);
    installSource(buffer);
    const playlist = hlsEventPlaylist(
      Array.from({ length: 6 }, (_, index) => ({
        uri: `live/${String(index).padStart(4, "0")}.mp3`,
        seconds: 10,
      })),
      100,
      false
    );
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).includes("live.m3u8")) return new Response(playlist, { status: 200 });
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    });
    await syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-window",
      resumeAt: 0,
      play: false,
    });
    expect(buffer.appends).toHaveLength(3);
    audio.state.currentTime = 8;
    audio.dispatch("timeupdate");
    await vi.waitFor(() => expect(buffer.appends.length).toBeGreaterThan(3));
  });

  it("joins a later section at its book time without fetching the earlier files", async () => {
    const audio = fakeAudio();
    audio.paused = false;
    const section = "https://app.test/api/storage/audiobooks/job/sections/0008.mp3";
    audio.src = section;
    audio.state.currentTime = 4;
    const buffer = new FakeBuffer(audio);
    installSource(buffer);
    const playlist = hlsEventPlaylist(
      Array.from({ length: 12 }, (_, index) => ({
        uri: `live/${String(index).padStart(4, "0")}.mp3`,
        seconds: 15,
      })),
      100,
      false
    );
    const fetched: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      fetched.push(String(url));
      if (String(url).includes("live.m3u8")) return new Response(playlist, { status: 200 });
      return new Response(new Uint8Array([1]), { status: 200 });
    });
    const result = await syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-far",
      resumeAt: 120,
      play: true,
    });
    expect(result.attached).toBe(true);
    expect(audio.src.startsWith("blob:")).toBe(true);
    expect(audio.state.currentTime).toBe(120);
    expect(buffer.timestampOffset).toBe(120);
    expect(fetched.some((url) => url.endsWith("live/0000.mp3"))).toBe(false);
    expect(fetched.some((url) => url.endsWith("live/0008.mp3"))).toBe(true);
    expect(audio.state.plays).toBeGreaterThan(0);
  });

  it("shows the published playlist length while the live buffer is still short", async () => {
    const audio = fakeAudio();
    installSource(new FakeBuffer(audio));
    Object.defineProperty(audio, "buffered", { value: { length: 1, end: () => 30 } });
    const playlist = hlsEventPlaylist(
      Array.from({ length: 12 }, (_, index) => ({
        uri: `live/${String(index).padStart(4, "0")}.mp3`,
        seconds: 15,
      })),
      100,
      false
    );
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).includes("live.m3u8")) return new Response(playlist, { status: 200 });
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    });
    await syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-published",
      resumeAt: 0,
      play: true,
    });
    expect(playbackMediaSeconds(audio)).toBe(180);
  });

  it("keeps the mini-player clock on the book stream while a live buffer is attached", () => {
    expect(
      shellMediaClock({
        live: true,
        elementSeconds: 26,
        elementDuration: Number.POSITIVE_INFINITY,
        bufferedSeconds: 320,
        bookOffset: 800,
      })
    ).toEqual({ position: 26, duration: 320 });
    expect(
      shellMediaClock({
        live: false,
        elementSeconds: 26,
        elementDuration: 41,
        bufferedSeconds: 0,
        bookOffset: 0,
      })
    ).toEqual({ position: 26, duration: 41 });
  });

  it("keeps a section chosen inside the first 90 seconds through the next poll", async () => {
    const audio = fakeAudio();
    audio.paused = false;
    installSource(new FakeBuffer(audio));
    Object.defineProperty(audio, "buffered", { value: { length: 1, end: () => 30 } });
    const playlist = hlsEventPlaylist(
      Array.from({ length: 12 }, (_, index) => ({
        uri: `live/${String(index).padStart(4, "0")}.mp3`,
        seconds: 15,
      })),
      100,
      false
    );
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).includes("live.m3u8")) return new Response(playlist, { status: 200 });
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    });
    const started = await syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-mid",
      resumeAt: 15,
      play: true,
    });
    expect(started.attached).toBe(true);
    const section = "https://app.test/api/storage/audiobooks/job/sections/0003.mp3";
    releaseLiveSession(audio, 60);
    audio.src = section;
    audio.state.currentTime = 2;
    audio.paused = false;
    const plays = audio.state.plays;
    const again = await syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-mid",
      resumeAt: 60,
      play: true,
    });
    expect(again.attached).toBe(false);
    expect(audio.src).toBe(section);
    expect(audio.src.startsWith("blob:")).toBe(false);
    expect(audio.state.currentTime).toBe(2);
    expect(audio.state.plays).toBe(plays);
  });

  it("starts the attached source when play was asked for before the session existed", async () => {
    const audio = fakeAudio();
    audio.paused = true;
    audio.src = "https://app.test/api/storage/audiobooks/job/sections/0000.mp3";
    installSource(new FakeBuffer(audio));
    const playlist = hlsEventPlaylist([{ uri: "live/0000.mp3", seconds: 31 }], 900_000, false);
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).includes("live.m3u8")) return new Response(playlist, { status: 200 });
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    });
    // The click lands while the playlist fetch is still in flight, so the
    // attach was planned with play: false. The element is paused again once
    // the new source replaces the section file.
    setLivePlayIntent(audio, true);
    const result = await syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-click",
      resumeAt: 0,
      play: false,
    });
    expect(result.attached).toBe(true);
    expect(audio.src.startsWith("blob:")).toBe(true);
    expect(audio.state.plays).toBeGreaterThan(0);
    expect(audio.paused).toBe(false);
  });

  it("does not start the attached source when that click was paused away", async () => {
    const audio = fakeAudio();
    audio.paused = true;
    audio.src = "https://app.test/api/storage/audiobooks/job/sections/0000.mp3";
    installSource(new FakeBuffer(audio));
    const playlist = hlsEventPlaylist([{ uri: "live/0000.mp3", seconds: 31 }], 900_000, false);
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).includes("live.m3u8")) return new Response(playlist, { status: 200 });
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    });
    setLivePlayIntent(audio, true);
    setLivePlayIntent(audio, false);
    const result = await syncLivePlayback({
      audio,
      playlistUrl: "https://app.test/api/storage/audiobooks/job/live.m3u8",
      jobId: "job-paused",
      resumeAt: 0,
      play: false,
      listenerPaused: true,
    });
    expect(result.attached).toBe(true);
    expect(audio.state.plays).toBe(0);
    expect(audio.paused).toBe(true);
  });
});
