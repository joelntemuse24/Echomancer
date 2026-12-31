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

/** A 100 s section: Alpha 0–23.8 s, Beta 23.8–45.2 s, Gamma 45.2–73.8 s, Delta after. */
const sectionBook = buildReadAlongDocument({
  frozenSections: [
    { index: 0, text: "Alpha one. Beta two. Gamma three. Delta four.", durationSeconds: 100 },
  ],
});
const sectionPosition: ReadAlongPosition = {
  mode: "full",
  currentTime: 10,
  duration: 100,
  sectionIndex: null,
  streamCursor: null,
};

class FakeAudioElement extends EventTarget {
  currentTime = 10;
  playbackRate = 1;
  paused = true;
  ended = false;
  readyState = 4;
  duration = 100;
  src = "book.mp3";
  currentSrc = "book.mp3";
  getAttribute(name: string) {
    return name === "src" ? this.src : null;
  }
}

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
function flushFrames(frames = 3) {
  act(() => {
    for (let i = 0; i < frames; i++) {
      const callbacks = [...rafQueue.values()];
      rafQueue.clear();
      for (const cb of callbacks) cb(0);
    }
  });
}
function fakeAudio(rate = 1, at = 10) {
  const el = new FakeAudioElement();
  el.playbackRate = rate;
  el.currentTime = at;
  return el;
}
const audioRefOf = (el: FakeAudioElement) => ({
  current: el as unknown as HTMLAudioElement,
});
function play(el: FakeAudioElement) {
  el.paused = false;
  act(() => {
    el.dispatchEvent(new Event("play"));
  });
}
/** Advance the element clock by wall time at its rate. Deliberately no timeupdate. */
function advance(el: FakeAudioElement, wallSeconds: number) {
  el.currentTime += wallSeconds * el.playbackRate;
  flushFrames(2);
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

  it("pauses on manual scroll, shows Back to now, and resumes from it or a passage", () => {
    vi.useFakeTimers();
    const onSeek = vi.fn();
    render(<ReadAlongTranscript document={book} position={positionAt("First")} onSeek={onSeek} />);
    const region = screen.getByRole("region", { name: "Read along transcript" });
    const passage = region.querySelector('p[data-block="1"]')!;
    expect(screen.queryByRole("button", { name: "Follow audio" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Play from/ })).toBeNull();

    fireEvent.keyDown(passage, { key: " " });
    expect(screen.queryByRole("button", { name: "Back to now" })).toBeNull();
    fireEvent.wheel(region);
    expect(screen.getByRole("button", { name: "Back to now" })).toBeTruthy();
    act(() => vi.advanceTimersByTime(FOLLOW_IDLE_RESUME_MS));
    expect(screen.queryByRole("button", { name: "Back to now" })).toBeNull();

    fireEvent.keyDown(region, { key: "PageDown" });
    const backToNow = screen.getByRole("button", { name: "Back to now" });
    fireEvent.click(backToNow);
    expect(screen.queryByRole("button", { name: "Back to now" })).toBeNull();

    fireEvent.click(passage);
    expect(onSeek).toHaveBeenCalledWith(text.indexOf("First"));
  });

  it.each([
    [1, "Beta two."],
    [1.5, "Beta two."],
    [2, "Beta two."],
    [3, "Gamma three."],
  ])("frames the highlight from element time at %sx without timeupdate", (rate, expected) => {
    stubAnimationFrames();
    const el = fakeAudio(rate);
    const { container } = render(
      <ReadAlongTranscript
        document={sectionBook}
        position={sectionPosition}
        audioRef={audioRefOf(el)}
        liveSource="book.mp3"
      />
    );
    expect(container.querySelector("mark")?.textContent).toBe("Alpha one.");
    play(el);
    // Before the boundary (element at 20 s, Beta starts at 23.8 s) the
    // previous sentence remains highlighted at every rate.
    advance(el, 10 / rate);
    expect(container.querySelector("mark")?.textContent).toBe("Alpha one.");
    // 15 s of wall time in total at this rate, element clock only: no
    // timeupdate fires.
    advance(el, 15 - 10 / rate);
    expect(container.querySelector("mark")?.textContent).toBe(expected);
  });

  it("frames the highlight on an individual section file's clock", () => {
    stubAnimationFrames();
    const el = fakeAudio(2);
    const { container } = render(
      <ReadAlongTranscript
        document={sectionBook}
        position={{ ...sectionPosition, mode: "section", sectionIndex: 0 }}
        audioRef={audioRefOf(el)}
        liveSource="book.mp3"
      />
    );
    expect(container.querySelector("mark")?.textContent).toBe("Alpha one.");
    play(el);
    advance(el, 15);
    expect(container.querySelector("mark")?.textContent).toBe("Beta two.");
  });

  it("places the sentence directly above 1x instead of restarting a smooth scroll", () => {
    stubAnimationFrames();
    const el = fakeAudio(2);
    const { container } = render(
      <ReadAlongTranscript
        document={book}
        position={positionAt("First")}
        audioRef={audioRefOf(el)}
        liveSource="book.mp3"
      />
    );
    const region = screen.getByRole("region", { name: "Read along transcript" });
    const scrollTo = vi.fn();
    Object.defineProperties(region, {
      scrollTo: { value: scrollTo },
      clientHeight: { value: 200 },
      scrollHeight: { value: 1000 },
    });
    vi.spyOn(region, "getBoundingClientRect").mockReturnValue(rect(0, 200));
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return rect(this.textContent === "Second sentence." ? 270 : 60, 20);
    });
    el.currentTime = positionAt("Second").currentTime;
    play(el);
    flushFrames(3);
    expect(container.querySelector("mark")?.textContent).toBe("Second sentence.");
    expect(scrollTo).toHaveBeenCalledWith({ top: 180, behavior: "auto" });
  });

  it("shows the earlier sentence after a backward seek while playing and while paused", () => {
    stubAnimationFrames();
    const el = fakeAudio(1);
    const { container, rerender } = render(
      <ReadAlongTranscript
        document={sectionBook}
        position={sectionPosition}
        audioRef={audioRefOf(el)}
        liveSource="book.mp3"
      />
    );
    play(el);
    advance(el, 14);
    expect(container.querySelector("mark")?.textContent).toBe("Beta two.");

    // Backward seek while playing, 1 s back across the boundary: the
    // element clock is the truth and the earlier sentence shows.
    el.currentTime = 23;
    act(() => {
      el.dispatchEvent(new Event("seeked"));
    });
    flushFrames(2);
    expect(container.querySelector("mark")?.textContent).toBe("Alpha one.");

    // Forward by frames again so Beta is on screen, then pause. Advancing
    // the paused element clock alone must not move the highlight.
    el.currentTime = 24;
    flushFrames(2);
    expect(container.querySelector("mark")?.textContent).toBe("Beta two.");
    el.paused = true;
    act(() => {
      el.dispatchEvent(new Event("pause"));
    });
    advance(el, 15);
    expect(container.querySelector("mark")?.textContent).toBe("Beta two.");

    // Backward seek while paused: the page commits the earlier position
    // and it shows immediately — no stale frame sample survives it, even
    // though it is only 1 s from the last framed sentence.
    el.currentTime = 23;
    rerender(
      <ReadAlongTranscript
        document={sectionBook}
        position={{ ...sectionPosition, currentTime: 23 }}
        audioRef={audioRefOf(el)}
        liveSource="book.mp3"
      />
    );
    expect(container.querySelector("mark")?.textContent).toBe("Alpha one.");
  });

  it("keeps the element sentence across a later timeupdate and a document refresh in a long sentence", () => {
    stubAnimationFrames();
    const el = fakeAudio(1);
    const transcript = (document: typeof sectionBook, at: number) => (
      <ReadAlongTranscript
        document={document}
        position={{ ...sectionPosition, currentTime: at }}
        audioRef={audioRefOf(el)}
        liveSource="book.mp3"
      />
    );
    const { container, rerender } = render(transcript(sectionBook, 10));
    play(el);
    // Frames alone highlight Beta (23.8–45.2 s, a long sentence) at 30 s.
    advance(el, 20);
    expect(container.querySelector("mark")?.textContent).toBe("Beta two.");

    // A parent timeupdate lands later, still inside that same sentence.
    el.currentTime = 40;
    rerender(transcript(sectionBook, 40));
    expect(container.querySelector("mark")?.textContent).toBe("Beta two.");

    // A document/timing refresh rebuilds the document object and renders
    // with the page position still lagging in Beta while the element has
    // crossed into Gamma: the render shows the element sentence, with no
    // frame in between.
    const refreshed = buildReadAlongDocument({
      frozenSections: [
        { index: 0, text: "Alpha one. Beta two. Gamma three. Delta four.", durationSeconds: 100 },
      ],
    });
    el.currentTime = 46;
    rerender(transcript(refreshed, 45));
    expect(container.querySelector("mark")?.textContent).toBe("Gamma three.");
  });

  it("leaves the position to the page while it holds it", () => {
    stubAnimationFrames();
    const el = fakeAudio(2);
    let held = false;
    const view = () => (
      <ReadAlongTranscript
        document={sectionBook}
        position={sectionPosition}
        audioRef={audioRefOf(el)}
        liveSource="book.mp3"
        liveHold={() => held}
      />
    );
    const { container, rerender } = render(view());
    play(el);
    advance(el, 15);
    expect(container.querySelector("mark")?.textContent).toBe("Beta two.");

    // A live seek in flight (or a scrub): the page commits its held
    // position and owns the highlight; frames must not paint over it.
    held = true;
    rerender(view());
    expect(container.querySelector("mark")?.textContent).toBe("Alpha one.");
    el.currentTime = 60;
    flushFrames(2);
    expect(container.querySelector("mark")?.textContent).toBe("Alpha one.");

    // Released: framing resumes by itself, no parent render needed.
    held = false;
    flushFrames(3);
    expect(container.querySelector("mark")?.textContent).toBe("Gamma three.");
  });

  it("does not map a new source clock onto the old timeline, then frames again once committed", () => {
    stubAnimationFrames();
    const el = fakeAudio(1);
    const view = (source: string, at: number) => (
      <ReadAlongTranscript
        document={sectionBook}
        position={{ ...sectionPosition, currentTime: at }}
        audioRef={audioRefOf(el)}
        liveSource={source}
      />
    );
    const { container, rerender } = render(view("book.mp3", 10));
    play(el);
    advance(el, 20);
    expect(container.querySelector("mark")?.textContent).toBe("Beta two.");

    // The element moves to the next source before the page commits that
    // timeline: its 2 s clock is unrelated to the old source's position.
    el.src = "next.mp3";
    el.currentSrc = "next.mp3";
    el.currentTime = 2;
    flushFrames(2);
    expect(container.querySelector("mark")?.textContent).toBe("Beta two.");

    // The page commits the new source and its position: framing resumes.
    rerender(view("next.mp3", 2));
    expect(container.querySelector("mark")?.textContent).toBe("Alpha one.");
    advance(el, 28);
    expect(container.querySelector("mark")?.textContent).toBe("Beta two.");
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

  it("frames the highlight from element time in focus mode without timeupdate", () => {
    stubAnimationFrames();
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    const el = fakeAudio(3);
    const { container } = render(
      <ReadAlongFocus
        document={sectionBook}
        position={sectionPosition}
        playing={false}
        speed={3}
        currentTime={10}
        duration={100}
        streamMode={false}
        onToggle={vi.fn()}
        onClose={vi.fn()}
        onSkip={vi.fn()}
        onScrub={vi.fn()}
        onScrubCommit={vi.fn()}
        onScrubActiveChange={vi.fn()}
        onSpeedChange={vi.fn()}
        audioRef={audioRefOf(el)}
        liveSource="book.mp3"
      />
    );
    expect(container.querySelector("mark")?.textContent).toBe("Alpha one.");
    play(el);
    advance(el, 15);
    expect(container.querySelector("mark")?.textContent).toBe("Gamma three.");
  });
});
