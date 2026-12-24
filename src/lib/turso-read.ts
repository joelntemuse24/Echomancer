/**
 * True only when a statement is safe to run again after a lost Turso
 * response. A write can commit before the HTTP 502 reaches this process,
 * so anything that is not clearly a read is left alone.
 */

const WRITE_KEYWORD =
  /\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|ATTACH|DETACH|REINDEX|VACUUM)\b/i;

function stripSqlComments(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, " ")
    .trim();
}

function statementCount(sql: string): number {
  return sql
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean).length;
}

/** Read-only statements that may be retried after a transient Turso error. */
export function isReadOnlySql(sql: string): boolean {
  const text = stripSqlComments(sql);
  if (!text || statementCount(text) !== 1) return false;
  const head = text.split(/\s+/, 1)[0]?.toUpperCase() ?? "";
  if (head === "SELECT" || head === "EXPLAIN") {
    return !WRITE_KEYWORD.test(text);
  }
  if (head === "PRAGMA") {
    return !text.includes("=");
  }
  if (head === "WITH") {
    // A CTE can end in INSERT, UPDATE, or DELETE. Those are writes.
    return /\bSELECT\b/i.test(text) && !WRITE_KEYWORD.test(text);
  }
  return false;
}
