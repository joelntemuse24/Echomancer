/**
 * @vitest-environment jsdom
 *
 * A successful delete removes the row. A library poll that still has the
 * book (it started before the row was soft-deleted) must not put it back.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetScreenCache } from "@/lib/nav/screen-cache";
import QueuePage from "./page";

const nav = vi.hoisted(() => ({
  search: "",
  listeners: new Set<() => void>(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/queue",
  useSearchParams: () => {
    const [, setTick] = useState(0);
    useEffect(() => {
      const listener = () => setTick((n) => n + 1);
      nav.listeners.add(listener);
      return () => {
        nav.listeners.delete(listener);
      };
    }, []);
    return new URLSearchParams(nav.search);
  },
  useRouter: () => ({
    replace: (href: string) => {
      nav.search = href.includes("?") ? href.slice(href.indexOf("?") + 1) : "";
      nav.listeners.forEach((listener) => listener());
    },
  }),
}));

const FOLDER_ID = "afb1ce6c-53e2-477e-9161-4e81bc303dcd";
const JOB_ID = "7c1bcf22-0000-4000-8000-000000000293";

function book() {
  return {
    id: JOB_ID,
    book_title: "Harbor Lights",
    voice_name: "Drew",
    status: "ready" as const,
    progress: 100,
    current_section: 1,
    total_sections: 1,
    duration_seconds: 60,
    error_message: null,
    created_at: "2026-11-01T00:00:00.000Z",
    updated_at: "2026-11-01T00:00:00.000Z",
    job_kind: "takehome",
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("library delete", () => {
  let listed: ReturnType<typeof book>[];
  let folderJobs: ReturnType<typeof book>[];
  let folderOlderJobs: ReturnType<typeof book>[];
  let filed: boolean;
  let moved: boolean;
  let deleteStatus: number;
  let listPagination: { total: number; totalPages: number } | undefined;
  let folderPagination: { total: number; totalPages: number } | undefined;

  beforeEach(() => {
    resetScreenCache();
    nav.search = "";
    listed = [book()];
    folderJobs = [];
    folderOlderJobs = [];
    filed = false;
    moved = false;
    deleteStatus = 200;
    listPagination = undefined;
    folderPagination = undefined;
    vi.spyOn(window, "confirm").mockReturnValue(true);
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === "DELETE") return json({ success: true, message: "Job deleted" }, deleteStatus);
        if (url === "/api/library/folders") {
          if (init?.method === "POST") {
            moved = true;
            folderJobs = listed;
          }
          return json({
            folders: [{ id: FOLDER_ID, name: "Coastal reading" }],
            assignments: moved || filed ? [{ id: JOB_ID, folder_id: FOLDER_ID }] : [],
          });
        }
        if (url.includes("/api/jobs")) {
          const parsed = new URL(url, "http://localhost");
          const folderId = parsed.searchParams.get("folderId");
          const page = Number(parsed.searchParams.get("page") || "1");
          if (folderId === FOLDER_ID) {
            const jobs = page > 1 ? folderOlderJobs : folderJobs;
            return json({ jobs, pagination: folderPagination ?? listPagination });
          }
          return json({ jobs: moved || filed ? [] : listed, pagination: listPagination });
        }
        return json({});
      })
    );
  });

  afterEach(() => {
    cleanup();
    resetScreenCache();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("keeps status and actions behind the details button", async () => {
    render(<QueuePage />);
    const details = await screen.findByRole("button", { name: "Details for Harbor Lights" });
    expect(screen.getByRole("link", { name: "Harbor Lights" })).toBeTruthy();
    expect(screen.queryByText("Drew")).toBeNull();
    expect(screen.queryByText("Ready")).toBeNull();
    expect(screen.queryByText("Created")).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete Harbor Lights" })).toBeNull();

    fireEvent.click(details);
    expect(details.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Ready")).toBeTruthy();
    expect(screen.queryByText("Created")).toBeNull();
    const action = screen.getByRole("button", { name: "Delete Harbor Lights" });
    action.focus();
    fireEvent.keyDown(action, { key: "Escape" });
    expect(details.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(details);
  });

  it("moves a title into a folder from its menu and opens it from the Library", async () => {
    render(<QueuePage />);
    const titles = await screen.findByRole("region", { name: "Library titles" });
    const folderRow = await screen.findByRole("button", { name: "Coastal reading" });
    expect(titles.contains(folderRow)).toBe(true);
    expect(screen.queryByRole("list", { name: "Folders" })).toBeNull();
    expect(screen.queryByRole("button", { name: "New folder" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "New folder" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Library options" }));
    const create = screen.getByRole("menuitem", { name: "New folder" });
    expect(create.querySelector("svg")).toBeTruthy();
    fireEvent.click(create);
    expect(screen.getByLabelText("Folder name")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(await screen.findByRole("button", { name: "Details for Harbor Lights" }));
    fireEvent.change(await screen.findByRole("combobox", { name: "Move to" }), { target: { value: FOLDER_ID } });
    await waitFor(() => expect(screen.queryByRole("link", { name: "Harbor Lights" })).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Coastal reading" }));
    expect(screen.getByRole("heading", { name: "Coastal reading" })).toBeTruthy();
    expect(await screen.findByRole("link", { name: "Harbor Lights" })).toBeTruthy();
    expect(screen.queryByText("Rename folder")).toBeNull();
    expect(screen.queryByText("Delete folder")).toBeNull();
    expect(screen.queryByText("New folder")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Folder options" }));
    expect(screen.getByRole("menuitem", { name: "Rename folder" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Delete folder" })).toBeTruthy();
  });

  it("removes the row on success and keeps it gone when a stale poll returns it", async () => {
    render(<QueuePage />);
    fireEvent.click(await screen.findByRole("button", { name: "Details for Harbor Lights" }));
    const button = screen.getByRole("button", { name: "Delete Harbor Lights" });
    fireEvent.click(button);

    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Delete Harbor Lights" })).toBeNull();
    });
    expect(screen.queryByText("Harbor Lights")).toBeNull();

    listed = [book()];
    const libraryGets = () =>
      vi.mocked(fetch).mock.calls.filter(([url, init]) => {
        const method = (init as RequestInit | undefined)?.method;
        return String(url).includes("/api/jobs") && method !== "DELETE";
      }).length;
    const getsBefore = libraryGets();
    document.dispatchEvent(new Event("visibilitychange"));

    await waitFor(() => {
      expect(libraryGets()).toBeGreaterThan(getsBefore);
    });
    expect(screen.queryByText("Harbor Lights")).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete Harbor Lights" })).toBeNull();
  });

  it("leaves the row in place when delete fails", async () => {
    deleteStatus = 500;
    render(<QueuePage />);
    fireEvent.click(await screen.findByRole("button", { name: "Details for Harbor Lights" }));
    const button = screen.getByRole("button", { name: "Delete Harbor Lights" });
    fireEvent.click(button);

    expect((await screen.findByRole("status")).textContent).toContain(
      "Couldn't delete. Try again."
    );
    expect(screen.getByRole("button", { name: "Delete Harbor Lights" })).toBeTruthy();
  });

  it("opens a folder whose titles sit behind the newest library page", async () => {
    listed = Array.from({ length: 20 }, (_, index) => ({
      ...book(),
      id: `7c1bcf22-0000-4000-8000-${String(index).padStart(12, "0")}`,
      book_title: `Newer ${index}`,
    }));
    folderJobs = [{ ...book(), book_title: "Breakneck" }];
    listPagination = { total: 21, totalPages: 2 };
    render(<QueuePage />);
    fireEvent.click(await screen.findByRole("button", { name: "Coastal reading" }));
    expect(await screen.findByRole("link", { name: "Breakneck" })).toBeTruthy();
    expect(screen.queryByText("This folder is empty.")).toBeNull();
    expect(screen.queryByRole("link", { name: "Newer 0" })).toBeNull();
  });

  it("says every title is filed instead of calling the library empty", async () => {
    listed = [];
    folderJobs = [book()];
    filed = true;
    render(<QueuePage />);
    expect(await screen.findByRole("button", { name: "Coastal reading" })).toBeTruthy();
    expect(await screen.findByText("All titles are in folders.")).toBeTruthy();
    expect(screen.queryByText("No audiobooks yet")).toBeNull();
  });

  it("says every title is filed after the last unfiled book moves into a folder", async () => {
    render(<QueuePage />);
    fireEvent.click(await screen.findByRole("button", { name: "Details for Harbor Lights" }));
    fireEvent.change(await screen.findByRole("combobox", { name: "Move to" }), { target: { value: FOLDER_ID } });
    await waitFor(() => expect(screen.queryByRole("link", { name: "Harbor Lights" })).toBeNull());
    expect(await screen.findByText("All titles are in folders.")).toBeTruthy();
    expect(screen.queryByText("No audiobooks yet")).toBeNull();
  });

  it("loads older titles inside a folder", async () => {
    folderJobs = Array.from({ length: 20 }, (_, index) => ({
      ...book(),
      id: `7c1bcf22-0000-4000-8000-${String(index).padStart(12, "0")}`,
      book_title: `Folder ${index}`,
    }));
    folderOlderJobs = [{ ...book(), book_title: "Breakneck" }];
    folderPagination = { total: 21, totalPages: 2 };
    listed = [];
    filed = true;
    render(<QueuePage />);
    fireEvent.click(await screen.findByRole("button", { name: "Coastal reading" }));
    expect(await screen.findByRole("link", { name: "Folder 0" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Breakneck" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Load more titles" }));
    expect(await screen.findByRole("link", { name: "Breakneck" })).toBeTruthy();
    const folderPages = vi.mocked(fetch).mock.calls.map(([url]) => String(url));
    expect(folderPages.some((url) => url.includes(`folderId=${FOLDER_ID}`) && url.includes("page=2"))).toBe(true);
  });
});
