/**
 * @vitest-environment jsdom
 *
 * The player page owns the <audio> element. These tests mount that page
 * with a media element that does what browsers do on a source change:
 * currentTime returns to 0, readyState drops to HAVE_NOTHING, and pause fires.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetJob, rememberJobDetail } from "@/lib/nav/screen-cache";
import { resetClientSearchForTests } from "@/lib/nav/client-search";
import { PlaybackProvider } from "@/components/playback-provider";
import PlayerPage from "./page";
import { hlsEventPlaylist } from "@/lib/player/live-playlist";
import { liveSessionAttached, releaseLiveSession, syncLivePlayback } from "@/lib/player/live-session";
import { markAutoplayIntent } from "@/lib/player/autoplay-intent";

const JOB = "resume-book";

type MediaState = {
  src: string;
  time: number;
  paused: boolean;
  ready: number;
  ended: boolean;
  duration: number;
  bufferedEnd?: number;
};

const mediaState = new WeakMap<EventTarget, MediaState>();

function mediaOf(target: EventTarget): MediaState {
  let row = mediaState.get(target);
  if (!row) {
    row = { src: "", time: 0, paused: true, ready: 0, ended: false, duration: 400 };
    mediaState.set(target, row);
  }
  return row;
}

let applyingSrc = false;
let originalSetAttribute: typeof Element.prototype.setAttribute | null = null;

function applyMediaSrc(element: HTMLMediaElement, value: string) {
  const row = mediaOf(element);
  const next = String(value ?? "");
  const changed = row.src !== "" && next !== row.src;
  const wasPlaying = !row.paused;
  row.src = next;
  if (!changed) return;
  row.time = 0;
  row.ready = 0;
  row.ended = false;
  row.bufferedEnd = undefined;
  if (wasPlaying) {
    row.paused = true;
    element.dispatchEvent(new Event("pause"));
  }
}

function installMediaElement() {
  const proto = window.HTMLMediaElement.prototype;
  const define = (
    name: string,
    descriptor: {
      get?: (this: HTMLMediaElement) => unknown;
      set?: (this: HTMLMediaElement, value: never) => void;
    }
  ) => {
    Object.defineProperty(proto, name, { configurable: true, ...descriptor });
  };
  if (!originalSetAttribute) {
    originalSetAttribute = window.Element.prototype.setAttribute;
    const nativeSetAttribute = originalSetAttribute;
    window.Element.prototype.setAttribute = function setAttribute(name: string, value: string) {
      if (!applyingSrc && name === "src" && this instanceof window.HTMLMediaElement) {
        applyingSrc = true;
        try {
          applyMediaSrc(this, value);
          return nativeSetAttribute.call(this, name, value);
        } finally {
          applyingSrc = false;
        }
      }
      return nativeSetAttribute.call(this, name, value);
    };
  }
  define("src", {
    get() {
      return mediaOf(this).src || this.getAttribute("src") || "";
    },
    set(value: string) {
      if (applyingSrc) return;
      applyingSrc = true;
      try {
        applyMediaSrc(this, value);
        originalSetAttribute!.call(this, "src", String(value ?? ""));
      } finally {
        applyingSrc = false;
      }
    },
  });
  define("buffered", {
    get() {
      const end = mediaOf(this).bufferedEnd ?? 0;
      return { length: end > 0 ? 1 : 0, start: () => 0, end: () => end };
    },
  });
  define("currentSrc", {
    get() {
      return mediaOf(this).src;
    },
  });
  define("currentTime", {
    get() {
      return mediaOf(this).time;
    },
    set(value: number) {
      const row = mediaOf(this);
      row.time = Number(value) || 0;
      row.ended = false;
      if (row.ready < 1) row.ready = 1;
    },
  });
  define("paused", {
    get() {
      return mediaOf(this).paused;
    },
  });
  define("readyState", {
    get() {
      return mediaOf(this).ready;
    },
    set(value: number) {
      mediaOf(this).ready = value;
    },
  });
  define("ended", {
    get() {
      return mediaOf(this).ended;
    },
  });
  define("duration", {
    get() {
      return mediaOf(this).duration;
    },
    set(value: number) {
      mediaOf(this).duration = value;
    },
  });
  define("seeking", {
    get() {
      return false;
    },
  });
  define("networkState", {
    get() {
      return 1;
    },
  });
  proto.play = function play() {
    mediaOf(this).paused = false;
    this.dispatchEvent(new Event("play"));
    this.dispatchEvent(new Event("playing"));
    return Promise.resolve();
  };
  proto.pause = function pause() {
    const row = mediaOf(this);
    if (row.paused) return;
    row.paused = true;
    this.dispatchEvent(new Event("pause"));
  };
  proto.load = function load() {};
}

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/player/resume-book",
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
    back: vi.fn(),
  }),
}));

vi.mock("next/link", () => ({
  default: ({
    children,
    href,
  }: {
    children?: React.ReactNode;
    href: string;
  }) => <a href={href}>{children}</a>,
}));

let liveFixture: ((url: string) => Promise<Response>) | null;

type JobBody = Record<string, unknown>;

type ServerRow = {
  positionSeconds: number;
  sectionIndex: number | null;
  updatedAt: number;
};

let jobBody: JobBody;
let puts: Array<Record<string, unknown>>;
let holdJob: Promise<void> | null;
let releaseJob: (() => void) | null;
let staleWrite: boolean;
let serverRow: ServerRow | null;
let transcriptTiming: unknown = null;
let transcriptTimingPending = false;
let transcriptTimingRequests = 0;
let transcriptDoc: Record<string, unknown> | null;
let bookmarkRows: Array<Record<string, unknown>>;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function baseJob(overrides: JobBody = {}): JobBody {
  return {
    id: JOB,
    book_title: "Harbor",
    voice_name: "Drew",
    status: "ready",
    progress: 100,
    current_section: 1,
    total_sections: 1,
    audio_url: "/api/storage/audiobooks/resume-book/full.mp3",
    duration_seconds: 4000,
    error_message: null,
    created_at: "2026-11-17T00:00:00.000Z",
    updated_at: "2026-11-17T00:00:00.000Z",
    job_kind: "takehome",
    tts_provider: "drew",
    segments: null,
    chapters: [],
    resume_position_seconds: null,
    resume_section_index: null,
    resume_updated_at: null,
    ...overrides,
  };
}

/** The player page reads the one media element from the root-layout shell. */
function Player() {
  return (
    <PlaybackProvider>
      <PlayerPage />
    </PlaybackProvider>
  );
}

function audio(): HTMLAudioElement {
  const element = document.querySelector("audio");
  if (!element) throw new Error("player audio is not mounted");
  return element;
}

/** Manual animation-frame queue so tests can frame the highlight without timeupdate. */
const rafQueue = new Map<number, FrameRequestCallback>();
let rafSeq = 0;
function stubAnimationFrames() {
  rafQueue.clear();
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    const id = ++rafSeq;
    rafQueue.set(id, cb);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    rafQueue.delete(id);
  });
}
function flushAnimationFrames(frames = 3) {
  act(() => {
    for (let i = 0; i < frames; i++) {
      const callbacks = [...rafQueue.values()];
      rafQueue.clear();
      for (const cb of callbacks) cb(0);
    }
  });
}

async function emit(target: EventTarget, name: string) {
  await act(async () => {
    target.dispatchEvent(new Event(name));
  });
}

async function settle() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  }
}

async function openPlayer() {
  render(<Player />);
  await settle();
  if (releaseJob) {
    releaseJob();
    releaseJob = null;
    holdJob = null;
    await settle();
  }
}

