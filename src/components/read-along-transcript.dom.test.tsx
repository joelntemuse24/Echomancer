/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReadAlongFocus } from "./read-along-focus";
import { ReadAlongTranscript } from "./read-along-transcript";
import { BOOKMARK_LIST_DISMISS_EVENT } from "@/lib/player/bookmarks";
import { FOLLOW_IDLE_RESUME_MS } from "@/lib/player/read-along-follow";
import { buildReadAlongDocument, type ReadAlongPosition } from "@/lib/player/read-along";
import { FOCUS_SKIP_SECONDS, skipAriaLabel } from "@/lib/player/seek";

const text = "Chapter One\n\nFirst sentence. Second sentence. Last sentence.";
const book = buildReadAlongDocument({ contentText: text });

function positionAt(phrase: string): ReadAlongPosition {
  return {
    mode: "full",
    currentTime: text.indexOf(phrase) + 1,
    duration: text.length,
    sectionIndex: null,
    streamCursor: null,
  };
}

function rect(top: number, height: number): DOMRect {
  return DOMRect.fromRect({ y: top, height, width: 300 });
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("ReadAlongTranscript", () => {
  it("follows the single highlighted sentence within a long block", () => {
    const { container, rerender } = render(
      <ReadAlongTranscript document={book} position={positionAt("First")} />
    );
    const region = screen.getByRole("region", { name: "Read along transcript" });
    const scrollTo = vi.fn();
    Object.defineProperties(region, {
      scrollTo: { value: scrollTo },
      clientHeight: { value: 200 },
      scrollHeight: { value: 1000 },
    });
    vi.spyOn(region, "getBoundingClientRect").mockReturnValue(rect(0, 200));
    const paragraph = container.querySelector("p[data-block]")!;
    const measureParagraph = vi.spyOn(paragraph, "getBoundingClientRect").mockReturnValue(rect(10, 350));
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return rect(this.textContent === "Second sentence." ? 270 : 60, 20);
    });

    rerender(<ReadAlongTranscript document={book} position={positionAt("Second")} />);

    expect(container.querySelectorAll("mark")).toHaveLength(1);
    expect(container.querySelector("mark")?.textContent).toBe("Second sentence.");
    expect(measureParagraph).not.toHaveBeenCalled();
    expect(scrollTo).toHaveBeenCalledWith({ top: 180, behavior: "smooth" });
    scrollTo.mockClear();
    rerender(<ReadAlongTranscript document={book} position={{ ...positionAt("Second"), currentTime: positionAt("Second").currentTime + 3 }} />);
    expect(scrollTo).not.toHaveBeenCalled();
  }, 15_000);

  it("pauses temporarily on scroll, keeps an explicit pause, and resumes from the toolbar or passage", () => {
    vi.useFakeTimers();
    const onSeek = vi.fn();
    render(<ReadAlongTranscript document={book} position={positionAt("First")} onSeek={onSeek} />);
    const follow = screen.getByRole("button", { name: "Follow audio" });
    const region = screen.getByRole("region", { name: "Read along transcript" });
    const passage = screen.getByRole("button", { name: "Play from First sentence. Second sentence. Last sentence." });
    expect(follow.getAttribute("aria-pressed")).toBe("true");
    fireEvent.keyDown(passage, { key: " " });
    expect(follow.getAttribute("aria-pressed")).toBe("true");
    fireEvent.wheel(region);
    expect(follow.getAttribute("aria-pressed")).toBe("false");
    act(() => vi.advanceTimersByTime(FOLLOW_IDLE_RESUME_MS));
    expect(follow.getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(follow);
    fireEvent.keyDown(region, { key: "PageDown" });
    act(() => vi.advanceTimersByTime(FOLLOW_IDLE_RESUME_MS));
    expect(follow.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "Back to now" }));
    expect(follow.getAttribute("aria-pressed")).toBe("true");
    expect(window.document.activeElement).toBe(follow);

    fireEvent.click(follow);
    fireEvent.click(passage);
    expect(onSeek).toHaveBeenCalledWith(text.indexOf("First"));
    expect(follow.getAttribute("aria-pressed")).toBe("true");
  });

  it("keeps Focus and manual browsing available on an unsynced stream", () => {
    const onFocus = vi.fn();
    const longBook = buildReadAlongDocument({
      contentText: Array.from({ length: 180 }, (_, index) => `This is paragraph number ${index}.`).join("\n\n"),
    });
    const { container } = render(
      <ReadAlongTranscript
        document={longBook}
        position={{ ...positionAt("First"), mode: "stream" }}
        onToggleFullscreen={onFocus}
      />
    );
    expect(container.querySelector("mark")).toBeNull();
    expect(screen.queryByRole("button", { name: "Follow audio" })).toBeNull();
    expect(screen.getByRole("note").textContent).toContain("not synchronized");
    fireEvent.click(screen.getByRole("button", { name: "Focus mode" }));
    expect(onFocus).toHaveBeenCalledOnce();
    expect(container.querySelector('[data-block="179"]')).toBeNull();
    fireEvent.scroll(screen.getByRole("region", { name: "Read along transcript" }));
    expect(container.querySelector('[data-block="179"]')).not.toBeNull();
  });
});

describe("ReadAlongFocus", () => {
  it("keeps bookmark dismissal, the transport and Escape available", () => {
    const onClose = vi.fn();
    const onToggle = vi.fn();
    const onSkip = vi.fn();
    const dismiss = vi.fn();
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    render(
      <ReadAlongFocus
        document={book}
        position={positionAt("Chapter")}
        bookTitle="A book"
        chapterTitle="Chapter One"
        playing={false}
        speed={1}
        currentTime={0}
        duration={100}
        streamMode={false}
        onToggle={onToggle}
        onClose={onClose}
        onSkip={onSkip}
        onScrub={vi.fn()}
        onScrubCommit={vi.fn()}
        onScrubActiveChange={vi.fn()}
        onSpeedChange={vi.fn()}
        bookmarkControl={<button type="button" data-bookmark-list>Bookmarks</button>}
      />
    );
    const dialog = screen.getByRole("dialog");
    expect(window.document.activeElement).toBe(screen.getByRole("button", { name: "Close focus mode" }));
    expect(screen.getByRole("button", { name: "Bookmarks" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    fireEvent.click(screen.getByRole("button", { name: skipAriaLabel("forward", FOCUS_SKIP_SECONDS) }));
    expect(onToggle).toHaveBeenCalledOnce();
    expect(onSkip).toHaveBeenCalledWith(FOCUS_SKIP_SECONDS);

    dialog.addEventListener(BOOKMARK_LIST_DISMISS_EVENT, dismiss);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(dismiss).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
    screen.getByRole("button", { name: "Bookmarks" }).removeAttribute("data-bookmark-list");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });
});
