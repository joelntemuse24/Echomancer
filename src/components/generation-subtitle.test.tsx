/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { GenerationSubtitle } from "./generation-subtitle";

afterEach(cleanup);

describe("GenerationSubtitle", () => {
  it("keeps the live region unchanged when progress and ETA update", () => {
    const activity = "Rendering narration";
    const { rerender } = render(<GenerationSubtitle activity={activity} line="1 of 10" />);
    const status = screen.getByRole("status");
    const mutations = new MutationObserver(() => {});
    mutations.observe(status, { childList: true, characterData: true, subtree: true });
    try {
      expect(status.getAttribute("aria-live")).toBe("polite");
      expect(status.textContent).toBe(activity);
      expect(status.querySelector('[aria-hidden="true"]')?.className).toContain("motion-safe:animate-pulse");

      rerender(<GenerationSubtitle activity={activity} line="2 of 10" />);
      expect(mutations.takeRecords()).toHaveLength(0);
      expect(screen.getByText("2 of 10")).toBeTruthy();

      rerender(<GenerationSubtitle activity="Mastering the audio" line="2 of 10" />);
      expect(screen.getByRole("status")).toBe(status);
      expect(status.textContent).toBe("Mastering the audio");
      expect(mutations.takeRecords().length).toBeGreaterThan(0);
    } finally {
      mutations.disconnect();
    }
  });

  it("can show the subtitle without announcements behind focus mode", () => {
    render(<GenerationSubtitle activity="Reading your book" announce={false} />);
    const status = screen.getByRole("status");
    expect(status.getAttribute("aria-live")).toBe("off");
    expect(status.textContent).toBe("Reading your book");
  });
});
