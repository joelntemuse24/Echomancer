import { beforeEach, describe, expect, it } from "vitest";
import { execute } from "@/lib/turso";
import { ensureBillingSchema } from "@/lib/billing/store";
import {
  UPLOAD_ID_A,
  buildRequest,
  resetDatabase,
  seedJob,
  seedUpload,
} from "@/test/harness";
import { GET, POST } from "./route";

const OWNER = "user_" + "c".repeat(32);
const OTHER = "user_" + "f".repeat(32);
const JOB = "pronounce-book-0001";

beforeEach(async () => {
  await resetDatabase();
  await ensureBillingSchema();
  await execute(
    `INSERT INTO users (id, google_sub, email, name, email_verified, plan_id, plan_renews_at)
     VALUES (?, ?, ?, ?, 1, 'premium', ?)`,
    [OWNER, `sub-${OWNER}`, "owner@example.com", "Owner", Math.floor(Date.now() / 1000) + 86400]
  );
  await execute(
    `INSERT INTO users (id, google_sub, email, name, email_verified, plan_id, plan_renews_at)
     VALUES (?, ?, ?, ?, 1, 'premium', ?)`,
    [OTHER, `sub-${OTHER}`, "other@example.com", "Other", Math.floor(Date.now() / 1000) + 86400]
  );
  const pdfPath = await seedUpload({
    id: UPLOAD_ID_A,
    userId: OTHER,
    text: "Siobhan walked.",
  });
  await seedJob({
    id: JOB,
    userId: OTHER,
    pdfStoragePath: pdfPath,
    jobKind: "takehome",
    status: "ready",
  });
});

describe("POST /api/pronunciation", () => {
  it("refuses a jobId the caller does not own", async () => {
    const response = await POST(
      await buildRequest("/api/pronunciation", {
        method: "POST",
        userId: OWNER,
        body: { phrase: "Siobhan", spoken: "Shivawn", jobId: JOB },
      })
    );
    expect(response.status).toBe(404);
  });

  it("refuses a GET jobId the caller does not own", async () => {
    const response = await GET(
      await buildRequest(`/api/pronunciation?jobId=${JOB}`, { userId: OWNER })
    );
    expect(response.status).toBe(404);
  });
});
