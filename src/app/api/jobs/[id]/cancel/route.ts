import { NextRequest, NextResponse } from "next/server";
import { execute } from "@/lib/turso";
import { handleApiError } from "@/lib/errors";
import { requireOwnedJob } from "@/lib/auth/guard";
import { forgetModalCloneJob } from "@/lib/tts/providers/modal-clone";
import { stopBookRemotely } from "@/lib/remote/stop";

export const runtime = "nodejs";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const { session } = await requireOwnedJob(request, id, "id, user_id, status, job_kind, pdf_storage_path");

    // Revoke the lease and close the job before any remote drain can wait.
    // The ownership and status predicates must hold at the actual write.
    const cancelled = await execute(
      `UPDATE jobs SET status = 'cancelled', error_message = 'Cancelled by user',
       processing_lease_token = NULL, lease_expires_at = NULL,
       processing_started_at = NULL, updated_at = unixepoch()
       WHERE id = ? AND user_id = ? AND deleted_at IS NULL
         AND status IN ('queued', 'waiting', 'processing')`,
      [id, session.userId]
    );

    if (cancelled.rowsAffected === 0) {
      // Re-read ownership and status after losing the race. A simultaneous
      // cancellation succeeds idempotently without draining the same job twice.
      const { job } = await requireOwnedJob(request, id, "id, user_id, status, job_kind, pdf_storage_path");
      if (job.status !== "cancelled") {
        return NextResponse.json(
          { error: `Cannot cancel a job that is already ${job.status}` },
          { status: 400 }
        );
      }
    } else {
      forgetModalCloneJob(id);
      await stopBookRemotely(id, "cancelled");
    }

    return NextResponse.json({ success: true, message: "Job cancelled" });
  } catch (error) {
    return handleApiError(error);
  }
}
