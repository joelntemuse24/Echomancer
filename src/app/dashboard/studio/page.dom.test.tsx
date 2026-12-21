/**
 * @vitest-environment jsdom
 */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetScreenCache } from "@/lib/nav/screen-cache";
import StudioIndexPage from "./page";

vi.mock("next/link", () => ({
  default: ({ children, href }: { children?: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

beforeEach(() => {
  resetScreenCache();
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

describe("Studio index", () => {
  it("lists finished books into the player sheet and shows the Premium note", async () => {
    render(<StudioIndexPage />);
    expect(screen.getByRole("heading", { name: "Studio" })).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByRole("link", { name: /Harbor/ }).getAttribute("href")).toBe(
        "/dashboard/player/book-ready?studio=1"
      );
    });
    expect(screen.queryByText("Live listen")).toBeNull();
    expect(screen.getByRole("heading", { name: "Studio is part of Premium" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "See plans" }).getAttribute("href")).toBe("/pricing");
  });
});
