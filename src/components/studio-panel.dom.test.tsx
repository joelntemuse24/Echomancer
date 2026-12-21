/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlaybackProvider } from "@/components/playback-provider";
import { StudioPanel } from "./studio-panel";
import { invalidateStudioPrefetch, prefetchStudio } from "@/lib/studio/prefetch";
import { playStudioBlob, stopStudioAudition } from "@/lib/studio/audition";

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/player/book-1",
}));

vi.mock("@/lib/studio/audition", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/studio/audition")>();
  return {
    ...actual,
    stopStudioAudition: vi.fn(() => actual.stopStudioAudition()),
    playStudioBlob: vi.fn(async () => ({}) as HTMLAudioElement),
    playStudioUrl: vi.fn(async () => ({}) as HTMLAudioElement),
  };
});

const STUDIO = {
  entitled: false,
  assignment: { byChapter: { "0": "drew" }, bySpeaker: {} },
  chapters: [{ index: 0, title: "Opening", speakers: ["Narrator"], sectionCount: 2 }],
  speakers: ["Narrator"],
  sections: [
    {
      index: 0,
      chapterIndex: 0,
      chapterTitle: "Opening",
      speaker: "Narrator",
      text: "Hello.",
      voiceId: "drew",
      preDelayMs: 0,
      speed: 1,
      volumeDb: 0,
    },
  ],
  dialogueStatus: "idle",
  music: { enabled: false, volumeDb: -12, duckRatio: 0.3, present: false },
  defaultVoiceId: "drew",
};

beforeEach(() => {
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
      if (url.includes("/studio")) {
        return new Response(JSON.stringify(STUDIO), { status: 200 });
      }
      if (url.includes("/api/tts/voices")) {
        return new Response(JSON.stringify({ voices: [{ id: "drew", name: "Drew" }] }), {
          status: 200,
        });
      }
      if (url.includes("/pronunciation")) {
        return new Response(JSON.stringify({ entries: [] }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    })
  );
});

afterEach(() => {
  cleanup();
  invalidateStudioPrefetch("book-1");
  vi.unstubAllGlobals();
});

