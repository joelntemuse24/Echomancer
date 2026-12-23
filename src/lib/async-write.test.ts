import { afterEach, describe, expect, it, vi } from "vitest";
import { deferWrite, flushDeferredWrites } from "./async-write";

describe("deferWrite", () => {
  afterEach(async () => {
    await flushDeferredWrites();
    vi.restoreAllMocks();
  });

  it("logs a rejection and does not leave it unhandled", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    deferWrite("telemetry", Promise.reject(new Error("turso down")));
    await flushDeferredWrites();
    expect(warn).toHaveBeenCalledWith("[defer-write] telemetry", "turso down");
  });

  it("lets a later flush observe a write the caller did not await", async () => {
    let settled = false;
    deferWrite(
      "telemetry",
      Promise.resolve().then(() => {
        settled = true;
      })
    );
    expect(settled).toBe(false);
    await flushDeferredWrites();
    expect(settled).toBe(true);
  });
});
