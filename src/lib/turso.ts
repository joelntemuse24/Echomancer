/**
 * Turso (LibSQL) Database Client
 * Edge-distributed SQLite for fast global access
 */
import { config } from "dotenv";
if (process.env.NODE_ENV !== "production") config({ path: ".env.local" });
import { createClient, Client } from "@libsql/client";
import { withTransientDbRetry } from "@/lib/transient-error";
import { isReadOnlySql } from "@/lib/turso-read";

/** Worker shutdown aborts an in-flight Turso read retry. */
let retrySignal: AbortSignal | undefined;

export function setTursoRetrySignal(signal: AbortSignal | undefined): void {
  retrySignal = signal;
}

function retryRead<T>(sql: string, work: () => Promise<T>): Promise<T> {
  if (!isReadOnlySql(sql)) return work();
  return withTransientDbRetry(work, { signal: retrySignal });
}

const DEFAULT_TURSO_REQUEST_TIMEOUT_MS = 30_000;

export function tursoRequestTimeoutMs(): number {
  const raw = process.env.TURSO_REQUEST_TIMEOUT_MS?.trim();
  if (!raw) return DEFAULT_TURSO_REQUEST_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_TURSO_REQUEST_TIMEOUT_MS;
}

// Installed on the app's shared Node/Vercel client only. The Cloudflare
// extract worker and standalone calibration CLI build their own clients.
export function createTursoTimeoutFetch(timeoutMs: number): typeof fetch {
  return (input, init) => {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const existing = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const signal = existing
      ? AbortSignal.any([existing, timeoutSignal])
      : timeoutSignal;
    return fetch(input, { ...init, signal });
  };
}

export function tursoHost(): string {
  const raw = process.env.TURSO_DATABASE_URL?.trim();
  if (!raw) return "unknown";
  if (raw === ":memory:" || raw.startsWith("file:")) return "local";
  try {
    return new URL(raw).host || "local";
  } catch {
    return "unknown";
  }
}

function truncateSql(sql: string): string {
  const oneLine = sql.replace(/\s+/g, " ").trim();
  return oneLine.length > 200 ? `${oneLine.slice(0, 200)}…` : oneLine;
}

function annotateTursoError(
  error: unknown,
  context: { operation: string; sql: string; host: string }
): Error {
  const annotated =
    error && typeof error === "object"
      ? (error as Error)
      : new Error(String(error), { cause: error });
  const record = annotated as Error & {
    operation?: string;
    sql?: string;
    host?: string;
  };
  const attach = (key: "operation" | "sql" | "host", value: string) => {
    if (record[key] !== undefined) return;
    try {
      Object.defineProperty(record, key, {
        value,
        enumerable: false,
        writable: true,
        configurable: true,
      });
    } catch {
      // Frozen or sealed errors keep their original shape.
    }
  };
  attach("operation", context.operation);
  attach("sql", truncateSql(context.sql));
  attach("host", context.host);
  return annotated;
}

function errorLabel(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    const suffix = code === undefined ? "" : `[${String(code)}]`;
    return `${error.name}${suffix}: ${error.message}`;
  }
  return String(error);
}

export function describeTursoError(error: unknown): string {
  const head =
    error && typeof error === "object"
      ? (error as {
          operation?: unknown;
          sql?: unknown;
          host?: unknown;
          cause?: unknown;
        })
      : null;
  const parts: string[] = [];
  if (typeof head?.operation === "string") parts.push(`op=${head.operation}`);
  if (typeof head?.sql === "string") parts.push(`sql=${JSON.stringify(head.sql)}`);
  if (typeof head?.host === "string") parts.push(`host=${head.host}`);
  parts.push(`error=${errorLabel(error)}`);
  const seen = new Set<unknown>();
  let cause = head?.cause;
  let depth = 0;
  while (cause !== undefined && cause !== null && depth < 6 && !seen.has(cause)) {
    seen.add(cause);
    parts.push(`cause=${errorLabel(cause)}`);
    cause =
      typeof cause === "object" && "cause" in cause
        ? (cause as { cause?: unknown }).cause
        : undefined;
    depth += 1;
  }
  return parts.join(" ");
}

async function withTursoContext<T>(
  operation: string,
  sql: string,
  work: () => Promise<T>
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw annotateTursoError(error, { operation, sql, host: tursoHost() });
  }
}

