import { describe, expect, it } from "vitest";
import {
  isTransientWorkerError,
  isWorkerLoopFatal,
  TRANSIENT_DB_DELAYS_MS,
  transientDbBackoffTotalMs,
  withTransientDbRetry,
} from "@/lib/transient-error";

describe("isTransientWorkerError", () => {
  it("treats a Turso HTTP 502 as transient, including when it is wrapped", () => {
    const cause = Object.assign(new Error("Server returned HTTP status 502"), { status: 502 });
    const wrapped = Object.assign(new Error("SERVER: Server returned HTTP status 502"), {
      code: "SERVER_ERROR",
      cause,
    });
    expect(isTransientWorkerError(wrapped)).toBe(true);
    expect(isTransientWorkerError(cause)).toBe(true);
  });

  it("treats a dropped connection and a busy database as transient", () => {
    expect(isTransientWorkerError(Object.assign(new Error("fetch failed"), { code: "ECONNRESET" }))).toBe(
      true
    );
    expect(isTransientWorkerError(Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }))).toBe(
      true
    );
  });

  it("treats an AbortSignal timeout reason as transient, not fatal", async () => {
    const signal = AbortSignal.timeout(1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(signal.reason.name).toBe("TimeoutError");
    expect(isTransientWorkerError(signal.reason)).toBe(true);
    expect(isWorkerLoopFatal(signal.reason)).toBe(false);
  });

  it("does not treat a programming error or a client 400 as transient", () => {
    expect(isTransientWorkerError(new TypeError("releaseExpired is not a function"))).toBe(false);
    expect(isTransientWorkerError(new Error("job id missing"))).toBe(false);
    const badRequest = Object.assign(new Error("Server returned HTTP status 400"), { status: 400 });
    expect(isTransientWorkerError(badRequest)).toBe(false);
  });
});

describe("withTransientDbRetry", () => {
  const noWait = async () => {};

  it("retries a Turso 502 and returns the later success", async () => {
    let calls = 0;
    const result = await withTransientDbRetry(
      async () => {
        calls += 1;
        if (calls < 3) {
          throw Object.assign(new Error("SERVER_ERROR: Server returned HTTP status 502"), {
            code: "SERVER_ERROR",
            status: 502,
          });
        }
        return "ready";
      },
      { sleep: noWait }
    );
    expect(result).toBe("ready");
    expect(calls).toBe(3);
  });

  it("retries 503 and 504 the same way", async () => {
    for (const status of [503, 504]) {
      let calls = 0;
      const result = await withTransientDbRetry(
        async () => {
          calls += 1;
          if (calls === 1) {
            throw Object.assign(new Error(`Server returned HTTP status ${status}`), {
              status,
            });
          }
          return status;
        },
        { sleep: noWait }
      );
      expect(result).toBe(status);
      expect(calls).toBe(2);
    }
  });

  it("waits at least 20 seconds across the default backoff schedule", async () => {
    expect(transientDbBackoffTotalMs()).toBeGreaterThanOrEqual(20_000);
    const waits: number[] = [];
    let calls = 0;
    await withTransientDbRetry(
      async () => {
        calls += 1;
        if (calls <= TRANSIENT_DB_DELAYS_MS.length) {
          throw Object.assign(new Error("Server returned HTTP status 502"), { status: 502 });
        }
        return "ready";
      },
      {
        jitter: false,
        sleep: async (ms) => {
          waits.push(ms);
        },
      }
    );
    expect(waits.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThanOrEqual(20_000);
    expect(calls).toBe(TRANSIENT_DB_DELAYS_MS.length + 1);
  });

  it("survives a simulated 16 second gateway blip", async () => {
    let elapsed = 0;
    let calls = 0;
    const result = await withTransientDbRetry(
      async () => {
        calls += 1;
        if (elapsed < 16_000) {
          throw Object.assign(new Error("Server returned HTTP status 502"), { status: 502 });
        }
        return "ready";
      },
      {
        jitter: false,
        sleep: async (ms) => {
          elapsed += ms;
        },
      }
    );
    expect(result).toBe("ready");
    expect(elapsed).toBeGreaterThanOrEqual(16_000);
    expect(calls).toBeGreaterThan(1);
  });

  it("cancels the backoff sleep when the signal aborts", async () => {
    const controller = new AbortController();
    let calls = 0;
    const pending = withTransientDbRetry(
      async () => {
        calls += 1;
        throw Object.assign(new Error("Server returned HTTP status 503"), { status: 503 });
      },
      {
        signal: controller.signal,
        sleep: (_ms, signal) =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), {
              once: true,
            });
            controller.abort();
          }),
      }
    );
    await expect(pending).rejects.toThrow(/abort/i);
    expect(calls).toBe(1);
  });

  it("fails fast on a SQL error, a constraint error, and on 401 or 403", async () => {
    for (const err of [
      Object.assign(new Error("SQL_INPUT_ERROR: near \"SELEC\": syntax error"), {
        code: "SQL_INPUT_ERROR",
      }),
      Object.assign(new Error("SQLITE_CONSTRAINT: UNIQUE constraint failed"), {
        code: "SQLITE_CONSTRAINT",
      }),
      Object.assign(new Error("Server returned HTTP status 401"), { status: 401 }),
      Object.assign(new Error("Server returned HTTP status 403"), { status: 403 }),
    ]) {
      let calls = 0;
      await expect(
        withTransientDbRetry(
          async () => {
            calls += 1;
            throw err;
          },
          { sleep: noWait }
        )
      ).rejects.toBe(err);
      expect(calls).toBe(1);
    }
  });
});
