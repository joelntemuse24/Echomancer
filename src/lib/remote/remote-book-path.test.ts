/**
 * Book cancel and restart after the Modal S2 clone engine was removed.
 *
 * Drain stops this book's OmniVoice fetches and releases flights that have
 * no stored call id. Leftover `s2-clone` rows are settled locally. Nothing
 * here polls a Modal control endpoint or changes an autoscaler.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetDatabase } from "@/test/harness";
import {
  admitRemoteCall,
  modalAppRegistry,
  remoteFlights,
  resetRemoteLayerForTests,
} from "@/lib/remote/layer";
import { drainBookCalls } from "@/lib/remote/drain-book";
import { pollStoredS2Calls } from "@/lib/remote/reconcile";

beforeEach(async () => {
  resetRemoteLayerForTests();
  await resetDatabase();
});

afterEach(() => {
  resetRemoteLayerForTests();
});

describe("remote book path", () => {
  it("does not list the removed clone app", () => {
    expect(modalAppRegistry().some((app) => app.appName.includes("s2-clone"))).toBe(
      false
    );
  });

  it("halts the book and releases a flight that has no call id", async () => {
    const flight = admitRemoteCall({
      provider: "omnivoice",
      path: "book",
      jobId: "book-drain",
      sections: ["0"],
    });
    expect(flight.kind).toBe("start");
    if (flight.kind === "start") flight.finish("still_live");

    await drainBookCalls("book-drain", "cancelled");

    expect(
      remoteFlights().some(
        (row) =>
          row.jobId === "book-drain" &&
          (row.status === "running" || row.status === "still_live")
      )
    ).toBe(false);
  });

  it("settles a leftover s2-clone flight without polling Modal", async () => {
    const flight = admitRemoteCall({
      provider: "s2-clone",
      path: "book",
      jobId: "book-old",
      sections: ["0"],
      callId: "fc-old",
    });
    expect(flight.kind).toBe("start");
    if (flight.kind === "start") flight.finish("still_live");

    const settled = await pollStoredS2Calls();
    expect(settled).toBe(1);
    expect(remoteFlights().find((row) => row.callId === "fc-old")?.status).toBe(
      "cancelled"
    );
  });
});
