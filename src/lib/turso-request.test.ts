import http from "node:http";
import type { AddressInfo } from "node:net";
import { createClient } from "@libsql/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createTursoTimeoutFetch,
  describeTursoError,
  execute,
  getTursoClient,
  tursoRequestTimeoutMs,
} from "@/lib/turso";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Turso request timeout", () => {
  it("aborts a hung request and keeps the caller signal", async () => {
    const signals: AbortSignal[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((_input: unknown, init?: RequestInit) => {
        const signal = init?.signal;
        if (!signal) return Promise.reject(new Error("missing signal"));
        signals.push(signal);
        return new Promise((_resolve, reject) => {
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        });
      })
    );

    const timedFetch = createTursoTimeoutFetch(20);
    await expect(
      timedFetch("https://db.example.test/v2/pipeline")
    ).rejects.toMatchObject({ name: "TimeoutError" });
    expect(signals[0]?.aborted).toBe(true);

    const controller = new AbortController();
    const pending = timedFetch("https://db.example.test/v2/pipeline", {
      signal: controller.signal,
    });
    controller.abort(new Error("caller aborted"));
    await expect(pending).rejects.toThrow("caller aborted");
    expect(signals[1]?.aborted).toBe(true);
  });

  it("applies the timeout to Request inputs and keeps the Request signal", async () => {
    const signals: AbortSignal[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: unknown, init?: RequestInit) => {
        if (!(input instanceof Request)) {
          return Promise.reject(new Error("expected Request"));
        }
        const signal = init?.signal;
        if (!signal) return Promise.reject(new Error("missing signal"));
        signals.push(signal);
        return new Promise((_resolve, reject) => {
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        });
      })
    );

    const timedFetch = createTursoTimeoutFetch(20);
    await expect(
      timedFetch(new Request("https://db.example.test/v2/pipeline", { method: "POST", body: "{}" }))
    ).rejects.toMatchObject({ name: "TimeoutError" });
    expect(signals[0]?.aborted).toBe(true);

    const controller = new AbortController();
    const pending = timedFetch(
      new Request("https://db.example.test/v2/pipeline", {
        method: "POST",
        body: "{}",
        signal: controller.signal,
      })
    );
    controller.abort(new Error("caller aborted"));
    await expect(pending).rejects.toThrow("caller aborted");
    expect(signals[1]?.aborted).toBe(true);
  });

  it("times out a real libSQL HTTP client request", async () => {
    const server = http.createServer((req, _res) => {
      req.resume();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const db = createClient({
      url: `http://127.0.0.1:${port}`,
      fetch: createTursoTimeoutFetch(40),
    });
    try {
      await expect(db.execute("SELECT 1")).rejects.toMatchObject({
        name: "TimeoutError",
      });
    } finally {
      db.close();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("Turso timeout config", () => {
  it("reads TURSO_REQUEST_TIMEOUT_MS and falls back on invalid values", () => {
    expect(tursoRequestTimeoutMs()).toBe(30_000);
    vi.stubEnv("TURSO_REQUEST_TIMEOUT_MS", "1500");
    expect(tursoRequestTimeoutMs()).toBe(1500);
    vi.stubEnv("TURSO_REQUEST_TIMEOUT_MS", "0");
    expect(tursoRequestTimeoutMs()).toBe(30_000);
    vi.stubEnv("TURSO_REQUEST_TIMEOUT_MS", "nope");
    expect(tursoRequestTimeoutMs()).toBe(30_000);
  });
});

describe("Turso error context", () => {
  it("annotates operation, truncated SQL, host, and cause without bound params", async () => {
    vi.stubEnv(
      "TURSO_DATABASE_URL",
      "libsql://user:secret@db.example.turso.io:443/path"
    );
    const client = getTursoClient();
    const inner = Object.assign(new Error("SocketError: other side closed"), {
      code: "UND_ERR_SOCKET",
    });
    const failure = new Error("libsql failed", { cause: inner });
    vi.spyOn(client, "execute").mockRejectedValue(failure);
    const longSql = `UPDATE jobs SET note = ?, updated_at = unixepoch() WHERE id = ? AND ${"x = ".repeat(80)}`;

    const caught = await execute(longSql, ["super-secret-param", "job-1"]).catch(
      (error: unknown) => error
    );
    expect(caught).toBe(failure);
    const annotated = caught as Error & {
      operation?: string;
      sql?: string;
      host?: string;
    };
    expect(annotated.operation).toBe("execute");
    expect(annotated.host).toBe("db.example.turso.io:443");
    expect(annotated.host).not.toContain("user");
    expect(annotated.host).not.toContain("secret");
    expect(annotated.sql).toContain("UPDATE jobs SET note = ?");
    expect(annotated.sql?.length).toBeLessThanOrEqual(201);
    expect(annotated.sql).not.toContain("super-secret-param");
    expect(annotated.sql).not.toContain("job-1");

    const description = describeTursoError(caught);
    expect(description).toContain("op=execute");
    expect(description).toContain("host=db.example.turso.io:443");
    expect(description).toContain(
      "cause=Error[UND_ERR_SOCKET]: SocketError: other side closed"
    );
    expect(description).not.toContain("super-secret-param");
  });

  it("keeps context non-enumerable and tolerates frozen errors", async () => {
    const client = getTursoClient();
    const failure = new Error("libsql failed");
    vi.spyOn(client, "execute").mockRejectedValueOnce(failure);
    const caught = await execute("SELECT 1").catch((error: unknown) => error);
    expect(caught).toBe(failure);
    expect(Object.prototype.propertyIsEnumerable.call(caught, "sql")).toBe(false);
    expect(describeTursoError(caught)).toContain("op=execute");

    const frozen = Object.freeze(new Error("frozen failure"));
    vi.spyOn(client, "execute").mockRejectedValueOnce(frozen);
    const caughtFrozen = await execute("SELECT 1").catch((error: unknown) => error);
    expect(caughtFrozen).toBe(frozen);
  });
});
