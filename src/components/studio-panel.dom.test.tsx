/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlaybackProvider } from "@/components/playback-provider";
import { StudioPanel } from "./studio-panel";
import { invalidateStudioPrefetch, prefetchStudio } from "@/lib/studio/prefetch";

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/player/book-1",
}));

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
    expect(screen.getByRole("button", { name: "Apply to this section" }).getAttribute("aria-describedby")).toBe(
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
});
