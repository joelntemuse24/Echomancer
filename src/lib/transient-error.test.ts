import { describe, expect, it } from "vitest";
import {
  isTransientWorkerError,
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

  it("fails fast on a SQL error and on 401 or 403", async () => {
    for (const err of [
      Object.assign(new Error("SQL_INPUT_ERROR: near \"SELEC\": syntax error"), {
        code: "SQL_INPUT_ERROR",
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