beforeEach(() => {
  window.matchMedia = (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return false;
    },
  });
  installMediaElement();
  if (!("ResizeObserver" in window)) {
    class ResizeObserverStub {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  }
  vi.useFakeTimers();
  resetClientSearchForTests();
  localStorage.clear();
  sessionStorage.clear();
  forgetJob(JOB);
  puts = [];
  staleWrite = false;
  holdJob = null;
  releaseJob = null;
  serverRow = null;
  transcriptDoc = null;
  transcriptTiming = null;
  transcriptTimingPending = false;
  transcriptTimingRequests = 0;
  liveFixture = null;
  bookmarkRows = [];
  jobBody = baseJob();
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => "visible",
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (liveFixture && /\/live(?:\.m3u8|\/)/.test(url)) return liveFixture(url);
      if (url.includes("/position") && method === "GET") {
        const row = ensureServer();
        if (!row) return json({ positionSeconds: null, sectionIndex: null, updatedAt: null });
        return json(row);
      }
      if (url.includes("/position") && method === "PUT") {
        const body = JSON.parse(String(init?.body ? String(init.body) : "{}")) as Record<string, unknown>;
        puts.push(body);
        const current = ensureServer();
        if (staleWrite) {
          return json(
            {
              stale: true,
              positionSeconds: current?.positionSeconds ?? 50,
              sectionIndex: current?.sectionIndex ?? null,
              updatedAt: current?.updatedAt ?? 100,
            },
            409
          );
        }
        const expected = body.expectedUpdatedAt;
        const force = body.force === true;
        if (current && !force && expected !== current.updatedAt) {
          return json({ stale: true, ...current }, 409);
        }
        const next: ServerRow = {
          positionSeconds: Number(body.positionSeconds) || 0,
          sectionIndex: (body.sectionIndex as number | null) ?? null,
          updatedAt: (current?.updatedAt ?? 100) + 1,
        };
        serverRow = next;
        return json(next);
      }
      if (url.includes("/bookmarks")) return json({ bookmarks: bookmarkRows });
      if (url.includes("/transcript/timing")) {
        transcriptTimingRequests++;
        return transcriptTimingPending ? json(null, 202) : json(transcriptTiming, transcriptTiming ? 200 : 404);
      }
      if (url.includes("/transcript")) {
        if (!transcriptDoc) return json({ error: "missing" }, 404);
        return json(transcriptDoc);
      }
      if (url.includes(`/api/jobs/${JOB}`)) {
        if (holdJob) await holdJob;
        return json({ job: jobBody });
      }
      return json({});
    })
  );
});

function ensureServer(): ServerRow | null {
  if (serverRow) return serverRow;
  if (
    typeof jobBody.resume_position_seconds === "number" &&
    typeof jobBody.resume_updated_at === "number"
  ) {
    serverRow = {
      positionSeconds: jobBody.resume_position_seconds,
      sectionIndex: (jobBody.resume_section_index as number | null) ?? null,
      updatedAt: jobBody.resume_updated_at,
    };
  }
  return serverRow;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
  forgetJob(JOB);
});

