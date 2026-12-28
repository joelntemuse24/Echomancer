import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppError } from "@/lib/errors";
import { GET } from "./route";

const { ownedJob } = vi.hoisted(() => ({ ownedJob: vi.fn() }));
vi.mock("@/lib/auth/guard", () => ({ requireOwnedJob: ownedJob }));
vi.mock("@/lib/jobs/takehome-worker-client", () => ({
  takehomeWorkerUrl: () => "https://worker.invalid",
  takehomeWorkerSecret: () => "test-only",
}));

const call = (query: string) => GET(
  new NextRequest(`https://app.invalid/api/jobs/book/transcript/timing?${query}`),
  { params: Promise.resolve({ id: "book" }) },
);

describe("transcript audio timing route", () => {
  const worker = vi.fn();
  beforeEach(() => {
    vi.resetAllMocks();
    ownedJob.mockResolvedValue({ job: { job_kind: "takehome" } });
    vi.stubGlobal("fetch", worker);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("returns the ownership error without contacting the worker", async () => {
    ownedJob.mockRejectedValue(new AppError("NOT_FOUND", "Book not found", 404));
    expect((await call("section=1")).status).toBe(404);
    expect(worker).not.toHaveBeenCalled();
  });

  it("only accepts a numeric section from the caller", async () => {
    expect((await call("section=-1")).status).toBe(400);
    expect(worker).not.toHaveBeenCalled();
  });

  it("keeps pending timing private and forwards only the job and section", async () => {
    worker.mockResolvedValue(new Response(null, { status: 202 }));
    const response = await call("section=2&path=other.mp3");
    expect(response.status).toBe(202);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(worker).toHaveBeenCalledWith("https://worker.invalid/transcript-timing", expect.objectContaining({
      method: "POST",
      headers: expect.objectContaining({ Authorization: "Bearer test-only" }),
      body: JSON.stringify({ jobId: "book", index: 2 }),
    }));
  });
});