describe("StudioPanel", () => {
  it("opens as a side sheet with the Premium gate and no native selects", async () => {
    const onClose = vi.fn();
    render(
      <>
        <button type="button" id="studio-trigger">
          Studio
        </button>
        <PlaybackProvider>
          <StudioPanel jobId="book-1" open onClose={onClose} />
        </PlaybackProvider>
      </>
    );

    const dialog = await screen.findByRole("dialog", { name: "Studio" });
    expect(dialog.className).toContain("md:w-[28rem]");
    expect(dialog.className).not.toContain("bg-black/50");
    expect(dialog.className).not.toContain("shadow-xl");
    expect(screen.getByRole("heading", { name: "Studio is part of Premium" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "See plans" }).getAttribute("href")).toBe("/pricing");
    expect(dialog.querySelector("select")).toBeNull();
    expect(dialog.querySelector('input[type="range"]')).toBeNull();
    expect(dialog.querySelector('input[type="checkbox"]')).toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: "Sections" }));
    await waitFor(() => {
      expect(screen.getAllByRole("slider").length).toBe(3);
    });
    expect(screen.getByText("Pause before section")).toBeTruthy();
    expect(screen.getByText("1.00×")).toBeTruthy();
    expect(screen.getByText("Adjust pause, speed, and volume for any section, or regenerate a take.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Apply changes" }).getAttribute("aria-describedby")).toBe(
      "studio-premium-gate"
    );

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });

  it("opens from a prefetch and seeks the playing section", async () => {
    const onSeek = vi.fn();
    await prefetchStudio("book-1");
    render(
      <PlaybackProvider>
        <StudioPanel
          jobId="book-1"
          open
          onClose={() => undefined}
          currentSectionIndex={0}
          onSeekSection={onSeek}
        />
      </PlaybackProvider>
    );
    await screen.findByRole("dialog", { name: "Studio" });
    expect(screen.queryByText("Opening Studio…")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Sections" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Section" })).toBeTruthy();
    });
    expect(onSeek).not.toHaveBeenCalled();
  });

  it("hydrates the playing section after a cold Studio load", async () => {
    invalidateStudioPrefetch("book-1");
    let releaseStudio: ((value: Response) => void) | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/jobs/book-1/studio") && !url.includes("/preview")) {
          return new Promise<Response>((resolve) => {
            releaseStudio = resolve;
          });
        }
        if (url.includes("/api/tts/voices")) {
          return new Response(JSON.stringify({ voices: [{ id: "drew", name: "Drew" }] }), {
            status: 200,
          });
        }
        if (url.includes("/pronunciation")) {
          return new Response(JSON.stringify({ entries: [] }), { status: 200 });
        }
        return new Response("{}", { status: 404 });
      })
    );
    render(
      <PlaybackProvider>
        <StudioPanel
          jobId="book-1"
          open
          onClose={() => undefined}
          currentSectionIndex={1}
        />
      </PlaybackProvider>
    );
    expect(await screen.findByText("Opening Studio…")).toBeTruthy();
    releaseStudio?.(
      new Response(
        JSON.stringify({
          ...STUDIO,
          entitled: true,
          sections: [
            STUDIO.sections[0],
            {
              index: 1,
              chapterIndex: 0,
              chapterTitle: "Opening",
              speaker: "Narrator",
              text: "Next.",
              voiceId: "drew",
              preDelayMs: 400,
              speed: 1.25,
              volumeDb: -3,
              audioUrl: "/api/storage/audiobooks/book-1/sections/0001.wav",
            },
          ],
        }),
        { status: 200 }
      )
    );
    fireEvent.click(screen.getByRole("tab", { name: "Sections" }));
    await waitFor(() => {
      expect(screen.getByText("1.25×")).toBeTruthy();
    });
    expect(screen.getByText("0.4 s")).toBeTruthy();
  });

  it("stops an audition when switching tabs or unmounting", async () => {
    const { unmount } = render(
      <PlaybackProvider>
        <StudioPanel jobId="book-1" open onClose={() => undefined} />
      </PlaybackProvider>
    );
    await screen.findByRole("dialog", { name: "Studio" });
    vi.mocked(stopStudioAudition).mockClear();
    fireEvent.click(screen.getByRole("tab", { name: "Sections" }));
    expect(stopStudioAudition).toHaveBeenCalled();
    vi.mocked(stopStudioAudition).mockClear();
    unmount();
    expect(stopStudioAudition).toHaveBeenCalled();
  });

  it("plays a server preview at rate 1 and tests a spoken respelling", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/studio/preview")) {
          return new Response(new Uint8Array([1, 2, 3, 4]), {
            status: 200,
            headers: { "content-type": "audio/mpeg" },
          });
        }
        if (url.includes("/studio")) {
          return new Response(JSON.stringify({ ...STUDIO, entitled: true }), { status: 200 });
        }
        if (url.includes("/api/tts/voices")) {
          return new Response(JSON.stringify({ voices: [{ id: "drew", name: "Drew" }] }), {
            status: 200,
          });
        }
        if (url.includes("/pronunciation")) {
          return new Response(JSON.stringify({ entries: [] }), { status: 200 });
        }
        return new Response("{}", { status: 404 });
      })
    );
    invalidateStudioPrefetch("book-1");
    render(
      <PlaybackProvider>
        <StudioPanel jobId="book-1" open onClose={() => undefined} />
      </PlaybackProvider>
    );
    await screen.findByRole("dialog", { name: "Studio" });
    fireEvent.click(screen.getByRole("tab", { name: "Pronunciation" }));
    const spoken = await screen.findByLabelText("Spoken respelling");
    fireEvent.change(spoken, { target: { value: "Shiv-awn" } });
    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    await waitFor(() => {
      expect(playStudioBlob).toHaveBeenCalled();
    });
    expect(vi.mocked(playStudioBlob).mock.calls[0]?.[1]).toMatchObject({ playbackRate: 1 });
    const previewCall = vi.mocked(fetch).mock.calls.find(([input]) =>
      String(input).includes("/studio/preview")
    );
    expect(previewCall?.[1]).toMatchObject({ method: "POST" });
    expect(JSON.parse(String(previewCall?.[1]?.body))).toEqual({
      spoken: "Shiv-awn",
      voiceId: "drew",
    });
    expect(previewCall?.[1]).toMatchObject({ credentials: "same-origin" });
  });

  it("does not PUT Studio on open and hides a zero re-render count", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/studio") && init?.method === "PUT") {
        return new Response(JSON.stringify({ preview: true, rerenderCount: 0, label: null }), {
          status: 200,
        });
      }
      if (url.includes("/studio")) {
        return new Response(JSON.stringify({ ...STUDIO, entitled: true }), { status: 200 });
      }
      if (url.includes("/api/tts/voices")) {
        return new Response(JSON.stringify({ voices: [{ id: "drew", name: "Drew" }] }), {
          status: 200,
        });
      }
      if (url.includes("/pronunciation")) {
        return new Response(JSON.stringify({ entries: [] }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);
    invalidateStudioPrefetch("book-1");
    render(
      <PlaybackProvider>
        <StudioPanel jobId="book-1" open onClose={() => undefined} />
      </PlaybackProvider>
    );
    await screen.findByRole("dialog", { name: "Studio" });
    await waitFor(() => {
      expect(screen.getByText("Assign a different narrator to a section, chapter, or dialogue speaker.")).toBeTruthy();
    });
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(
      fetchMock.mock.calls.some(
        ([input, init]) => String(input).includes("/studio") && init?.method === "PUT"
      )
    ).toBe(false);
    expect(screen.queryByText(/will re-render/i)).toBeNull();
    expect(screen.queryByText("0 sections will re-render")).toBeNull();
  });

  it("clears a preview error when switching tabs", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/studio/preview")) {
          return new Response(JSON.stringify({ error: "Could not preview that clip." }), {
            status: 502,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/studio")) {
          return new Response(JSON.stringify({ ...STUDIO, entitled: true }), { status: 200 });
        }
        if (url.includes("/api/tts/voices")) {
          return new Response(JSON.stringify({ voices: [{ id: "drew", name: "Drew" }] }), {
            status: 200,
          });
        }
        if (url.includes("/pronunciation")) {
          return new Response(JSON.stringify({ entries: [] }), { status: 200 });
        }
        return new Response("{}", { status: 404 });
      })
    );
    invalidateStudioPrefetch("book-1");
    render(
      <PlaybackProvider>
        <StudioPanel jobId="book-1" open onClose={() => undefined} />
      </PlaybackProvider>
    );
    await screen.findByRole("dialog", { name: "Studio" });
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toMatch(/preview/i);
    });
    fireEvent.click(screen.getByRole("tab", { name: "Music" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(
      screen.getByText("Upload a background audio track to mix under narration and preview it live.")
    ).toBeTruthy();
  });
});
