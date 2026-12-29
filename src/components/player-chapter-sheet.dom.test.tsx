/**
 * @vitest-environment jsdom
 */
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareChapterView, type PlayerChapter } from "@/lib/player/chapter-nav";
import { PlayerChapterSheet } from "./player-chapter-sheet";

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
});

afterEach(() => {
  cleanup();
});

describe("PlayerChapterSheet while generating", () => {
  const chapters: PlayerChapter[] = [
    { index: 0, title: "Ready One", startFraction: 0, startSeconds: 0, endSeconds: 10 },
    { index: 1, title: "Ready Two", startFraction: 0.1, startSeconds: 10, endSeconds: 20 },
    { index: 2, title: "Not Yet", startFraction: 0.9, generating: true },
  ];
  const view = prepareChapterView(chapters, 30)(0);

  it("renders generating rows disabled and never shows a fraction-derived time", () => {
    const { getByText } = render(
      <PlayerChapterSheet
        open
        rows={view.rows}
        activeId={view.activeId}
        activePartId={view.activePartId}
        onClose={vi.fn()}
        onSeek={vi.fn()}
      />
    );
    const title = getByText("Not Yet");
    const button = title.closest("button");
    expect(button).toBeTruthy();
    expect(button!.disabled).toBe(true);
    expect(button!.getAttribute("aria-label")).toMatch(/generating/i);
    // 0.9 × the 30s loaded prefix would read 0:27; the row must not show it.
    expect(button!.textContent).not.toContain("0:27");
    expect(button!.textContent).toContain("Generating");
    const ready = getByText("Ready Two").closest("button");
    expect(ready!.disabled).toBe(false);
  });
});
