/**
 * @vitest-environment jsdom
 */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetScreenCache } from "@/lib/nav/screen-cache";
import { resetClientSearchForTests } from "@/lib/nav/client-search";
import StudioIndexPage from "./studio-workspace";

vi.mock("next/link", () => ({
  default: ({ children, href }: { children?: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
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

describe("Studio workspace empty state", () => {
  it("explains Studio and asks for a finished book", async () => {
    render(<StudioIndexPage />);
    expect(screen.getByRole("heading", { name: "Casting" })).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "No completed books yet" })).toBeTruthy();
    });
    expect(screen.getByRole("link", { name: "New book" }).getAttribute("href")).toBe("/");
    expect(screen.queryByRole("heading", { name: "Studio is part of Premium" })).toBeNull();
  });
});
