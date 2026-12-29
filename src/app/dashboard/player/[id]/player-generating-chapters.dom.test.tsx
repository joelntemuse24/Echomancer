/**
 * @vitest-environment jsdom
 *
 * While a whole book is still generating, the chapter list shows titled
 * chapters from the early tree. Chapters whose audio has rendered are
 * seekable; later ones are listed disabled as generating, with no time
 * derived from their placeholder fraction.
 */
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlaybackProvider } from "@/components/playback-provider";
import { forgetJob } from "@/lib/nav/screen-cache";
import { resetClientSearchForTests } from "@/lib/nav/client-search";
import { chapterListStorageKey } from "@/components/player-chapter-sheet";
import PlayerPage from "./page";

const JOB = "generating-chapters-book";

vi.mock("next/navigation", () => ({
  usePathname: () => `/dashboard/player/${JOB}`,
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
    back: vi.fn(),
  }),
}));

vi.mock("next/link", () => ({
  default: ({ children, href }: { children?: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

let jobBody: Record<string, unknown>;

beforeEach(() => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  if (!("ResizeObserver" in window)) {
    class ResizeObserverStub {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  }
  resetClientSearchForTests();
  localStorage.clear();
  forgetJob(JOB);
  localStorage.setItem(chapterListStorageKey(JOB), "1");
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => "visible",
  });
  jobBody = {
    id: JOB,
    book_title: "Harbor",
    voice_name: "Drew",
    status: "processing",
    progress: 35,
    current_section: 1,
    total_sections: 4,
    audio_url: null,
    duration_seconds: 30,
    error_message: null,
    created_at: "2026-12-29T00:00:00.000Z",
    updated_at: "2026-12-29T00:00:00.000Z",
    job_kind: "takehome",
    tts_provider: "drew",
    segments: [
      { index: 0, status: "ready", path: `audiobooks/${JOB}/sections/0000.mp3`, durationSeconds: 10 },
      { index: 1, status: "ready", path: `audiobooks/${JOB}/sections/0001.mp3`, durationSeconds: 20 },
      { index: 2, status: "retry", path: `audiobooks/${JOB}/sections/0002.mp3` },
      { index: 3, status: "retry", path: `audiobooks/${JOB}/sections/0003.mp3` },
    ],
    chapters: [
      { index: 0, title: "Chapter One", startFraction: 0, startSeconds: 0, endSeconds: 10 },
      { index: 1, title: "Chapter Two", startFraction: 0.3333, startSeconds: 10, endSeconds: 30 },
      { index: 2, title: "Chapter Three", startFraction: 0, generating: true },
      { index: 3, title: "Chapter Four", startFraction: 0, generating: true },
    ],
    resume_position_seconds: null,
    resume_section_index: null,
    resume_updated_at: null,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/position")) return json({ positionSeconds: null, sectionIndex: null, updatedAt: null });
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
  localStorage.clear();
  forgetJob(JOB);
});

async function settle() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe("player chapter list while generating", () => {
  it("shows titled chapters instead of Parts and marks unrendered rows generating", async () => {
    render(
      <PlaybackProvider>
        <PlayerPage />
      </PlaybackProvider>
    );
    await settle();

    expect(screen.getByRole("button", { name: /Chapter One.*starts 0:00/i })).toBeTruthy();
    const later = screen.getByRole("button", { name: /Chapter Three, generating/i });
    expect((later as HTMLButtonElement).disabled).toBe(true);
    expect(later.textContent).not.toContain("0:27");
    expect(screen.queryByText("Parts")).toBeNull();
  });
});