// Create singleton client
let client: Client | null = null;

export function getTursoClient(): Client {
  if (!client) {
    const url = process.env.TURSO_DATABASE_URL;
    const authToken = process.env.TURSO_AUTH_TOKEN;
    if (!url) {
      throw new Error("TURSO_DATABASE_URL is not defined");
    }
    client = createClient({
      url,
      authToken: authToken || undefined,
      fetch: createTursoTimeoutFetch(tursoRequestTimeoutMs()),
    });
  }
  return client;
}

// Helper to close connection (for cleanup)
export async function closeTursoClient(): Promise<void> {
  if (client) {
    await client.close();
    client = null;
  }
}

// Type-safe query helpers
export async function query<T = unknown>(
  sql: string,
  args?: (string | number | boolean | null)[]
): Promise<T[]> {
  const db = getTursoClient();
  const result = await withTursoContext("query", sql, () =>
    retryRead(sql, () => db.execute({ sql, args: args || [] }))
  );
  return result.rows as T[];
}

export async function queryOne<T = unknown>(
  sql: string,
  args?: (string | number | boolean | null)[]
): Promise<T | null> {
  const rows = await query<T>(sql, args);
  return rows[0] || null;
}

export async function execute(
  sql: string,
  args?: (string | number | boolean | null)[]
): Promise<{ rowsAffected: number; lastInsertRowid: bigint | undefined }> {
  const db = getTursoClient();
  // Writes are not retried here. A 502 can arrive after Turso committed,
  // and a second INSERT or counter update would apply twice.
  const result = await withTursoContext("execute", sql, () =>
    db.execute({ sql, args: args || [] })
  );
  return {
    rowsAffected: result.rowsAffected,
    lastInsertRowid: result.lastInsertRowid,
  };
}

export async function executeBatch(
  statements: { sql: string; args?: (string | number | boolean | null)[] }[]
) {
  if (statements.length === 0) return [];
  const db = getTursoClient();
  try {
    return await db.batch(
      statements.map((s) => ({ sql: s.sql, args: s.args || [] })),
      "write"
    );
  } catch (error) {
    const rawIndex =
      error && typeof error === "object" && "statementIndex" in error
        ? (error as { statementIndex?: unknown }).statementIndex
        : undefined;
    const index = typeof rawIndex === "number" ? rawIndex : 0;
    const sql = statements[index]?.sql ?? statements[0]?.sql ?? "";
    throw annotateTursoError(error, { operation: "batch", sql, host: tursoHost() });
  }
}

// Transaction helper
export async function transaction<T>(
  callback: (tx: {
    execute: typeof execute;
    query: typeof query;
    queryOne: typeof queryOne;
  }) => Promise<T>
): Promise<T> {
  const db = getTursoClient();
  let lastSql = "";
  let tx: Awaited<ReturnType<Client["transaction"]>> | null = null;
  try {
    tx = await withTursoContext("transaction.begin", "BEGIN", () =>
      db.transaction("write")
    );
    const result = await callback({
      execute: async (sql, args) => {
        lastSql = sql;
        const r = await withTursoContext("transaction.execute", sql, () =>
          tx!.execute({ sql, args: args || [] })
        );
        return {
          rowsAffected: r.rowsAffected,
          lastInsertRowid: r.lastInsertRowid,
        };
      },
      query: async <T = unknown>(sql: string, args?: (string | number | boolean | null)[]) => {
        lastSql = sql;
        const r = await withTursoContext("transaction.query", sql, () =>
          tx!.execute({ sql, args: args || [] })
        );
        return r.rows as T[];
      },
      queryOne: async <T = unknown>(sql: string, args?: (string | number | boolean | null)[]) => {
        lastSql = sql;
        const r = await withTursoContext("transaction.queryOne", sql, () =>
          tx!.execute({ sql, args: args || [] })
        );
        return (r.rows as T[])[0] || null;
      },
    });
    await withTursoContext("transaction.commit", "COMMIT", () =>
      tx!.commit()
    );
    return result;
  } catch (error) {
    if (tx) {
      await tx.rollback().catch(() => {});
    }
    throw annotateTursoError(error, {
      operation: "transaction",
      sql: lastSql || "BEGIN",
      host: tursoHost(),
    });
  }
}
