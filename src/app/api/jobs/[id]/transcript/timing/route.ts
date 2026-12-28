import { NextRequest, NextResponse } from "next/server";
import { requireOwnedJob } from "@/lib/auth/guard";
import { handleApiError } from "@/lib/errors";
import { takehomeWorkerSecret, takehomeWorkerUrl } from "@/lib/jobs/takehome-worker-client";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const headers = { "Cache-Control": "private, no-store" };

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const { job } = await requireOwnedJob(request, id);
    const raw = request.nextUrl.searchParams.get("section");
    const index = Number(raw);
    if (!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(index)) {
      return NextResponse.json(null, { status: 400, headers });
    }
    const url = takehomeWorkerUrl();
    const secret = takehomeWorkerSecret();
    if (!url || !secret || job.job_kind === "stream") {
      return NextResponse.json(null, { status: 404, headers });
    }
    try {
      const response = await fetch(`${url}/transcript-timing`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
        body: JSON.stringify({ jobId: id, index }),
        cache: "no-store",
        signal: AbortSignal.timeout(5_000),
      });
      if (response.status === 200) return NextResponse.json(await response.json(), { headers });
      const status = [202, 404, 429].includes(response.status) ? response.status : 503;
      return NextResponse.json(null, { status, headers });
    } catch {
      return NextResponse.json(null, { status: 503, headers });
    }
  } catch (error) {
    return handleApiError(error);
  }
}
