/**
 * @vitest-environment jsdom
 */
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PlaybackProvider } from "@/components/playback-provider";
import { StudioSectionActions } from "./studio-section-actions";
import { stopStudioAudition } from "@/lib/studio/audition";

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/player/book-1",
}));

vi.mock("@/lib/studio/audition", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/studio/audition")>();
  return {
    ...actual,
    stopStudioAudition: vi.fn(() => actual.stopStudioAudition()),
  };
});

afterEach(() => {
  cleanup();
});

describe("StudioSectionActions", () => {
  it("stops a take preview when the transcript actions unmount", () => {
    const { unmount } = render(
      <PlaybackProvider>
        <StudioSectionActions jobId="book-1" index={0} />
      </PlaybackProvider>
    );
    vi.mocked(stopStudioAudition).mockClear();
    unmount();
    expect(stopStudioAudition).toHaveBeenCalled();
  });
});