describe("player resume", () => {
  it("does not persist 0 when the source changes while playing", async () => {
    jobBody = baseJob({
      status: "processing",
      progress: 40,
      current_section: 1,
      total_sections: 2,
      audio_url: null,
      duration_seconds: null,
      segments: [
        {
          index: 0,
          status: "ready",
          path: "audiobooks/resume-book/sections/0000.mp3",
          durationSeconds: 200,
        },
        {
          index: 1,
          status: "ready",
          path: "audiobooks/resume-book/sections/0001.mp3",
          durationSeconds: 100,
        },
      ],
    });
    await openPlayer();
    const element = audio();
    await act(async () => {
      await element.play();
    });
    element.currentTime = 50;
    fireEvent.click(screen.getByRole("button", { name: "Parts" }));
    const readyRows = screen
      .getAllByRole("button")
      .filter((button) => button.textContent?.trim() === "Ready");
    const partTwo = readyRows[1];
    if (!partTwo) throw new Error("part 2 row is missing");
    await act(async () => {
      fireEvent.click(partTwo);
    });
    await settle();
    expect(element.currentTime).toBe(0);
    expect(puts.some((body) => body.positionSeconds === 0 && body.sectionIndex == null)).toBe(false);
    expect(puts.some((body) => body.positionSeconds === 0 && body.sectionIndex === 1)).toBe(true);
  });

  it("does not write until the server row is merged", async () => {
    holdJob = new Promise((resolve) => {
      releaseJob = resolve;
    });
    rememberJobDetail(JOB, { job: jobBody });
    render(<Player />);
    await settle();
    const element = audio();
    await emit(element, "loadedmetadata");
    await emit(element, "pause");
    await settle();
    expect(puts).toEqual([]);
    jobBody = baseJob({
      resume_position_seconds: 1992,
      resume_section_index: null,
      resume_updated_at: 500,
    });
    releaseJob?.();
    releaseJob = null;
    holdJob = null;
    await settle();
    await emit(element, "loadedmetadata");
    await emit(element, "pause");
    await settle();
    expect(puts.filter((body) => body.positionSeconds === 0)).toEqual([]);
  });

  it("keeps playing and saves the server place when play happens before the job loads", async () => {
    holdJob = new Promise((resolve) => {
      releaseJob = resolve;
    });
    rememberJobDetail(JOB, { job: jobBody });
    render(<Player />);
    await settle();
    const element = audio();
    await act(async () => {
      await element.play();
    });
    element.currentTime = 15;
    jobBody = baseJob({
      resume_position_seconds: 1992,
      resume_section_index: null,
      resume_updated_at: 500,
    });
    releaseJob?.();
    releaseJob = null;
    holdJob = null;
    await settle();
    expect(element.paused).toBe(false);
    expect(element.currentTime).toBeCloseTo(1992, 0);
    expect(element.src).toContain("full.mp3");
    element.currentTime = 2010;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    await settle();
    expect(puts.some((body) => Number(body.positionSeconds) < 10)).toBe(false);
    expect(
      puts.some(
        (body) =>
          Number(body.positionSeconds) >= 1992 && body.expectedUpdatedAt === 500
      )
    ).toBe(true);
  });

  it("recovers from one conflict while playing and keeps saving the live playhead", async () => {
    jobBody = baseJob({
      resume_position_seconds: 40,
      resume_updated_at: 10,
    });
    await openPlayer();
    const element = audio();
    await emit(element, "loadedmetadata");
    await settle();
    serverRow = { positionSeconds: 100, sectionIndex: null, updatedAt: 20 };
    await act(async () => {
      await element.play();
    });
    element.currentTime = 55;
    await emit(element, "timeupdate");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    await settle();
    expect(puts[0]).toMatchObject({ expectedUpdatedAt: 10 });
    const retry = puts.find((body) => body.expectedUpdatedAt === 20);
    expect(Number(retry?.positionSeconds)).toBeGreaterThan(50);
    expect(Number(retry?.positionSeconds)).toBeLessThan(70);
    element.currentTime = 70;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    await settle();
    const later = puts.filter((body) => Number(body.positionSeconds) >= 65);
    expect(later.length).toBeGreaterThan(0);
    expect(later.every((body) => body.expectedUpdatedAt !== 10)).toBe(true);
    expect(puts.filter((body) => body.expectedUpdatedAt === 10)).toHaveLength(1);
  });

  it("adopts a newer place when an idle tab becomes visible, then saves from there", async () => {
    jobBody = baseJob({
      resume_position_seconds: 100,
      resume_updated_at: 10,
    });
    await openPlayer();
    const element = audio();
    await emit(element, "loadedmetadata");
    await settle();
    expect(element.currentTime).toBeCloseTo(100, 0);
    serverRow = { positionSeconds: 500, sectionIndex: null, updatedAt: 30 };
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    await emit(document, "visibilitychange");
    await settle();
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    await emit(document, "visibilitychange");
    await settle();
    expect(element.currentTime).toBeCloseTo(500, 0);
    await act(async () => {
      await element.play();
    });
    element.currentTime = 520;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    await settle();
    expect(puts.some((body) => Number(body.positionSeconds) < 50)).toBe(false);
    expect(
      puts.some(
        (body) =>
          Number(body.positionSeconds) >= 510 && body.expectedUpdatedAt === 30
      )
    ).toBe(true);
  });

  it("does not write while paused or when the tab becomes visible", async () => {
    jobBody = baseJob({
      resume_position_seconds: 50,
      resume_updated_at: 100,
    });
    await openPlayer();
    const element = audio();
    await emit(element, "loadedmetadata");
    await settle();
    element.currentTime = 80;
    await emit(element, "timeupdate");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(puts).toEqual([]);
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    await emit(document, "visibilitychange");
    await settle();
    expect(puts).toEqual([
      expect.objectContaining({ positionSeconds: 80, expectedUpdatedAt: 100, force: false }),
    ]);
    const afterHide = puts.length;
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    await emit(document, "visibilitychange");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(puts).toHaveLength(afterHide);
  });

  it("keeps a rejected stale write from becoming the stored clock", async () => {
    staleWrite = true;
    jobBody = baseJob({
      resume_position_seconds: 50,
      resume_updated_at: 100,
    });
    await openPlayer();
    const element = audio();
    await emit(element, "loadedmetadata");
    await settle();
    element.currentTime = 80;
    await emit(element, "timeupdate");
    await emit(element, "pause");
    await settle();
    expect(puts[0]).toMatchObject({
      positionSeconds: 80,
      expectedUpdatedAt: 100,
      force: false,
    });
    const stored = JSON.parse(localStorage.getItem(`ec-resume:${JOB}`) ?? "{}") as {
      positionSeconds?: number;
      updatedAt?: number;
    };
    expect(stored.updatedAt).toBe(100);
    expect(stored.positionSeconds).toBe(50);
  });

  it("seeks to the saved place when metadata arrives after the pending-seek limit", async () => {
    localStorage.setItem(
      `ec-resume:${JOB}`,
      JSON.stringify({ positionSeconds: 1992, sectionIndex: null, updatedAt: 500 })
    );
    jobBody = baseJob({
      resume_position_seconds: 1992,
      resume_section_index: null,
      resume_updated_at: 500,
    });
    await openPlayer();
    const element = audio();
    expect(mediaOf(element).ready).toBe(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(13_000);
    });
    expect(element.currentTime).toBe(0);
    mediaOf(element).duration = 4000;
    await emit(element, "loadedmetadata");
    expect(element.currentTime).toBeCloseTo(1992, 0);
    await act(async () => {
      await element.play();
    });
    element.currentTime = 2005;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    await settle();
    expect(puts.some((body) => Number(body.positionSeconds) < 10)).toBe(false);
    expect(puts.some((body) => Number(body.positionSeconds) >= 1992)).toBe(true);
  });

  it("seeks a bookmark on another part after a slow load", async () => {
    bookmarkRows = [
      {
        id: "mark-1",
        positionSeconds: 250,
        sectionIndex: null,
        label: null,
        createdAt: 1,
      },
    ];
    jobBody = baseJob({
      status: "processing",
      progress: 40,
      current_section: 0,
      total_sections: 2,
      audio_url: null,
      duration_seconds: null,
      segments: [
        {
          index: 0,
          status: "ready",
          path: "audiobooks/resume-book/sections/0000.mp3",
          durationSeconds: 200,
        },
        {
          index: 1,
          status: "ready",
          path: "audiobooks/resume-book/sections/0001.mp3",
          durationSeconds: 100,
        },
      ],
    });
    await openPlayer();
    const element = audio();
    mediaOf(element).duration = 200;
    mediaOf(element).ready = 4;
    await emit(element, "loadedmetadata");
    await act(async () => {
      await element.play();
    });
    element.currentTime = 20;
    fireEvent.click(screen.getByRole("button", { name: "Bookmarks, 1" }));
    const jump = screen.getByRole("button", { name: "4:10" });
    await act(async () => {
      fireEvent.click(jump);
    });
    await settle();
    expect(element.src).toContain("0001.mp3");
    expect(mediaOf(element).ready).toBe(0);
    expect(element.currentTime).toBe(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(13_000);
    });
    expect(element.currentTime).toBe(0);
    expect(element.src).toContain("0001.mp3");
    mediaOf(element).duration = 100;
    await emit(element, "loadedmetadata");
    expect(element.currentTime).toBeCloseTo(50, 0);
    element.currentTime = 55;
    if (element.paused) {
      await act(async () => {
        await element.play();
      });
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    await settle();
    expect(puts.some((body) => Number(body.positionSeconds) < 10)).toBe(false);
    expect(
      puts.some((body) => body.sectionIndex === 1 && Number(body.positionSeconds) >= 50)
    ).toBe(true);
  });

  it("does not rewind when the server row has the same timestamp", async () => {
    localStorage.setItem(
      `ec-resume:${JOB}`,
      JSON.stringify({ positionSeconds: 1000, sectionIndex: null, updatedAt: 40 })
    );
    jobBody = baseJob({
      resume_position_seconds: 1000,
      resume_section_index: null,
      resume_updated_at: 40,
    });
    holdJob = new Promise((resolve) => {
      releaseJob = resolve;
    });
    rememberJobDetail(JOB, { job: jobBody });
    render(<Player />);
    await settle();
    const element = audio();
    mediaOf(element).duration = 4000;
    await emit(element, "loadedmetadata");
    expect(element.currentTime).toBeCloseTo(1000, 0);
    await act(async () => {
      await element.play();
    });
    element.currentTime = 1003;
    await emit(element, "timeupdate");
    releaseJob?.();
    releaseJob = null;
    holdJob = null;
    await settle();
    expect(element.currentTime).toBeCloseTo(1003, 0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    await settle();
    expect(puts.some((body) => Number(body.positionSeconds) < 1002)).toBe(false);
    expect(puts.some((body) => Number(body.positionSeconds) >= 1003)).toBe(true);
  });

  function setupTranscript() {
    jobBody = baseJob({ duration_seconds: 10, segments: [{
      index: 0, path: `audiobooks/${JOB}/sections/0000.mp3`, status: "ready", durationSeconds: 10,
    }] });
    transcriptDoc = {
      blocks: [{ id: "p1", kind: "paragraph", level: 1, text: "Wait. Now go.", charStart: 0, charEnd: 13, sectionIndex: 0 }],
      charCount: 13,
      sections: [{ index: 0, charStart: 0, charEnd: 13, durationSeconds: 10, startSeconds: 0,
        sentences: [{ start: 0, weight: 5, pauseAfter: 0 }, { start: 6, weight: 7, pauseAfter: 0 }],
      }],
    };
    transcriptTiming = { durationSeconds: 10, cues: [{ start: 0, seconds: 0 }, { start: 6, seconds: 8 }] };
  }

  it("uses measured sentence onsets on assembled timing", async () => {
    setupTranscript();
    await openPlayer();
    const element = audio();
    mediaOf(element).duration = 10;
    element.currentTime = 7.9;
    await emit(element, "timeupdate");
    fireEvent.click(screen.getByRole("button", { name: "Transcript" }));
    await settle();
    const highlight = () => document.querySelector("[data-active-sentence]")?.textContent;
    expect(highlight()).toBe("Wait.");
    element.currentTime = 8;
    await emit(element, "timeupdate");
    expect(highlight()).toBe("Now go.");
  });

  it.each([1, 1.5, 2, 3])(
    "frames the finished-book highlight at %sx from element time, no timeupdate",
    async (rate) => {
      setupTranscript();
      stubAnimationFrames();
      await openPlayer();
      const element = audio();
      mediaOf(element).duration = 10;
      element.currentTime = 7.9;
      await emit(element, "timeupdate");
      fireEvent.click(screen.getByRole("button", { name: "Transcript" }));
      await settle();
      const highlight = () => document.querySelector("[data-active-sentence]")?.textContent;
      expect(highlight()).toBe("Wait.");
      element.playbackRate = rate;
      await act(async () => {
        await element.play();
      });
      // 0.2 s of wall time at this rate. The element clock moves; no
      // timeupdate fires, so only a frame reading the element can follow.
      element.currentTime = 7.9 + 0.2 * rate;
      flushAnimationFrames(3);
      expect(highlight()).toBe("Now go.");
    }
  );

  it("shows exact timing on the matching standalone section", async () => {
    setupTranscript();
    jobBody = { ...jobBody, status: "processing", audio_url: null };
    await openPlayer();
    const element = audio();
    expect(element.src).toContain("/sections/0000.mp3");
    mediaOf(element).duration = 10;
    element.currentTime = 7.9;
    await emit(element, "timeupdate");
    fireEvent.click(screen.getByRole("button", { name: "Transcript" }));
    await settle();
    expect(document.querySelector("[data-active-sentence]")?.textContent).toBe("Wait.");
  });

  it("retries exhausted alignment polling when the transcript is reopened", async () => {
    setupTranscript();
    transcriptTimingPending = true;
    await openPlayer();
    const element = audio();
    element.currentTime = 7.9;
    await emit(element, "timeupdate");
    fireEvent.click(screen.getByRole("button", { name: "Transcript" }));
    await settle();
    await act(async () => { await vi.advanceTimersByTimeAsync(100_000); });
    expect(transcriptTimingRequests).toBe(12);
    fireEvent.click(screen.getByRole("button", { name: "Hide transcript" }));
    transcriptTimingPending = false;
    fireEvent.click(screen.getByRole("button", { name: "Transcript" }));
    await settle();
    expect(transcriptTimingRequests).toBe(13);
    expect(document.querySelector("[data-active-sentence]")?.textContent).toBe("Wait.");
  });

  it("a seek that cannot be placed does not stop later saves", async () => {
    jobBody = baseJob({ duration_seconds: null });
    transcriptDoc = {
      blocks: [
        {
          id: "p1",
          kind: "paragraph",
          level: 1,
          text: "Hello there.",
          charStart: 0,
          charEnd: 12,
          sectionIndex: 0,
        },
      ],
      charCount: 12,
      sections: [
        {
          index: 0,
          charStart: 0,
          charEnd: 12,
          durationSeconds: null,
          startSeconds: null,
          sentences: [],
        },
      ],
    };
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(
      () => new AbortController().signal
    );
    try {
      await openPlayer();
      const element = audio();
      mediaOf(element).duration = 0;
      element.currentTime = 40;
      await emit(element, "timeupdate");
      fireEvent.click(screen.getByRole("button", { name: "Transcript" }));
      await settle();
      fireEvent.click(document.querySelector("[data-block='0']")!);
      await settle();
      await emit(element, "pause");
      await settle();
      expect(puts.some((body) => Number(body.positionSeconds) >= 30)).toBe(true);
    } finally {
      timeout.mockRestore();
    }
  });

  it("skips ten seconds of book time inside a part past a hole", async () => {
    jobBody = baseJob({
      status: "processing",
      progress: 30,
      current_section: 0,
      total_sections: 3,
      audio_url: null,
      duration_seconds: null,
      segments: [
        {
          index: 0,
          status: "ready",
          path: "audiobooks/resume-book/sections/0000.mp3",
          durationSeconds: 100,
        },
        { index: 1, status: "pending", path: "", durationSeconds: null },
        {
          index: 2,
          status: "ready",
          path: "audiobooks/resume-book/sections/0002.mp3",
          durationSeconds: 80,
        },
      ],
    });
    await openPlayer();
    fireEvent.click(screen.getByRole("button", { name: "Parts" }));
    const readyRows = screen
      .getAllByRole("button")
      .filter((button) => button.textContent?.trim() === "Ready");
    const partThree = readyRows[readyRows.length - 1];
    if (!partThree) throw new Error("part 3 row is missing");
    await act(async () => {
      fireEvent.click(partThree);
    });
    const element = audio();
    expect(element.src).toContain("0002.mp3");
    element.currentTime = 20;
    fireEvent.click(screen.getByRole("button", { name: "Forward 10 seconds" }));
    expect(element.currentTime).toBe(30);
    expect(element.src).toContain("0002.mp3");
  });

  function threeSectionJob(chapters: unknown[] = []) {
    return baseJob({
      status: "processing",
      progress: 30,
      current_section: 0,
      total_sections: 3,
      audio_url: null,
      duration_seconds: null,
      segments: [0, 1, 2].map((index) => ({
        index,
        status: "ready",
        path: `audiobooks/resume-book/sections/${String(index).padStart(4, "0")}.mp3`,
        durationSeconds: 100,
      })),
      chapters,
    });
  }

  function readyPartRows() {
    return screen
      .getAllByRole("button")
      .filter((button) => button.textContent?.trim() === "Ready");
  }

  it("names the chapter containing the book time while paused on a section file", async () => {
    jobBody = threeSectionJob([
      { index: 0, title: "Chapter One", startFraction: 0, startSeconds: 0 },
      { index: 1, title: "Chapter Two", startFraction: 2 / 3, startSeconds: 200 },
    ]);
    await openPlayer();
    const element = audio();
    element.currentTime = 10;
    await emit(element, "timeupdate");
    expect(document.body.textContent).toContain("Chapter One · 1 of 2");

    fireEvent.click(screen.getByRole("button", { name: "Next chapter" }));
    // Still loading the part (its play() was already issued in the tap).
    // The label must already name the destination chapter, not fall back
    // to part-local 0.
    expect(element.src).toContain("0002.mp3");
    element.currentTime = 15;
    await emit(element, "timeupdate");
    expect(document.body.textContent).toContain("Chapter Two · 2 of 2");
  });

  it("opens a chapter on the section clock while ready but still preparing the download", async () => {
    jobBody = {
      ...threeSectionJob([
        { index: 0, title: "Chapter One", startFraction: 0, startSeconds: 0 },
        { index: 1, title: "Chapter Two", startFraction: 2 / 3, startSeconds: 200 },
      ]),
      status: "ready",
      progress: 100,
      current_section: 3,
      audio_url: null,
      download_preparing: true,
      duration_seconds: 300,
    };
    await openPlayer();
    const element = audio();
    fireEvent.click(screen.getByRole("button", { name: "Next chapter" }));
    await emit(element, "loadedmetadata");
    await emit(element, "canplay");
    await settle();
    expect(element.src).toContain("0002.mp3");
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));

    fireEvent.click(screen.getByRole("button", { name: "Previous chapter" }));
    // Book time 0 must open section 0's file, not seek to 0s inside the
    // section already loaded (the ready-status fallthrough).
    expect(element.src).toContain("0000.mp3");
    await emit(element, "loadedmetadata");
    await settle();
    expect(document.body.textContent).toContain("Chapter One · 1 of 2");
  });

  it("does not flash chapter one while the finished file replaces the section", async () => {
    jobBody = {
      ...threeSectionJob([
        { index: 0, title: "Chapter One", startFraction: 0, startSeconds: 0 },
        { index: 1, title: "Chapter Two", startFraction: 0.5, startSeconds: 100 },
      ]),
      status: "ready",
      progress: 100,
      current_section: 2,
      total_sections: 2,
      audio_url: null,
      download_preparing: true,
      duration_seconds: 200,
      segments: [0, 1].map((index) => ({
        index,
        status: "ready",
        path: `audiobooks/resume-book/sections/${String(index).padStart(4, "0")}.mp3`,
        durationSeconds: 100,
      })),
    };
    transcriptDoc = {
      blocks: [
        { id: "p1", kind: "paragraph", level: 1, text: "First.", charStart: 0, charEnd: 6, sectionIndex: 0 },
        { id: "p2", kind: "paragraph", level: 1, text: "Second.", charStart: 7, charEnd: 14, sectionIndex: 1 },
      ],
      charCount: 14,
      sections: [
        { index: 0, charStart: 0, charEnd: 6, durationSeconds: 100, startSeconds: 0,
          sentences: [{ start: 0, weight: 1, pauseAfter: 0 }] },
        { index: 1, charStart: 7, charEnd: 14, durationSeconds: 100, startSeconds: 100,
          sentences: [{ start: 7, weight: 1, pauseAfter: 0 }] },
      ],
    };
    await openPlayer();
    const element = audio();
    // Move into chapter two on its section file and play five seconds in.
    fireEvent.click(screen.getByRole("button", { name: "Next chapter" }));
    await emit(element, "loadedmetadata");
    mediaOf(element).duration = 100;
    element.currentTime = 5;
    await emit(element, "timeupdate");
    expect(document.body.textContent).toContain("Chapter Two · 2 of 2");
    expect(screen.getByTestId("play-clock").textContent).toBe("1:45");

    // The download finishes. The poll hands the element the finished file;
    // its metadata has not landed yet, so the element clock is back at 0.
    jobBody = {
      ...jobBody,
      download_preparing: false,
      audio_url: `/api/storage/audiobooks/${JOB}/full.mp3`,
    };
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    await settle();
    expect(element.src).toContain("full.mp3");
    mediaOf(element).duration = 200;
    // Neither the restarted element clock nor a timeupdate from the new
    // file may move the display back to chapter one or 0:00.
    await emit(element, "timeupdate");
    expect(document.body.textContent).toContain("Chapter Two · 2 of 2");
    expect(document.body.textContent).not.toContain("Chapter One · 1 of 2");
    expect(screen.getByTestId("play-clock").textContent).toBe("1:45");

    // When the seek lands the same place is playing on the finished file.
    await emit(element, "loadedmetadata");
    await settle();
    expect(element.currentTime).toBeCloseTo(105, 0);
    expect(document.body.textContent).toContain("Chapter Two · 2 of 2");
    expect(screen.getByTestId("play-clock").textContent).toBe("1:45");
  });

  it("keeps play intent for a second seek after the first seek lands at loadedmetadata", async () => {
    jobBody = threeSectionJob();
    await openPlayer();
    const element = audio();
    const play = vi.fn(() => new Promise<void>(() => {}));
    element.play = play;
    fireEvent.click(screen.getByRole("button", { name: "Parts" }));
    await act(async () => {
      fireEvent.click(readyPartRows()[1]!);
    });
    // The tap issued play() on the loading part; metadata lands the seek
    // and clears its pending seek before canplay (and its start) fires.
    await emit(element, "loadedmetadata");
    await settle();
    expect(play.mock.calls.length).toBe(1);
    expect(element.paused).toBe(true);

    fireEvent.keyDown(screen.getByRole("slider"), { key: "End" });
    // The second seek must still read the armed play intent and issue
    // its own play() in this handler, not element.paused.
    expect(play.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(element.src).toContain("0002.mp3");
  });

  it("keeps playing after two quick seeks while the first file is still loading", async () => {
    jobBody = threeSectionJob();
    await openPlayer();
    const element = audio();
    await act(async () => {
      await element.play();
    });
    fireEvent.click(screen.getByRole("button", { name: "Parts" }));
    await act(async () => {
      fireEvent.click(readyPartRows()[1]!);
    });
    // The part swap issued play() for the loading part in the tap. A
    // second seek now must keep the listener's playing intent, not read
    // a transient paused state mid-load.
    fireEvent.keyDown(screen.getByRole("slider"), { key: "End" });
    expect(element.src).toContain("0002.mp3");
    await emit(element, "loadedmetadata");
    await emit(element, "canplay");
    await settle();
    expect(element.currentTime).toBeGreaterThan(90);
    expect(element.paused).toBe(false);
    expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();
  });

  it("stays paused after two quick seeks while paused", async () => {
    jobBody = threeSectionJob();
    await openPlayer();
    const element = audio();
    fireEvent.click(screen.getByRole("button", { name: "Parts" }));
    await act(async () => {
      fireEvent.click(readyPartRows()[1]!);
    });
    await emit(element, "loadedmetadata");
    await emit(element, "canplay");
    await settle();
    expect(element.paused).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    expect(element.paused).toBe(true);

    fireEvent.keyDown(screen.getByRole("slider"), { key: "Home" });
    expect(element.src).toContain("0000.mp3");
    fireEvent.keyDown(screen.getByRole("slider"), { key: "End" });
    expect(element.src).toContain("0002.mp3");
    await emit(element, "loadedmetadata");
    await emit(element, "canplay");
    await settle();
    expect(element.currentTime).toBeGreaterThan(90);
    expect(element.paused).toBe(true);
    expect(screen.getByRole("button", { name: "Play" })).toBeTruthy();
  });

  it("starts playback from a Play tap issued while a seek's file is loading", async () => {
    jobBody = threeSectionJob();
    await openPlayer();
    const element = audio();
    fireEvent.click(screen.getByRole("button", { name: "Parts" }));
    await act(async () => {
      fireEvent.click(readyPartRows()[1]!);
    });
    await emit(element, "loadedmetadata");
    await emit(element, "canplay");
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));

    fireEvent.keyDown(screen.getByRole("slider"), { key: "End" });
    expect(element.src).toContain("0002.mp3");
    expect(mediaOf(element).ready).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    // `play()` was issued inside the tap, on the still-loading element.
    expect(element.paused).toBe(false);
    await emit(element, "loadedmetadata");
    await emit(element, "canplay");
    await settle();
    expect(element.paused).toBe(false);
    expect(document.body.textContent).not.toContain("Tap play again.");
  });

  it("surfaces tap-play-again when a Play tap's start is ultimately blocked", async () => {
    jobBody = threeSectionJob();
    await openPlayer();
    const element = audio();
    fireEvent.click(screen.getByRole("button", { name: "Parts" }));
    await act(async () => {
      fireEvent.click(readyPartRows()[1]!);
    });
    await emit(element, "loadedmetadata");
    await emit(element, "canplay");
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));

    fireEvent.keyDown(screen.getByRole("slider"), { key: "End" });
    element.play = () =>
      Promise.reject(new DOMException("blocked", "NotAllowedError"));
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    await settle();
    await emit(element, "loadedmetadata");
    await emit(element, "canplay");
    await settle();
    // Every attempt was blocked: the listener is told, and the transport
    // shows Play (paused audio), not a stale Pause.
    expect(document.body.textContent).toContain("Tap play again.");
    expect(screen.getByRole("button", { name: "Play" })).toBeTruthy();
  });

  it("starts playback inside a chapter tap onto a loading part", async () => {
    jobBody = threeSectionJob([
      { index: 0, title: "Chapter One", startFraction: 0, startSeconds: 0 },
      { index: 1, title: "Chapter Two", startFraction: 2 / 3, startSeconds: 200 },
    ]);
    await openPlayer();
    const element = audio();
    // Land playing on section 2 via the next chapter, then pause there.
    fireEvent.click(screen.getByRole("button", { name: "Next chapter" }));
    await emit(element, "loadedmetadata");
    await emit(element, "canplay");
    await settle();
    expect(element.src).toContain("0002.mp3");
    expect(element.paused).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));

    // Previous chapter resolves through seekAbsolute(start=true) onto
    // section 0. The destination file is switched and play() issued
    // synchronously inside this tap, before any metadata arrives.
    fireEvent.click(screen.getByRole("button", { name: "Previous chapter" }));
    expect(element.src).toContain("0000.mp3");
    expect(element.paused).toBe(false);
    await emit(element, "loadedmetadata");
    await emit(element, "canplay");
    await settle();
    expect(element.paused).toBe(false);
    expect(document.body.textContent).not.toContain("Tap play again.");
  });

  it("surfaces tap-play-again when a chapter tap's start is ultimately blocked", async () => {
    jobBody = threeSectionJob([
      { index: 0, title: "Chapter One", startFraction: 0, startSeconds: 0 },
      { index: 1, title: "Chapter Two", startFraction: 2 / 3, startSeconds: 200 },
    ]);
    await openPlayer();
    const element = audio();
    fireEvent.click(screen.getByRole("button", { name: "Next chapter" }));
    await emit(element, "loadedmetadata");
    await emit(element, "canplay");
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));

    element.play = () =>
      Promise.reject(new DOMException("blocked", "NotAllowedError"));
    fireEvent.click(screen.getByRole("button", { name: "Previous chapter" }));
    expect(element.src).toContain("0000.mp3");
    await emit(element, "loadedmetadata");
    await emit(element, "canplay");
    await settle();
    // The in-tap play and the canplay retry were both blocked: surface
    // the notice and show Play, never a silent stopped state.
    expect(document.body.textContent).toContain("Tap play again.");
    expect(screen.getByRole("button", { name: "Play" })).toBeTruthy();
  });

  function twoSectionTranscript() {
    transcriptDoc = {
      blocks: [
        { id: "p1", kind: "paragraph", text: "Wait. Now go.", charStart: 0, charEnd: 13, sectionIndex: 0 },
        { id: "p2", kind: "paragraph", text: "Later. Again.", charStart: 13, charEnd: 26, sectionIndex: 1 },
      ],
      charCount: 26,
      sections: [
        { index: 0, charStart: 0, charEnd: 13, durationSeconds: 100, startSeconds: 0,
          sentences: [{ start: 0, weight: 5, pauseAfter: 0 }, { start: 6, weight: 7, pauseAfter: 0 }] },
        { index: 1, charStart: 13, charEnd: 26, durationSeconds: 100, startSeconds: 100,
          sentences: [{ start: 0, weight: 5, pauseAfter: 0 }, { start: 6, weight: 7, pauseAfter: 0 }] },
      ],
    };
  }

  it("starts playback inside a read-along tap onto a loading part", async () => {
    jobBody = threeSectionJob();
    twoSectionTranscript();
    await openPlayer();
    const element = audio();
    mediaOf(element).duration = 100;
    mediaOf(element).ready = 4;
    fireEvent.click(screen.getByRole("button", { name: "Transcript" }));
    await settle();
    fireEvent.click(document.querySelector("[data-block='1']")!);
    // The destination file was switched and play() issued in the tap.
    expect(element.src).toContain("0001.mp3");
    expect(element.paused).toBe(false);
    await emit(element, "loadedmetadata");
    await emit(element, "canplay");
    await settle();
    expect(element.paused).toBe(false);
    expect(document.body.textContent).not.toContain("Tap play again.");
  });

  it("surfaces tap-play-again when a read-along tap's start is ultimately blocked", async () => {
    jobBody = threeSectionJob();
    twoSectionTranscript();
    await openPlayer();
    const element = audio();
    mediaOf(element).duration = 100;
    mediaOf(element).ready = 4;
    element.play = () =>
      Promise.reject(new DOMException("blocked", "NotAllowedError"));
    fireEvent.click(screen.getByRole("button", { name: "Transcript" }));
    await settle();
    fireEvent.click(document.querySelector("[data-block='1']")!);
    expect(element.src).toContain("0001.mp3");
    await emit(element, "loadedmetadata");
    await emit(element, "canplay");
    await settle();
    expect(document.body.textContent).toContain("Tap play again.");
    expect(screen.getByRole("button", { name: "Play" })).toBeTruthy();
  });

  it("keeps the autoplay-block notice for an automatic section-advance start", async () => {
    jobBody = threeSectionJob();
    await openPlayer();
    const element = audio();
    fireEvent.click(screen.getByRole("button", { name: "Parts" }));
    await act(async () => {
      fireEvent.click(readyPartRows()[1]!);
    });
    await emit(element, "loadedmetadata");
    await emit(element, "canplay");
    await settle();
    expect(element.paused).toBe(false);

    element.play = () =>
      Promise.reject(new DOMException("blocked", "NotAllowedError"));
    // The part ends on its own: the advance start is automatic, nobody
    // tapped Play for it, so a blocked result keeps its notice.
    mediaOf(element).ended = true;
    await emit(element, "ended");
    await settle();
    expect(element.src).toContain("0002.mp3");
    await emit(element, "loadedmetadata");
    await emit(element, "canplay");
    await settle();
    expect(document.body.textContent).toContain("Tap play again.");
    expect(screen.getByRole("button", { name: "Play" })).toBeTruthy();
  });

  function generatingWithFirstSection() {
    return baseJob({
      status: "processing",
      progress: 50,
      current_section: 0,
      total_sections: 2,
      audio_url: null,
      duration_seconds: null,
      segments: [
        {
          index: 0,
          status: "ready",
          path: `audiobooks/${JOB}/sections/0000.mp3`,
          durationSeconds: 200,
        },
      ],
    });
  }

  function generatingWithoutAudio() {
    return baseJob({
      status: "processing",
      progress: 10,
      current_section: 0,
      total_sections: 2,
      audio_url: null,
      duration_seconds: null,
      segments: [],
    });
  }

  it("autoplays a just-created book when its first section becomes playable", async () => {
    jobBody = generatingWithoutAudio();
    // The voice page's Create marks the fresh job before replacing here.
    markAutoplayIntent(JOB);
    await openPlayer();
    const element = audio();
    expect(element.paused).toBe(true);
    expect(element.src).not.toContain(".mp3");

    // The first section lands on a poll and attaches, still paused: the
    // start waits for the data, not just the URL.
    jobBody = generatingWithFirstSection();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    await settle();
    expect(element.src).toContain("0000.mp3");
    expect(element.paused).toBe(true);

    await emit(element, "canplay");
    await settle();
    expect(element.paused).toBe(false);
    expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();
    expect(document.body.textContent).not.toContain(
      "Your audiobook is ready. Tap play to listen."
    );
  });

  it("does not autoplay when an existing book is opened from the library", async () => {
    jobBody = generatingWithFirstSection();
    await openPlayer();
    const element = audio();
    expect(element.src).toContain("0000.mp3");
    await emit(element, "canplay");
    await settle();
    expect(element.paused).toBe(true);
    expect(screen.getByRole("button", { name: "Play" })).toBeTruthy();
    expect(document.body.textContent).not.toContain(
      "Your audiobook is ready. Tap play to listen."
    );
    expect(document.body.textContent).not.toContain("Tap play again.");
  });

  it("shows the ready prompt with an emphasized Play when autoplay is blocked, once only", async () => {
    jobBody = generatingWithFirstSection();
    markAutoplayIntent(JOB);
    await openPlayer();
    const element = audio();
    expect(element.src).toContain("0000.mp3");
    const blocked = vi.fn(() =>
      Promise.reject(new DOMException("blocked", "NotAllowedError"))
    );
    element.play = blocked;
    await emit(element, "canplay");
    await settle();
    expect(element.paused).toBe(true);
    expect(blocked).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain(
      "Your audiobook is ready. Tap play to listen."
    );
    expect(document.body.textContent).not.toContain("Tap play again.");
    const playButton = screen.getByRole("button", { name: "Play" });
    expect(playButton.dataset.emphasized).toBe("true");
    expect(playButton.className).toContain("bg-primary");

    // A second canplay is not a second automatic try.
    await emit(element, "canplay");
    await settle();
    expect(blocked).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain(
      "Your audiobook is ready. Tap play to listen."
    );
  });

  it("cancels the automatic start when the listener pauses before the first audio plays", async () => {
    jobBody = generatingWithFirstSection();
    markAutoplayIntent(JOB);
    await openPlayer();
    const element = audio();
    let calls = 0;
    element.play = vi.fn(() => {
      calls += 1;
      mediaOf(element).paused = false;
      element.dispatchEvent(new Event("play"));
      element.dispatchEvent(new Event("playing"));
      return Promise.resolve();
    });
    // Play is tapped while the section is still loading (no canplay yet),
    // then paused again. The later canplay must not restart it.
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    await settle();
    expect(element.paused).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    await settle();
    expect(element.paused).toBe(true);
    await emit(element, "canplay");
    await settle();
    expect(element.paused).toBe(true);
    expect(calls).toBe(1);
  });

  it("does not autoplay after leaving and returning to a just-created book", async () => {
    jobBody = generatingWithoutAudio();
    markAutoplayIntent(JOB);
    const first = render(<Player />);
    await settle();
    first.unmount();
    await settle();

    jobBody = generatingWithFirstSection();
    render(<Player />);
    await settle();
    const element = audio();
    expect(element.src).toContain("0000.mp3");
    await emit(element, "canplay");
    await settle();
    expect(element.paused).toBe(true);
    expect(document.body.textContent).not.toContain(
      "Your audiobook is ready. Tap play to listen."
    );
  });
});

