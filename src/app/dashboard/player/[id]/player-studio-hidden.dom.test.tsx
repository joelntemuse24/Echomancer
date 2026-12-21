/** @vitest-environment jsdom */
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlaybackProvider } from "@/components/playback-provider";
import { forgetJob, rememberJobDetail } from "@/lib/nav/screen-cache";
import { resetClientSearchForTests } from "@/lib/nav/client-search";
import PlayerPage from "./page";

const JOB = "studio-hidden-book";
const previous = process.env.NEXT_PUBLIC_STUDIO_ENABLED;

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/player/studio-hidden-book",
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

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const jobBody = {
  id: JOB,
  book_title: "Harbor",
  voice_name: "Drew",
  status: "ready",
  progress: 100,
  current_section: 1,
  total_sections: 1,
  audio_url: "/api/storage/audiobooks/studio-hidden-book/full.mp3",
  duration_seconds: 40,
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
};

beforeEach(() => {
  delete process.env.NEXT_PUBLIC_STUDIO_ENABLED;
  window.history.replaceState(null, "", `/dashboard/player/${JOB}?studio=1`);
  resetClientSearchForTests();
  forgetJob(JOB);
  rememberJobDetail(JOB, { job: jobBody });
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
  if (!("ResizeObserver" in window)) {
    class ResizeObserverStub {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  }
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/position")) {
        return json({ positionSeconds: null, sectionIndex: null, updatedAt: null });
      }
      if (url.includes("/bookmarks")) return json({ bookmarks: [] });
      if (url.includes("/transcript")) return json({ error: "missing" }, 404);
      if (url.includes(`/api/jobs/${JOB}`)) return json({ job: jobBody });
      return json({});
    })
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  forgetJob(JOB);
  if (previous === undefined) delete process.env.NEXT_PUBLIC_STUDIO_ENABLED;
  else process.env.NEXT_PUBLIC_STUDIO_ENABLED = previous;
});

describe("player Studio while the flag is off", () => {
  it("hides Studio, ignores ?studio=1, and does not prefetch Studio APIs", async () => {
    render(
      <PlaybackProvider>
        <PlayerPage />
      </PlaybackProvider>
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(await screen.findByRole("button", { name: "Transcript" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Studio" })).toBeNull();
    expect(screen.queryByRole("dialog", { name: "Studio" })).toBeNull();
    const fetchMock = vi.mocked(fetch);
    const urls = fetchMock.mock.calls.map(([input]) => String(input));
    expect(urls.some((url) => url.includes(`/api/jobs/${JOB}/studio`))).toBe(false);
    expect(urls.some((url) => url.includes(`/api/jobs/${JOB}/pronunciation`))).toBe(false);
  });
});
