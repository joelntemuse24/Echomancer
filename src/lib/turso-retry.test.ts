import { afterEach, describe, expect, it, vi } from "vitest";
import {
  execute,
  executeBatch,
  getTursoClient,
  query,
  queryOne,
  setTursoRetrySignal,
  transaction,
} from "@/lib/turso";
import { isReadOnlySql } from "@/lib/turso-read";

function gatewayError(status: number) {
  return Object.assign(new Error(`SERVER_ERROR: Server returned HTTP status ${status}`), {
    code: "SERVER_ERROR",
    status,
  });
}

describe("isReadOnlySql", () => {
  it("treats SELECT, read PRAGMA, EXPLAIN, and a read CTE as reads", () => {
    expect(isReadOnlySql("SELECT status FROM jobs WHERE id = ?")).toBe(true);
    expect(isReadOnlySql("PRAGMA table_info(jobs)")).toBe(true);
    expect(isReadOnlySql("EXPLAIN SELECT 1")).toBe(true);
    expect(isReadOnlySql("WITH recent AS (SELECT id FROM jobs) SELECT id FROM recent")).toBe(true);
  });

  it("refuses writes, including a write hidden behind query()", () => {
    expect(isReadOnlySql("INSERT INTO usage_logs (user_id) VALUES (?)")).toBe(false);
    expect(isReadOnlySql("UPDATE uploads SET extract_attempts = COALESCE(extract_attempts, 0) + 1")).toBe(
      false
    );
    expect(isReadOnlySql("DELETE FROM rate_limits WHERE window_start < ?")).toBe(false);
    expect(
      isReadOnlySql(
        "INSERT INTO rate_limits (key, count) VALUES (?, 1) ON CONFLICT(key) DO UPDATE SET count = count + 1 RETURNING count"
      )
    ).toBe(false);
    expect(isReadOnlySql("WITH gone AS (SELECT id FROM jobs) DELETE FROM jobs WHERE id IN (SELECT id FROM gone)")).toBe(
      false
    );
    expect(isReadOnlySql("PRAGMA busy_timeout = 5000")).toBe(false);
  });
});

describe("Turso retry scope", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    setTursoRetrySignal(undefined);
  });

  it("retries a SELECT and a read PRAGMA after a 502", async () => {
    const client = getTursoClient();
    const original = client.execute.bind(client);
    let calls = 0;
    vi.spyOn(client, "execute").mockImplementation(async (stmt) => {
      calls += 1;
      if (calls === 1) throw gatewayError(502);
      return original(stmt);
    });

    await expect(queryOne("SELECT 1 AS n")).resolves.toEqual({ n: 1 });
    expect(calls).toBe(2);

    calls = 0;
    await expect(query("PRAGMA table_info(jobs)")).resolves.toBeTruthy();
    expect(calls).toBe(2);
  });

  it("does not retry INSERT, counter UPDATE, DELETE, batch, or transaction", async () => {
    const client = getTursoClient();
    const fail = async () => {
      throw gatewayError(502);
    };
    const executeSpy = vi.spyOn(client, "execute").mockImplementation(fail);
    const batchSpy = vi.spyOn(client, "batch").mockImplementation(fail);
    const txSpy = vi.spyOn(client, "transaction").mockImplementation(fail);

    await expect(execute("INSERT INTO usage_logs (user_id, action) VALUES (?, ?)", ["u", "a"])).rejects.toMatchObject({
      status: 502,
    });
    await expect(
      execute("UPDATE uploads SET extract_attempts = COALESCE(extract_attempts, 0) + 1 WHERE id = ?", ["u"])
    ).rejects.toMatchObject({ status: 502 });
    await expect(execute("DELETE FROM rate_limits WHERE window_start < ?", [0])).rejects.toMatchObject({
      status: 502,
    });
    await expect(
      query(
        "INSERT INTO rate_limits (key, identifier, count, window_start) VALUES (?, ?, 1, ?) ON CONFLICT(key, identifier) DO UPDATE SET count = count + 1 RETURNING count",
        ["k", "id", 0]
      )
    ).rejects.toMatchObject({ status: 502 });
    await expect(executeBatch([{ sql: "DELETE FROM rate_limits WHERE key = ?", args: ["k"] }])).rejects.toMatchObject({
      status: 502,
    });
    await expect(transaction(async () => "nope")).rejects.toMatchObject({ status: 502 });

    expect(executeSpy).toHaveBeenCalledTimes(4);
    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(txSpy).toHaveBeenCalledTimes(1);
  });

  it("fails a read immediately on a SQL error and on 401", async () => {
    const client = getTursoClient();
    const sqlError = Object.assign(new Error("SQL_INPUT_ERROR: near \"SELEC\": syntax error"), {
      code: "SQL_INPUT_ERROR",
    });
    const authError = gatewayError(401);
    const spy = vi.spyOn(client, "execute").mockRejectedValueOnce(sqlError).mockRejectedValueOnce(authError);

    await expect(query("SELECT 1")).rejects.toBe(sqlError);
    await expect(query("SELECT 1")).rejects.toBe(authError);
    expect(spy).toHaveBeenCalledTimes(2);
  });
});
