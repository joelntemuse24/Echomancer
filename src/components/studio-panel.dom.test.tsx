/**
 * @vitest-environment jsdom
 *
 * Studio on a book: load the chapters and speakers, save an assignment, and
 * read the panel without writing while the plan does not include it.
 *
 * The assignment route is the only source of the outline and the saved map,
 * so these tests stub that one URL and the shared voice catalog.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetScreenCache } from "@/lib/nav/screen-cache";
import { StudioPanel } from "./studio-panel";

const JOB_ID = "9b7a1f22-0000-4000-8000-00000000ab12";

const CHAPTERS = [
  { index: 0, title: "The Harbor", speakers: ["MARA"], sectionCount: 2 },
  { index: 1, title: null, speakers: [], sectionCount: 1 },
];

const VOICES = [
  { id: "drew", provider: "drew", displayName: "Drew", friendlyName: "Drew" },
  { id: "heart", provider: "heart", displayName: "Esther", friendlyName: "Esther" },
  { id: "george", provider: "george", displayName: "George", friendlyName: "George" },
];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function studioBody(overrides: Record<string, unknown> = {}) {
  return {
    entitled: true,
    assignment: { byChapter: {}, bySpeaker: {} },
    chapters: CHAPTERS,
    speakers: ["MARA", "HALE"],
    ...overrides,
  };
}

function picker(name: RegExp): HTMLSelectElement {
  return screen.getByRole("combobox", { name }) as HTMLSelectElement;
}

describe("StudioPanel", () => {
  let studio: unknown;
  let putStatus: number;
  let putBody: unknown;
  let savedPayloads: Array<{ byChapter: Record<string, string>; bySpeaker: Record<string, string> }>;
  let studioGets: number;

  beforeEach(() => {
    resetScreenCache();
    studio = studioBody();
    putStatus = 200;
    putBody = { ok: true, assignment: { byChapter: {}, bySpeaker: {} } };
    savedPayloads = [];
    studioGets = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === `/api/jobs/${JOB_ID}/studio`) {
          if (init?.method === "PUT") {
            savedPayloads.push(JSON.parse(String(init.body)));
            return json(putBody, putStatus);
          }
          studioGets += 1;
          if (studio === null) return json({}, 500);
          return json(studio);
        }
        if (url === "/api/tts/voices") return json({ voices: VOICES });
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

  it("lists the chapters and speakers, each defaulting to the book's voice", async () => {
    render(<StudioPanel jobId={JOB_ID} />);

    expect(await screen.findByText("The Harbor")).toBeTruthy();
    // A chapter the source did not name still gets its position, not a blank.
    expect(screen.getByText("Chapter 2")).toBeTruthy();

    expect(picker(/The Harbor/).value).toBe("");
    expect(picker(/The Harbor/).textContent).toContain("Book voice");
    expect(picker(/MARA/)).toBeTruthy();
    expect(picker(/HALE/)).toBeTruthy();
    // The picker is the catalog the app already uses, by display name.
    expect(picker(/The Harbor/).textContent).toContain("Esther");
  });

  it("saves only the overrides, and reads the saved assignment back", async () => {
    putBody = {
      ok: true,
      assignment: { byChapter: { 1: "george" }, bySpeaker: { MARA: "heart" } },
    };
    render(<StudioPanel jobId={JOB_ID} />);

    fireEvent.change(await pickerAsync(/MARA/), { target: { value: "heart" } });
    fireEvent.change(picker(/Chapter 2/), { target: { value: "george" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect((await screen.findByRole("status")).textContent).toContain("Saved");
    // The body is catalog ids, never labels or chapter titles.
    expect(savedPayloads).toEqual([
      { byChapter: { "1": "george" }, bySpeaker: { MARA: "heart" } },
    ]);
    await waitFor(() => expect(picker(/Chapter 2/).value).toBe("george"));
    expect(picker(/MARA/).value).toBe("heart");
  });

  it("clears an override when the book's own voice is chosen again", async () => {
    studio = studioBody({ assignment: { byChapter: { 0: "heart" }, bySpeaker: {} } });
    render(<StudioPanel jobId={JOB_ID} />);

    await screen.findByText("The Harbor");
    expect(picker(/The Harbor/).value).toBe("heart");
    fireEvent.change(picker(/The Harbor/), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(savedPayloads.length).toBe(1));
    expect(savedPayloads[0]).toEqual({ byChapter: {}, bySpeaker: {} });
  });

  it("shows the panel read-only without the plan, and links to pricing", async () => {
    studio = studioBody({ entitled: false });
    render(<StudioPanel jobId={JOB_ID} />);

    const pricing = await screen.findByRole("link", {
      name: "Studio is part of Premium",
    });
    expect(pricing.getAttribute("href")).toBe("/pricing");
    // Nothing else is hidden: the outline is still there to read.
    expect(screen.getByText("The Harbor")).toBeTruthy();
    expect(picker(/MARA/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    for (const box of screen.getAllByRole("combobox")) {
      expect((box as HTMLSelectElement).disabled).toBe(true);
    }
  });

  it("switches to read-only when the server refuses the save", async () => {
    putStatus = 402;
    putBody = { error: "Studio is part of Premium.", code: "STUDIO_NOT_IN_PLAN" };
    render(<StudioPanel jobId={JOB_ID} />);

    fireEvent.change(await pickerAsync(/MARA/), { target: { value: "george" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(
      await screen.findByRole("link", { name: "Studio is part of Premium" })
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  });

  it("a refused save leaves nothing to re-send by accident", async () => {
    // After a 402 the panel is read-only and the only way forward is Save once
    // the plan allows it again. Whatever is re-sent must come from what was
    // actually stored, never from the edit that was refused.
    putStatus = 402;
    putBody = { error: "Studio is part of Premium.", code: "STUDIO_NOT_IN_PLAN" };
    studio = studioBody({ assignment: { byChapter: { 0: "heart" }, bySpeaker: {} } });
    render(<StudioPanel jobId={JOB_ID} />);

    await screen.findByText("The Harbor");
    fireEvent.change(picker(/MARA/), { target: { value: "george" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("link", { name: "Studio is part of Premium" });
    expect(savedPayloads.length).toBe(1);

    // The refused edit is discarded with the failure, not kept as pending.
    expect(picker(/MARA/).value).toBe("");
  });

  it("says plainly when a save fails, and keeps the edit", async () => {
    putStatus = 500;
    putBody = { error: "The database is busy." };
    render(<StudioPanel jobId={JOB_ID} />);

    fireEvent.change(await pickerAsync(/MARA/), { target: { value: "george" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect((await screen.findByRole("alert")).textContent).toContain(
      "The database is busy."
    );
    // A failure keeps the edit on screen so it can be retried.
    expect(picker(/MARA/).value).toBe("george");
    expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
  });

  it("keeps an assignment to a voice the catalog no longer offers", async () => {
    // A book set to a clone that was later deleted must not lose its row, and
    // the raw `clone:<uuid>` id is never shown as a narrator name.
    studio = studioBody({
      assignment: {
        byChapter: { 0: "clone:96a74157-aaaa-4bbb-8ccc-ddddeeeeffff" },
        bySpeaker: { HALE: "standard" },
      },
    });
    render(<StudioPanel jobId={JOB_ID} />);

    await screen.findByText("The Harbor");
    const chapterPick = picker(/The Harbor/);
    expect(chapterPick.value).toBe("clone:96a74157-aaaa-4bbb-8ccc-ddddeeeeffff");
    expect(chapterPick.textContent).not.toContain("96a74157");
    expect(chapterPick.textContent).toContain("Saved voice");
    // Retired stock keeps its product name rather than its internal id.
    expect(picker(/HALE/).textContent).toContain("Andrew");
  });

  it("offers the plain retry when the outline cannot be loaded", async () => {
    studio = null;
    render(<StudioPanel jobId={JOB_ID} />);

    expect((await screen.findByRole("alert")).textContent).toContain(
      "Couldn't load Studio."
    );
    const before = studioGets;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    // The retry is a real second request, not a no-op on a dead panel.
    await waitFor(() => expect(studioGets).toBeGreaterThan(before));
  });
});

/** The panel paints a loading line first; wait for the select to exist. */
async function pickerAsync(name: RegExp): Promise<HTMLSelectElement> {
  const found = await screen.findByRole("combobox", { name });
  return found as HTMLSelectElement;
}
