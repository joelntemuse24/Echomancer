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

  it("cancels and throws when a fallback call passes its wall", async () => {
    vi.stubEnv("MODAL_S2_CONTROL_URL", "https://control.example");
    vi.stubEnv("MODAL_S2_TOKEN", "token");
    setS2StatusBudgetForTests(60_000);
    const bodies: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
        const raw = String(init?.body ?? "{}");
        bodies.push(raw);
        const body = JSON.parse(raw) as { call_id?: string; cancel?: boolean };
        if (body.cancel) {
          return new Response(JSON.stringify({ status: "cancelled" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (body.call_id) {
          return new Response(JSON.stringify({ status: "pending" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ call_id: "fc-wall", status: "pending" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      })
    );
    const started = Date.now();
    await expect(
      submitThenPoll({
        url: "https://control.example",
        body: { items: [{ key: "0", text: "Hello." }] },
        headers: { Authorization: "Bearer token" },
        signal: new AbortController().signal,
        waitMs: 60_000,
        maxWallMs: 40,
        onCallId: () => undefined,
      })
    ).rejects.toMatchObject({ name: "TimeoutError", wallExceeded: true });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(bodies.some((body) => body.includes("\"cancel\":true"))).toBe(true);
  });
});
