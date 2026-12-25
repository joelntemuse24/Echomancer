/**
 * Secrets the always-on Whole-book worker must have. Missing any of these
 * must fail startup immediately — a queued job with no keys just stalls.
 */

function isMemoryTurso(url: string | undefined): boolean {
  return !url || url === ":memory:" || url.startsWith("file:");
}

function isDeployed(): boolean {
  return (
    process.env.VERCEL === "1" ||
    process.env.WORKER === "1" ||
    process.env.NODE_ENV === "production"
  );
}

function hasR2(): boolean {
  return Boolean(
    process.env.R2_ACCOUNT_ID &&
      process.env.R2_ACCESS_KEY_ID &&
      process.env.R2_SECRET_ACCESS_KEY &&
      process.env.R2_BUCKET_NAME
  );
}

function requireTursoAndStorage(missing: string[]): void {
  if (!process.env.TURSO_DATABASE_URL?.trim()) {
    missing.push("TURSO_DATABASE_URL");
  } else if (
    !isMemoryTurso(process.env.TURSO_DATABASE_URL) &&
    !process.env.TURSO_AUTH_TOKEN?.trim()
  ) {
    missing.push("TURSO_AUTH_TOKEN");
  }

  if (isDeployed() && !hasR2() && !process.env.STORAGE_PATH) {
    missing.push("R2_ACCOUNT_ID");
  }
}

/**
 * Whole-book Edge stock needs Turso + storage only.
 * FISH_API_KEY is required later, at the Fish adapter, for Clara and leftover Fish books.
 */
export function assertTakehomeWorkerSecrets(): void {
  const missing: string[] = [];

  requireTursoAndStorage(missing);

  const hasMachineSecret = Boolean(
    process.env.INTERNAL_JOB_SECRET?.trim() ||
      process.env.WORKER_SECRET?.trim() ||
      process.env.TAKEHOME_WORKER_SECRET?.trim()
  );
  if (!hasMachineSecret && isDeployed()) {
    missing.push("WORKER_SECRET");
  }

  if (missing.length > 0) {
    throw new Error(
      `Take-home worker missing secrets: ${missing.join(", ")}`
    );
  }
}
