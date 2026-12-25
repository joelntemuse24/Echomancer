import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { execute } from "@/lib/turso";
import { ensureTtsJobColumns } from "@/lib/tts/schema-migrate";
import { getCatalogVoice } from "@/lib/tts/catalog";
import { estimatePriceEur, streamMaxChars } from "@/lib/tts/pricing";
import { handleApiError } from "@/lib/errors";
import { isHdVoice } from "@/lib/tts/premium";
import { requireOwnedJob, requireSignedIn } from "@/lib/auth/guard";
import { getPlan, monthlyUsage } from "@/lib/billing/store";
import { refusalForBook } from "@/lib/billing/guard";
import { storedBookCharCount } from "@/lib/billing/book-size";
import { getUploadByStoragePath } from "@/lib/turso/uploads";
import {
  clientIp,
  createRateLimiter,
  rateLimitIdentity,
} from "@/lib/rate-limit";
import {
  assertCanDispatchTakehome,
  enqueueTakehomeAdvance,
} from "@/lib/jobs/takehome-dispatch";
import {
  abortTakehomeCreate,
  beginTakehomeCreate,
  commitTakehomeCreate,
  TakehomeCreateBusyError,
} from "@/lib/jobs/takehome-identity";

export const runtime = "nodejs";
export const maxDuration = 60;

const takehomeRateLimit = createRateLimiter("jobs-takehome", 5, 60_000, { onError: "closed" });

/**
 * Promote a live listening session into a full audiobook job: same book, same
 * narrator, generated offline by the worker.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    await ensureTtsJobColumns();
    const { id } = await params;
    await requireSignedIn(request);
    const { session, job: parent } = await requireOwnedJob(request, id);

    const identity = await rateLimitIdentity({
      userId: session.userId,
      ip: clientIp(request),
    });
    if (!(await takehomeRateLimit(identity))) {
      return NextResponse.json(
        { error: "Too many requests. Wait a minute." },
        { status: 429 }
      );
    }

    const catalogVoiceId =
      typeof parent.catalog_voice_id === "string"
        ? parent.catalog_voice_id
        : null;
    const catalog = catalogVoiceId
      ? await getCatalogVoice(catalogVoiceId)
      : undefined;

    const parentTtsOptions =
      typeof parent.tts_options === "string" ? parent.tts_options : null;
    let parentModel = catalog?.model || "";
    if (parentTtsOptions) {
      try {
        const options = JSON.parse(parentTtsOptions) as { model?: unknown };
        if (typeof options.model === "string") parentModel = options.model;
      } catch {
        /* keep the catalog model */
      }
    }

    const providerVoiceId =
      typeof parent.provider_voice_id === "string"
        ? parent.provider_voice_id
        : "";

    if (
      isHdVoice({
        model: `${parentModel} ${providerVoiceId}`,
        tags: catalog?.tags,
      })
    ) {
      return NextResponse.json(
        { error: "HD voices are a premium feature. Use a standard narrator." },
        { status: 403 }
      );
    }

    const upload = await getUploadByStoragePath(
      String(parent.pdf_storage_path ?? "")
    );
    const charCount = storedBookCharCount(
      upload,
      typeof parent.char_count === "number" ? parent.char_count : 0
    );
    const price =
      catalog && charCount > 0
        ? estimatePriceEur({ charCount, voice: catalog })
        : null;

    const [plan, usage] = await Promise.all([
      getPlan(session.userId),
      monthlyUsage(session.userId),
    ]);
    if (plan.monthlyHours != null) {
      const refusal = refusalForBook({
        plan,
        usage,
        charCount,
        sizeKnown: charCount > 0,
      });
      if (refusal) {
        return NextResponse.json(
          {
            error: refusal.message,
            code: refusal.code,
            plan: refusal.plan,
            limitHours: refusal.limitHours,
            usedHours: refusal.usedHours,
          },
          { status: 402 }
        );
      }
    }

    let jobId: string = randomUUID();
    assertCanDispatchTakehome();

    const ttsProvider =
      typeof parent.tts_provider === "string" ? parent.tts_provider : "";
    let opened: Awaited<ReturnType<typeof beginTakehomeCreate>>;
    try {
      opened = await beginTakehomeCreate({
        userId: session.userId,
        pdfStoragePath: String(parent.pdf_storage_path ?? ""),
        ttsProvider,
        catalogVoiceId,
        providerVoiceId,
        jobId,
      });
    } catch (err) {
      if (err instanceof TakehomeCreateBusyError) {
        return NextResponse.json({ error: err.message }, { status: 409 });
      }
      throw err;
    }
    if (opened.action === "use") {
      return NextResponse.json({
        jobId: opened.jobId,
        status: opened.status,
        duplicate: true,
        parentJobId: parent.id,
        priceEstimate: price,
        message: "Take-home audiobook already exists",
      });
    }
    jobId = opened.jobId;

    try {
      await execute(
        `INSERT INTO jobs (
           id, user_id, book_title, voice_name, status, progress,
           pdf_storage_path,
           generation_mode, job_kind, tts_provider, provider_voice_id,
           catalog_voice_id, tts_options, char_count, parent_job_id,
           price_estimate_eur, stream_max_chars, next_section_index
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          jobId,
          session.userId,
          String(parent.book_title ?? "Untitled"),
          typeof parent.voice_name === "string" ? parent.voice_name : null,
          "queued",
          0,
          parent.pdf_storage_path,
          "stock",
          "takehome",
          ttsProvider || null,
          providerVoiceId || null,
          catalogVoiceId,
          parentTtsOptions,
          charCount,
          parent.id,
          price?.suggestedPriceEur ?? null,
          streamMaxChars(),
          0,
        ]
      );
      await commitTakehomeCreate(opened.idemKey, jobId);
    } catch (err) {
      await abortTakehomeCreate(opened.idemKey, jobId);
      throw err;
    }

    await enqueueTakehomeAdvance(jobId);

    return NextResponse.json({
      jobId,
      status: "queued",
      parentJobId: parent.id,
      priceEstimate: price,
      message: "Take-home audiobook queued",
    });
  } catch (error) {
    return handleApiError(error);
  }
}
