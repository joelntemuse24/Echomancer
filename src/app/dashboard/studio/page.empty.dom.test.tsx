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
        return new Response(JSON.stringify({ jobs: [] }), { status: 200 });
      }
      if (url.includes("/api/pronunciation")) {
        return new Response(JSON.stringify({ entries: [], entitled: true }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    })
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Studio index empty state", () => {
  it("asks for a finished book and links home to make one", async () => {
    render(<StudioIndexPage />);
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "No completed books yet" })).toBeTruthy();
    });
    expect(screen.getByRole("link", { name: "New book" }).getAttribute("href")).toBe("/");
    expect(screen.queryByRole("heading", { name: "Studio is part of Premium" })).toBeNull();
  });
});
