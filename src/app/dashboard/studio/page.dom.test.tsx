/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetScreenCache } from "@/lib/nav/screen-cache";
import { resetClientSearchForTests } from "@/lib/nav/client-search";
import StudioIndexPage from "./studio-workspace";

vi.mock("next/link", () => ({
  default: ({ children, href }: { children?: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

vi.mock("@/components/studio-panel", () => ({
  StudioPanel: ({ jobId }: { jobId: string }) => (
    <div data-testid="studio-workspace">Studio tools for {jobId}</div>
  ),
}));

beforeEach(() => {
  resetScreenCache();
  resetClientSearchForTests();
  window.history.replaceState(null, "", "/dashboard/studio");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/jobs")) {
        return new Response(
          JSON.stringify({
            jobs: [
              {
                id: "book-ready",
                book_title: "Harbor",
                voice_name: "Drew",
                status: "ready",
                job_kind: "takehome",
              },
              {
                id: "book-stream",
                book_title: "Live listen",
                voice_name: "Drew",
                status: "ready",
                job_kind: "stream",
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.includes("/api/pronunciation")) {
        return new Response(JSON.stringify({ entries: [], entitled: false }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    })
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Studio workspace", () => {
  it("opens on the Studio tools and a book picker, not a recording list", async () => {
    render(<StudioIndexPage />);
    expect(screen.getByRole("heading", { name: "Studio" })).toBeTruthy();
    expect(
      screen.getByText(
        "Change voices, tune pacing, fix pronunciations, mix background audio, and export finished audiobooks."
      )
    ).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Casting" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Music" })).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Select an audiobook" })).toBeTruthy();
    });
    expect(screen.queryByRole("link", { name: /Harbor/ })).toBeNull();
    expect(screen.queryByText("Live listen")).toBeNull();
    expect(screen.getByRole("heading", { name: "Studio is part of Premium" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "See plans" }).getAttribute("href")).toBe("/pricing");
  });

  it("loads the selected book in the workspace and honours ?book=", async () => {
    window.history.replaceState(null, "", "/dashboard/studio?book=book-ready");
    render(<StudioIndexPage />);
    await waitFor(() => {
      expect(screen.getByTestId("studio-workspace").textContent).toContain("book-ready");
    });
    expect(screen.getByRole("link", { name: "Open in player" }).getAttribute("href")).toBe(
      "/dashboard/player/book-ready"
    );
    expect(screen.queryByRole("heading", { name: "Casting" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Studio is part of Premium" })).toBeNull();
  });

  it("selects a book from the picker without leaving Studio", async () => {
    render(<StudioIndexPage />);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Select an audiobook" })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "Select an audiobook" }));
    fireEvent.click(screen.getByRole("option", { name: /Harbor/ }));
    await waitFor(() => {
      expect(screen.getByTestId("studio-workspace").textContent).toContain("book-ready");
    });
  });
});