function installLiveBook() {
  jobBody = baseJob({
    status: "processing", progress: 60, current_section: 3, total_sections: 4,
    duration_seconds: 60,
    segments: [0, 1, 2].map((index) => ({
      index, status: "ready", path: "audiobooks/" + JOB + "/sections/000" + index + ".mp3", durationSeconds: 20,
    })),
  });
  let holdLast: Promise<void> | undefined;
  let playlistHold: Promise<void> | undefined;
  let releasePlaylistHold: (() => void) | undefined;
  let missing = false;
  let requested = 0;
  let playlists = 0;
  class Buffer extends EventTarget {
    mode = "sequence";
    timestampOffset = 0;
    updating = false;
    appendBuffer(data: Uint8Array) {
      const element = audio();
      const row = mediaOf(element);
      row.bufferedEnd = (data[0]! + 1) * 20;
      row.ready = 4;
      row.duration = Infinity;
      element.dispatchEvent(new Event("durationchange"));
      queueMicrotask(() => this.dispatchEvent(new Event("updateend")));
    }
  }
  class MediaSource extends EventTarget {
    readyState = "open";
    static isTypeSupported() { return true; }
    addSourceBuffer() { return new Buffer(); }
    endOfStream() { this.readyState = "ended"; }
  }
  vi.stubGlobal("MediaSource", MediaSource);
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL() { return "blob:live-fixture"; }
    static revokeObjectURL() {}
  });
  liveFixture = async (url) => {
    if (url.endsWith(".m3u8")) {
      playlists++;
      if (playlistHold) await playlistHold;
      return new Response(hlsEventPlaylist([0, 1, 2].map((index) => ({
        uri: "live/" + index + ".mp3", seconds: 20,
      })), 100, jobBody.status === "ready"));
    }
    const index = Number(url.split("/").at(-1)?.split(".")[0]);
    if (index === 2) {
      requested++;
      await holdLast;
      if (missing) return new Response(null, { status: 503 });
    }
    return new Response(new Uint8Array([index]));
  };
  return {
    hold: () => {
      let resolve!: () => void;
      holdLast = new Promise<void>((done) => { resolve = done; });
      return resolve;
    },
    fail: () => { missing = true; },
    requested: () => requested,
    playlists: () => playlists,
    holdPlaylists: () => {
      playlistHold = new Promise<void>((resolve) => { releasePlaylistHold = resolve; });
      return () => {
        playlistHold = undefined;
        releasePlaylistHold?.();
        releasePlaylistHold = undefined;
      };
    },
  };
}

