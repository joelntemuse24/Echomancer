import { afterEach, describe, expect, it, vi } from "vitest";
import {
  resetS2ControlForTests,
  setS2StatusBudgetForTests,
  submitThenPoll,
} from "./modal-clone-call";

afterEach(() => {
  resetS2ControlForTests();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("submitThenPoll stops on a terminal call", () => {
  it("throws when the FunctionCall is terminated instead of polling to the ceiling", async () => {
    const started = Date.now();
    setS2StatusBudgetForTests(60_000);
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { call_id?: string };
        if (body.call_id) {
          return new Response(
            JSON.stringify({ status: "terminated", error: "app stopped" }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(JSON.stringify({ call_id: "fc-1", status: "pending" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      })
    );
    await expect(
      submitThenPoll({
        url: "https://control.example",
        body: { items: [{ key: "0", text: "Hello." }] },
        headers: {},
        signal: new AbortController().signal,
        waitMs: 60_000,
        onCallId: () => undefined,
      })
    ).rejects.toThrow(/ended terminated|app stopped/);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
