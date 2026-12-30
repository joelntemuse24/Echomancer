/**
 * @vitest-environment jsdom
 *
 * Position saves from one tab are serialized: a seek save and the pause
 * save its source change causes (or a hidden save and pagehide) must not
 * both PUT with the same `expectedUpdatedAt` and 409 against each other.
 * The compare-and-swap still guards a genuine write from another device.
 */
import { useEffect } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePlaybackResume } from "./use-playback-resume";
import type { StoredResume } from "@/lib/player/playback-position";

const JOB = "resume-serialization-book";

type ServerRow = { positionSeconds: number; sectionIndex: number | null; updatedAt: number };
type ResumeApi = ReturnType<typeof usePlaybackResume>;

type ApiRef = { current: ResumeApi | null };
const apiRef: ApiRef = { current: null };
const hostState: {
  playing: boolean;
  live: { positionSeconds: number; sectionIndex: number | null } | null;
  adopted: StoredResume | null;
} = { playing: false, live: null, adopted: null };
let server: ServerRow;
let puts: Array<Record<string, unknown>>;
let conflicts: number;
let holdPuts: boolean;
let putReleasers: Array<() => void>;
let inFlight: number;
let maxInFlight: number;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function captureApi(resume: ResumeApi) {
  apiRef.current = resume;
}

function adoptRow(row: StoredResume) {
  hostState.adopted = row;
}

function Harness() {
  const resume = usePlaybackResume(JOB, true);
  useEffect(() => {
    captureApi(resume);
    resume.bindHost({
      playing: () => hostState.playing,
      live: () => hostState.live,
      adopt: adoptRow,
    });
  }, [resume]);
  return null;
}

async function flush() {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

beforeEach(() => {
  apiRef.current = null;
  hostState.adopted = null;
  hostState.playing = false;
  hostState.live = null;
  server = { positionSeconds: 50, sectionIndex: null, updatedAt: 100 };
  puts = [];
  conflicts = 0;
  holdPuts = false;
  putReleasers = [];
  inFlight = 0;
  maxInFlight = 0;
  localStorage.clear();
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes(`/api/jobs/${JOB}/position`) && method === "GET") {
        return Promise.resolve(json(server));
      }
      if (url.includes(`/api/jobs/${JOB}/position`) && method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        puts.push(body);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        return new Promise<Response>((resolve) => {
          const finish = () => {
            inFlight -= 1;
            if (body.force !== true && body.expectedUpdatedAt !== server.updatedAt) {
              conflicts += 1;
              resolve(json({ stale: true, ...server }, 409));
              return;
            }
            server = {
              positionSeconds: Number(body.positionSeconds) || 0,
              sectionIndex: (body.sectionIndex as number | null) ?? null,
              updatedAt: server.updatedAt + 10,
            };
            resolve(json(server));
          };
          if (holdPuts) putReleasers.push(finish);
          else finish();
        });
      }
      return Promise.resolve(json({}));
    })
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

async function openHook() {
  render(<Harness />);
  await flush();
  apiRef.current!.noteServer({ positionSeconds: 50, sectionIndex: null, updatedAt: 100 });
  apiRef.current!.releaseUnrestored();
  await flush();
}

describe("usePlaybackResume save serialization", () => {
  it("serializes overlapping saves and sends the newest with the returned clock", async () => {
    await openHook();
    holdPuts = true;
    act(() => {
      apiRef.current!.remember({ positionSeconds: 60, sectionIndex: null }, "seek");
    });
    act(() => {
      apiRef.current!.remember({ positionSeconds: 70, sectionIndex: null }, "pause");
    });
    act(() => {
      apiRef.current!.remember({ positionSeconds: 80, sectionIndex: null }, "hide");
    });
    // One PUT in flight; the later saves coalesced instead of racing it.
    expect(puts).toHaveLength(1);
    expect(maxInFlight).toBe(1);

    holdPuts = false;
    putReleasers.shift()?.();
    await flush();

    expect(puts).toHaveLength(2);
    expect(puts[1]).toMatchObject({ positionSeconds: 80, expectedUpdatedAt: 110 });
    expect(conflicts).toBe(0);
    expect(maxInFlight).toBe(1);
    expect(server.positionSeconds).toBe(80);
    const stored = JSON.parse(localStorage.getItem(`ec-resume:${JOB}`) ?? "{}") as ServerRow;
    expect(stored.positionSeconds).toBe(80);
  });

  it("still retries a genuine other-device conflict while playing", async () => {
    await openHook();
    // Another device advances the row after this tab read it.
    server = { positionSeconds: 900, sectionIndex: null, updatedAt: 200 };
    hostState.playing = true;
    hostState.live = { positionSeconds: 120, sectionIndex: null };
    act(() => {
      apiRef.current!.remember({ positionSeconds: 120, sectionIndex: null }, "pause");
    });
    await flush();

    expect(puts).toHaveLength(2);
    expect(puts[0]).toMatchObject({ positionSeconds: 120, expectedUpdatedAt: 100 });
    expect(puts[1]).toMatchObject({ positionSeconds: 120, expectedUpdatedAt: 200 });
    expect(conflicts).toBe(1);
    expect(hostState.adopted).toBeNull();
    expect(server.positionSeconds).toBe(120);
  });

  it("adopts a genuine conflict while idle and saves from the adopted clock", async () => {
    await openHook();
    server = { positionSeconds: 900, sectionIndex: null, updatedAt: 200 };
    hostState.playing = false;
    hostState.live = { positionSeconds: 120, sectionIndex: null };
    act(() => {
      apiRef.current!.remember({ positionSeconds: 120, sectionIndex: null }, "pause");
    });
    await flush();

    expect(hostState.adopted).toMatchObject({ positionSeconds: 900, updatedAt: 200 });
    expect(server.positionSeconds).toBe(900);

    hostState.live = { positionSeconds: 905, sectionIndex: null };
    act(() => {
      apiRef.current!.remember({ positionSeconds: 905, sectionIndex: null }, "pause");
    });
    await flush();
    expect(puts.at(-1)).toMatchObject({ positionSeconds: 905, expectedUpdatedAt: 200 });
    expect(server.positionSeconds).toBe(905);
  });
});