async function livePlayer(playing = false) {
  const fixture = installLiveBook();
  await openPlayer();
  const element = audio();
  expect(liveSessionAttached(element)).toBe(true);
  expect(element.buffered.end(0)).toBe(40);
  element.currentTime = 6;
  await emit(element, "timeupdate");
  fireEvent.click(screen.getByRole("button", { name: "Choose speed" }));
  fireEvent.click(screen.getByRole("option", { name: "1.65×" }));
  expect(element.playbackRate).toBe(1.65);
  if (playing) fireEvent.click(screen.getByRole("button", { name: "Play" }));
  return { ...fixture, element };
}

function seekNearEnd() {
  // End is a native Radix keyboard commit; a live seek stays inside the last frame.
  fireEvent.keyDown(screen.getByRole("slider"), { key: "End" });
}

describe("live seek through the player page", () => {
  it.each(["paused", "playing", "ready"])("lands a published, unbuffered seek while %s", async (mode) => {
    const { element, requested } = await livePlayer(mode === "playing");
    if (mode === "ready") {
      jobBody = { ...jobBody, status: "ready", progress: 100 };
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(liveSessionAttached(element)).toBe(true);
    }
    seekNearEnd();
    await settle();
    expect(requested()).toBe(1);
    expect(element.currentTime).toBeGreaterThan(59);
    expect(element.currentTime).toBeLessThan(60);
    expect(element.paused).toBe(mode !== "playing");
    if (mode !== "playing") fireEvent.click(screen.getByRole("button", { name: "Play" }));
    expect(element.paused).toBe(false);
    expect(element.currentTime).toBeGreaterThan(59);
    expect(element.playbackRate).toBe(1.65);
  });

  it.each([false, true])("defers Play and honors a subsequent Pause (%s) while polling", async (pause) => {
    const { element, hold, requested } = await livePlayer();
    element.currentTime = 35;
    const unblock = hold();
    fireEvent.click(screen.getByRole("button", { name: "Forward 10 seconds" }));
    await settle();
    expect(requested()).toBe(1);
    expect(screen.getByTestId("play-clock").textContent).toBe("0:45");
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    expect(element.paused).toBe(true);
    if (pause) fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    jobBody = { ...jobBody, progress: 75 };
    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    expect(element.currentTime).toBe(35);
    expect(screen.getByTestId("play-clock").textContent).toBe("0:45");
    unblock();
    await settle();
    expect(element.currentTime).toBe(45);
    expect(element.paused).toBe(pause);
    expect(JSON.parse(localStorage.getItem("ec-resume:" + JOB)!).positionSeconds).toBe(45);
    expect(puts.at(-1)?.positionSeconds).toBe(45);
  });

  it("a backward seek beats an older pending seek and its append", async () => {
    const { element, hold } = await livePlayer();
    const unblock = hold();
    seekNearEnd();
    await settle();
    fireEvent.keyDown(screen.getByRole("slider"), { key: "Home" });
    await settle();
    unblock();
    await settle();
    expect(element.currentTime).toBe(0);
    expect(element.paused).toBe(true);
    expect(puts.at(-1)?.positionSeconds).toBe(0);
  });

  it("keeps saves at the actual position until fallback metadata lands", async () => {
    const { element, fail } = await livePlayer();
    element.currentTime = 35;
    fail();
    fireEvent.click(screen.getByRole("button", { name: "Forward 10 seconds" }));
    await settle();
    expect(element.src).toContain("/sections/0002.mp3");
    expect(puts.some((row) => row.positionSeconds === 5)).toBe(false);
    mediaOf(element).duration = 20;
    mediaOf(element).ready = 4;
    await emit(element, "loadedmetadata");
    await settle();
    expect(element.currentTime).toBe(5);
    expect(element.paused).toBe(true);
    expect(puts.at(-1)).toMatchObject({ positionSeconds: 5, sectionIndex: 2 });
  });

  it("pressing Play while a live-seek fallback file loads starts inside the tap", async () => {
    const { element, fail } = await livePlayer();
    element.currentTime = 35;
    fail();
    fireEvent.click(screen.getByRole("button", { name: "Forward 10 seconds" }));
    await settle();
    expect(element.src).toContain("/sections/0002.mp3");
    expect(element.paused).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    // The tap itself called `play()` on the loading section file, so the
    // start is not left to run outside the gesture when metadata lands.
    expect(element.paused).toBe(false);

    mediaOf(element).duration = 20;
    mediaOf(element).ready = 4;
    await emit(element, "loadedmetadata");
    await emit(element, "canplay");
    await settle();
    expect(element.currentTime).toBe(5);
    expect(element.paused).toBe(false);
    expect(document.body.textContent).not.toContain("Tap play again.");
  });

  it("surfaces tap-play-again when a Parts tap's fallback start is blocked", async () => {
    const { element, fail } = await livePlayer();
    fail();
    element.play = () =>
      Promise.reject(new DOMException("blocked", "NotAllowedError"));
    fireEvent.click(screen.getByRole("button", { name: "Parts" }));
    const readyRows = screen
      .getAllByRole("button")
      .filter((button) => button.textContent?.trim() === "Ready");
    await act(async () => {
      fireEvent.click(readyRows[2]!);
    });
    await settle();
    // The live append failed, so the tap fell back to the section file
    // asynchronously — no play() was issued inside the tap for this file,
    // so a blocked start surfaces instead of stalling silently.
    expect(element.src).toContain("/sections/0002.mp3");
    mediaOf(element).duration = 20;
    mediaOf(element).ready = 4;
    await emit(element, "loadedmetadata");
    await emit(element, "canplay");
    await settle();
    expect(document.body.textContent).toContain("Tap play again.");
    expect(screen.getByRole("button", { name: "Play" })).toBeTruthy();
  });

  it("explains a skip beyond the published prefix and preserves progress", async () => {
    const { element } = await livePlayer();
    element.currentTime = 55;
    await emit(element, "timeupdate");
    fireEvent.click(screen.getByRole("button", { name: "Forward 10 seconds" }));
    await settle();
    expect(screen.getByText("That audio isn't ready yet.")).toBeTruthy();
    expect(element.currentTime).toBe(55);
    expect(puts.at(-1)?.positionSeconds).toBe(55);
  });

  it("keeps the clock on the live element without re-attaching on playhead renders", async () => {
    const { element, playlists } = await livePlayer();
    expect(liveSessionAttached(element)).toBe(true);
    const before = playlists();
    for (const at of [10, 15, 20, 25, 30, 35]) {
      element.currentTime = at;
      await emit(element, "timeupdate");
    }
    await settle();
    // Playhead renders must not re-run the live attach: each re-run queues
    // another playlist sync behind the appends, starving them, and its
    // cleanup discards the audioUrl update that tells the page the element
    // is on the live timeline (the clock then clips to the first part).
    // One watch-ahead sync may append the next segment as the playhead
    // nears the buffered end; a re-attach per render would fetch per emit.
    expect(playlists() - before).toBeLessThanOrEqual(1);
    expect(screen.getByTestId("play-clock").textContent).toBe("0:35");
  });

  it("keeps the clock on the live element while page state still holds the section URL", async () => {
    const fixture = installLiveBook();
    const unhold = fixture.holdPlaylists();
    await openPlayer();
    const element = audio();
    // The page seeded the first part file and its live attach is still
    // waiting on the held playlist.
    expect(element.src).toContain("/sections/0000.mp3");
    // Invalidate that attach (as a release would), then put the same
    // element on the live timeline directly. Page audioUrl still names
    // the part file: the clock must follow the element, not clip to the
    // part's 20 s span.
    releaseLiveSession(element);
    unhold();
    const result = await syncLivePlayback({
      audio: element,
      playlistUrl: `/api/storage/audiobooks/${JOB}/live.m3u8`,
      jobId: JOB,
      resumeAt: 0,
      play: false,
      listenerPaused: true,
    });
    expect(result.attached).toBe(true);
    expect(liveSessionAttached(element)).toBe(true);
    // Hold the playlist again so the page's own attach cannot catch
    // audioUrl up before the assertion: page state still names the part.
    const unholdAgain = fixture.holdPlaylists();
    element.currentTime = 35;
    await emit(element, "timeupdate");
    expect(screen.getByTestId("play-clock").textContent).toBe("0:35");
    unholdAgain();
    await settle();
  });

  function setupLiveTranscript(timingDuration: number) {
    transcriptDoc = {
      blocks: [
        { id: "p1", kind: "paragraph", level: 1, text: "Wait. Now go.", charStart: 0, charEnd: 13, sectionIndex: 0 },
        { id: "p2", kind: "paragraph", level: 1, text: "Later part.", charStart: 15, charEnd: 26, sectionIndex: 1 },
        { id: "p3", kind: "paragraph", level: 1, text: "Last part.", charStart: 28, charEnd: 38, sectionIndex: 2 },
      ],
      charCount: 38,
      sections: [
        { index: 0, charStart: 0, charEnd: 14, durationSeconds: 20, startSeconds: 0,
          sentences: [{ start: 0, weight: 5, pauseAfter: 0 }, { start: 6, weight: 7, pauseAfter: 0 }] },
        { index: 1, charStart: 15, charEnd: 27, durationSeconds: 20, startSeconds: 20, sentences: [{ start: 0, weight: 11, pauseAfter: 0 }] },
        { index: 2, charStart: 28, charEnd: 38, durationSeconds: 20, startSeconds: 40, sentences: [{ start: 0, weight: 10, pauseAfter: 0 }] },
      ],
    };
    transcriptTiming = {
      durationSeconds: timingDuration,
      cues: [{ start: 0, seconds: 0 }, { start: 6, seconds: 16 }],
    };
  }

  it("uses measured sentence onsets on the live timeline", async () => {
    setupLiveTranscript(20);
    const { element } = await livePlayer();
    fireEvent.click(screen.getByRole("button", { name: "Transcript" }));
    await settle();
    expect(transcriptTimingRequests).toBeGreaterThan(0);
    const highlight = () => document.querySelector("[data-active-sentence]")?.textContent;
    // Weight-model onset for "Now go." is ~8.3 s; the measured onset is
    // 16 s, so at 12 s the measured highlight still sits on "Wait.".
    element.currentTime = 12;
    await emit(element, "timeupdate");
    expect(highlight()).toBe("Wait.");
    element.currentTime = 16;
    await emit(element, "timeupdate");
    expect(highlight()).toBe("Now go.");
  });

  it("ignores measured onsets from a different-length take on the live timeline", async () => {
    setupLiveTranscript(10);
    const { element } = await livePlayer();
    fireEvent.click(screen.getByRole("button", { name: "Transcript" }));
    await settle();
    element.currentTime = 12;
    await emit(element, "timeupdate");
    // Timing describes a 10 s take; the live part is 20 s, so the
    // weight-model highlight (sentence two by 12 s) stands.
    expect(document.querySelector("[data-active-sentence]")?.textContent).toBe("Now go.");
  });

  it.each([1, 1.5, 2, 3])(
    "frames the live-book highlight at %sx from element time, no timeupdate",
    async (rate) => {
      setupLiveTranscript(20);
      stubAnimationFrames();
      const { element } = await livePlayer();
      element.playbackRate = rate;
      element.currentTime = 15.9;
      await emit(element, "timeupdate");
      fireEvent.click(screen.getByRole("button", { name: "Transcript" }));
      await settle();
      const highlight = () => document.querySelector("[data-active-sentence]")?.textContent;
      // The measured onset of "Now go." is 16 s, so 15.9 s still shows "Wait.".
      expect(highlight()).toBe("Wait.");
      await act(async () => {
        await element.play();
      });
      // 0.2 s of wall time at this rate, past the onset at every rate. No
      // timeupdate fires after this, so only a frame reading the live
      // element clock can move the highlight.
      element.currentTime = 15.9 + 0.2 * rate;
      flushAnimationFrames(3);
      expect(highlight()).toBe("Now go.");
    }
  );

  it("frames the highlight on the live element while page state still holds the section URL", async () => {
    setupLiveTranscript(20);
    stubAnimationFrames();
    const fixture = installLiveBook();
    const unhold = fixture.holdPlaylists();
    await openPlayer();
    const element = audio();
    // The page seeded the first part file and its live attach is still
    // waiting on the held playlist.
    expect(element.src).toContain("/sections/0000.mp3");
    // Invalidate that attach (as a release would), then put the same
    // element on the live timeline directly, as #559 allows: the element
    // is on the live (blob) source while page `audioUrl` still names the
    // part file, and the transcript position is already the live timeline.
    releaseLiveSession(element);
    unhold();
    const result = await syncLivePlayback({
      audio: element,
      playlistUrl: `/api/storage/audiobooks/${JOB}/live.m3u8`,
      jobId: JOB,
      resumeAt: 0,
      play: false,
      listenerPaused: true,
    });
    expect(result.attached).toBe(true);
    expect(liveSessionAttached(element)).toBe(true);
    // Hold the playlist again so the page's own attach cannot catch
    // `audioUrl` up to the live source before the assertions.
    const unholdAgain = fixture.holdPlaylists();
    expect(element.src).not.toContain("/sections/");
    element.currentTime = 15.9;
    await emit(element, "timeupdate");
    fireEvent.click(screen.getByRole("button", { name: "Transcript" }));
    await settle();
    const highlight = () => document.querySelector("[data-active-sentence]")?.textContent;
    // The measured onset of "Now go." is 16 s, so 15.9 s still shows "Wait.".
    expect(highlight()).toBe("Wait.");
    element.playbackRate = 2;
    await act(async () => {
      await element.play();
    });
    // 0.2 s of wall time at 2x, past the onset. No timeupdate fires, and
    // the element source differs from the stale section `audioUrl`, so
    // only trusting the attached live element can move the highlight.
    element.currentTime = 15.9 + 0.2 * 2;
    flushAnimationFrames(3);
    expect(highlight()).toBe("Now go.");
    unholdAgain();
    await settle();
  });
});
