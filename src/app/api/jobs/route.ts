import { after, NextRequest, NextResponse } from "next/server";
import { createJobSchema, paginationSchema } from "@/lib/validation";
import { AppError, handleApiError } from "@/lib/errors";
import { randomUUID } from "crypto";
import {
  clientIp,
  createRateLimiter,
  rateLimitIdentity,
} from "@/lib/rate-limit";
import { execute, executeBatch, query, queryOne } from "@/lib/turso";
import { ensureTtsJobColumns } from "@/lib/tts/schema-migrate";
import { getCatalogVoice, getDefaultCatalogVoice } from "@/lib/tts/catalog";
import {
  coercePlainCatalogVoiceId,
  plainStockLock,
  RYAN_NEURAL_VOICE_ID,
  AVA_CATALOG_VOICE_ID,
  AVA_NEURAL_VOICE_ID,
  LIBBY_CATALOG_VOICE_ID,
  LIBBY_NEURAL_VOICE_ID,
  MICHELLE_CATALOG_VOICE_ID,
  MICHELLE_NEURAL_VOICE_ID,
  CLARA_FISH_REFERENCE_ID,
  DREW_CATALOG_VOICE_ID,
  stripExpressiveLabel,
  isRetiredGeorgeSynthesis,
} from "@/lib/tts/standard-voice";
import {
  ARTHUR_CATALOG_VOICE_ID,
  ARTHUR_DISPLAY_NAME,
  arthurReady,
} from "@/lib/tts/arthur-voice";
import {
  HEART_CATALOG_VOICE_ID,
  HEART_DISPLAY_NAME,
  HEART_PROVIDER_VOICE_ID,
  heartReady,
} from "@/lib/tts/heart-voice";
import { SOWELL_CATALOG_VOICE_ID, sowellReady } from "@/lib/tts/sowell-voice";
import { drewReady } from "@/lib/tts/drew-voice";
import { isFishCloneCatalogId } from "@/lib/tts/fish-clone";
import { dispatchKokoroPrewarm } from "@/lib/tts/kokoro-prewarm";
import { isKokoroCpuVoiceId } from "@/lib/tts/kokoro-voice-ids";
import { prepareCloneReferenceForUse } from "@/lib/tts/omnivoice-reference";
import { estimatePriceEur, streamMaxChars } from "@/lib/tts/pricing";
import { nudgeStaleTakehomeJobs, pollSweepDue } from "@/lib/tts/process-job";
import { isHdVoice } from "@/lib/tts/premium";
import { isTakehomeFriendly } from "@/lib/tts/voice-persona";
import {
  isAllowedCatalogVoice,
  isAllowedSpeechModel,
} from "@/lib/tts/catalog/allowlist";
import {
  JOB_LIST_UNFILED,
  jobListCountSql,
  jobListSelectSql,
  jobListWhere,
  serializeJob,
  type JobListScope,
} from "@/lib/jobs/serialize";
import { withDirectDownloadUrl } from "@/lib/jobs/direct-download";
import { resumeFields } from "@/lib/player/playback-position";
import { listPlaybackPositions, type PlaybackPosition } from "@/lib/turso/playback-positions";
import { resolveSessionUserId } from "@/lib/auth/session";
import { getPlan, monthlyUsage } from "@/lib/billing/store";
import { refusalForBook } from "@/lib/billing/guard";
import { NotFoundError, requireSignedIn } from "@/lib/auth/guard";
import { storedBookCharCount } from "@/lib/billing/book-size";
import { z } from "zod";
import { getOwnedUploadByPath, uploadStatus } from "@/lib/turso/uploads";
import {
  assertCanDispatchTakehome,
  enqueueTakehomeAdvance,
} from "@/lib/jobs/takehome-dispatch";
import {
  abortTakehomeCreate,
  beginTakehomeCreate,
  oldestLiveJob,
  TakehomeCreateBusyError,
} from "@/lib/jobs/takehome-identity";

export const runtime = "nodejs";
export const maxDuration = 60;

// Creating a job commits us to upstream spend, so a broken counter must not
// become an unlimited allowance.
const checkRateLimit = createRateLimiter("jobs-create", 5, 60_000, { onError: "closed" });

export async function POST(request: NextRequest) {
  try {
    await ensureTtsJobColumns();

    const session = await requireSignedIn(request);
    const identity = await rateLimitIdentity({
      userId: session.userId,
      ip: clientIp(request),
    });
    if (!(await checkRateLimit(identity))) {
      return NextResponse.json(
        {
          error:
            "Too many books. Wait a minute.",
        },
        { status: 429 }
      );
    }

    const body = await request.json();
    const parsed = createJobSchema.parse(body);

    // The browser supplies `pdfStoragePath`, so it is only trustworthy after we
    // confirm this session is the one that uploaded it.
    const requestedVoiceId = parsed.catalogVoiceId;
    // Esther replaces Ava and Libby only once her endpoint is set. Until
    // then those ids stay on Edge, so a merge before rollout does not 503
    // the live picker. A request that names no voice is Drew.
    const heartLive = heartReady();
    const arthurLive = arthurReady();
    const coercedVoiceId = requestedVoiceId
      ? coercePlainCatalogVoiceId(requestedVoiceId, {
          heart: heartLive,
          arthur: arthurLive,
        })
      : undefined;
    const uploadPromise = getOwnedUploadByPath(
      session.userId,
      parsed.pdfStoragePath
    );
    const catalogPromise = coercedVoiceId
      ? getCatalogVoice(coercedVoiceId, { userId: session.userId })
      : Promise.resolve(
          parsed.ttsProvider && parsed.providerVoiceId
            ? undefined
            : getDefaultCatalogVoice()
        );
    // Upload validation can throw before this promise is awaited. A Turso
    // error on a clone id must not become an unhandled rejection.
    void catalogPromise.catch(() => {});
    const upload = await uploadPromise;
    if (!upload) {
      throw new AppError(
        "UPLOAD_NOT_FOUND",
        "Couldn't find that upload. Upload it again.",
        404
      );
    }
    const extract = uploadStatus(upload);
    if (extract === "failed") {
      throw new AppError(
        "EXTRACTION_FAILED",
        upload.error_message ||
          "Couldn't read this. Try another file.",
        400
      );
    }
    // A take-home may be created while the text is still being extracted:
    // the row is inserted `waiting` and the worker claims it once the upload
    // is ready, so "Make audiobook" never blocks on extraction. Streams
    // synthesize on read and still need finished text, and a `pending` row
    // has no confirmed bytes at all.
    if (
      extract === "pending" ||
      (extract !== "ready" && parsed.jobKind !== "takehome")
    ) {
      throw new AppError(
        "TEXT_NOT_READY",
        "The text is still being prepared. Try again in a moment.",
        409
      );
    }

    // A stale client that names Paradee (provider plus voice id, no catalog
    // id) is Drew. Without a voice id the default narrator is Drew. One that
    // names Arthur, Walter, or Drew keeps that id.
    const paradeeWithoutCatalog =
      !requestedVoiceId &&
      parsed.ttsProvider === "paradee" &&
      Boolean(parsed.providerVoiceId);
    let catalog = await catalogPromise;
    // A stale or someone else's `clone:` id used to fall through to the
    // default narrator while the row kept the clone id. Reject it instead.
    if (
      (isFishCloneCatalogId(requestedVoiceId) ||
        isFishCloneCatalogId(coercedVoiceId)) &&
      !catalog
    ) {
      throw new AppError(
        "CLONE_NOT_FOUND",
        "That cloned voice isn't available. Choose it again.",
        404
      );
    }
    const namesGoogle =
      parsed.ttsProvider === "google" ||
      /en-gb-neural2-[ob]/i.test(parsed.providerVoiceId || "");
    if (
      !catalog &&
      ((requestedVoiceId &&
        /expressive/i.test(
          `${requestedVoiceId} ${parsed.stockDelivery ?? ""} ${parsed.voiceName ?? ""}`
        )) ||
        namesGoogle ||
        paradeeWithoutCatalog)
    ) {
      catalog = await getCatalogVoice(DREW_CATALOG_VOICE_ID, { userId: session.userId, });
    }

    // An explicit Esther request fails closed while her endpoint is unset.
    // Ava, Libby, Clara, and Michelle do not: they stay on Edge (Clara on
    // Libby) until the endpoint is set, and then they are Esther. A clone
    // id is never this path. A body that only carries Ava's neural id is
    // not stored as Drew.
    const explicitHeart =
      !isFishCloneCatalogId(requestedVoiceId) &&
      (coercedVoiceId === HEART_CATALOG_VOICE_ID ||
        requestedVoiceId === HEART_CATALOG_VOICE_ID ||
        requestedVoiceId === HEART_PROVIDER_VOICE_ID ||
        (!requestedVoiceId &&
          parsed.providerVoiceId === HEART_PROVIDER_VOICE_ID));
    const retiredFemaleNeural =
      !requestedVoiceId &&
      !isFishCloneCatalogId(parsed.providerVoiceId) &&
      (parsed.providerVoiceId === AVA_NEURAL_VOICE_ID ||
        parsed.providerVoiceId === LIBBY_NEURAL_VOICE_ID ||
        parsed.providerVoiceId === MICHELLE_NEURAL_VOICE_ID ||
        parsed.providerVoiceId === CLARA_FISH_REFERENCE_ID);
    if (explicitHeart && !heartLive) {
      throw new AppError(
        "HEART_NOT_CONFIGURED",
        "Esther is not configured.",
        503
      );
    }
    const namesHeart = heartLive && (explicitHeart || retiredFemaleNeural);
    if (!heartLive && retiredFemaleNeural && !catalog) {
      const edgeId =
        parsed.providerVoiceId === LIBBY_NEURAL_VOICE_ID ||
        parsed.providerVoiceId === CLARA_FISH_REFERENCE_ID
          ? LIBBY_CATALOG_VOICE_ID
          : parsed.providerVoiceId === MICHELLE_NEURAL_VOICE_ID
            ? MICHELLE_CATALOG_VOICE_ID
            : AVA_CATALOG_VOICE_ID;
      catalog = await getCatalogVoice(edgeId, { userId: session.userId, });
    }

    // A body that names Ryan and no catalog id is the British male, so a
    // stale client still lands on Arthur.
    const namesBritishMale =
      coercedVoiceId === ARTHUR_CATALOG_VOICE_ID ||
      requestedVoiceId === "ryan" ||
      parsed.providerVoiceId === RYAN_NEURAL_VOICE_ID;

    // Drew is the product default and lives on our own CPU app. A request
    // that names it (or a retired id coerce maps here: Andrew/`standard`,
    // Echomancer Andrew, or a Paradee body with no catalog id) fails closed
    // when the endpoint is unset, rather than inserting a row nothing can
    // speak — and rather than starting a new Paradee take. A request that
    // already named Esther or the British male is not this default.
    const drewRequest =
      !namesHeart &&
      !namesBritishMale &&
      (requestedVoiceId === DREW_CATALOG_VOICE_ID ||
        coercedVoiceId === DREW_CATALOG_VOICE_ID ||
        parsed.providerVoiceId === "drew" ||
        catalog?.id === DREW_CATALOG_VOICE_ID ||
        paradeeWithoutCatalog);
    if (drewRequest && !drewReady()) {
      throw new AppError(
        "DREW_NOT_CONFIGURED",
        "Drew is not configured.",
        503
      );
    }

    // Andrew / Ava / Libby / Ryan / Michelle ignore a caller-supplied provider.
    // A request that still names Randolph or Google uses Drew.
    const sowellRequest =
      requestedVoiceId === SOWELL_CATALOG_VOICE_ID ||
      catalog?.id === SOWELL_CATALOG_VOICE_ID;
    if (sowellRequest && !sowellReady()) {
      throw new AppError(
        "SOWELL_NOT_CONFIGURED",
        "Walter is not configured.",
        503
      );
    }
    const explicitArthur =
      !isFishCloneCatalogId(requestedVoiceId) &&
      (coercedVoiceId === ARTHUR_CATALOG_VOICE_ID ||
        requestedVoiceId === ARTHUR_CATALOG_VOICE_ID ||
        parsed.providerVoiceId === "arthur");
    if ((explicitArthur || namesBritishMale) && !arthurLive) {
      throw new AppError(
        "ARTHUR_NOT_CONFIGURED",
        "Arthur is not configured.",
        503
      );
    }
    const arthurRequest = arthurLive && (explicitArthur || namesBritishMale);
    if (arthurRequest && catalog?.id !== ARTHUR_CATALOG_VOICE_ID) {
      catalog = await getCatalogVoice(ARTHUR_CATALOG_VOICE_ID, {
        userId: session.userId,
      });
    }
    const heartRequest = namesHeart && heartReady();
    if (heartRequest && catalog?.id !== HEART_CATALOG_VOICE_ID) {
      catalog = await getCatalogVoice(HEART_CATALOG_VOICE_ID, { userId: session.userId, });
    }
    // A catalog id that does not resolve must not fall through to Drew.
    if (
      requestedVoiceId &&
      !catalog &&
      !isFishCloneCatalogId(requestedVoiceId) &&
      !isFishCloneCatalogId(coercedVoiceId)
    ) {
      throw new AppError(
        "INVALID_VOICE",
        "That narrator isn't available. Choose another voice.",
        400
      );
    }
    // A stale `bm_george` body with no catalog id must not become Drew.
    if (
      !requestedVoiceId &&
      isRetiredGeorgeSynthesis({
        provider: parsed.ttsProvider,
        providerVoiceId: parsed.providerVoiceId,
      })
    ) {
      throw new AppError(
        "INVALID_VOICE",
        "That narrator isn't available. Choose another voice.",
        400
      );
    }
    const lock =
      arthurRequest || drewRequest || heartRequest
        ? null
        : plainStockLock(catalog?.id);
    const ttsProvider = drewRequest
      ? "drew"
      : sowellRequest
        ? "sowell"
        : heartRequest
          ? "heart"
          : arthurRequest
            ? "arthur"
            : lock
              ? lock.provider
              : parsed.ttsProvider ||
                catalog?.provider ||
                getDefaultCatalogVoice().provider;
    const providerVoiceId = drewRequest
      ? "drew"
      : sowellRequest
        ? "am_sowell_avg"
        : heartRequest
          ? HEART_PROVIDER_VOICE_ID
          : arthurRequest
            ? "arthur"
            : lock
              ? lock.providerVoiceId
              : parsed.providerVoiceId ||
                catalog?.providerVoiceId ||
                getDefaultCatalogVoice().providerVoiceId;
    const catalogVoiceId = drewRequest
      ? DREW_CATALOG_VOICE_ID
      : heartRequest
        ? HEART_CATALOG_VOICE_ID
        : arthurRequest
          ? ARTHUR_CATALOG_VOICE_ID
          : catalog?.id || coercedVoiceId || null;
    let requestedName = stripExpressiveLabel(parsed.voiceName || "");
    if (
      (catalog?.id === HEART_CATALOG_VOICE_ID ||
        catalogVoiceId === HEART_CATALOG_VOICE_ID) &&
      /^(?:ava|libby|clara|michelle)$/i.test(requestedName)
    ) {
      requestedName = "";
    }
    // A book stored as Andrew keeps that name; a new request that named him,
    // or that named Echomancer Andrew, is Drew now, so the old label is not
    // carried onto the new row.
    if (
      (catalog?.id === DREW_CATALOG_VOICE_ID ||
        catalogVoiceId === DREW_CATALOG_VOICE_ID) &&
      /^(?:randolph|andrew|standard|echomancer andrew|echomancer-andrew)$/i.test(
        requestedName
      )
    ) {
      requestedName = "";
    }
    if (
      (catalog?.id === ARTHUR_CATALOG_VOICE_ID ||
        catalogVoiceId === ARTHUR_CATALOG_VOICE_ID) &&
      /^ryan$/i.test(requestedName)
    ) {
      requestedName = "";
    }
    const voiceName =
      requestedName ||
      catalog?.displayName ||
      (heartRequest
        ? HEART_DISPLAY_NAME
        : arthurRequest
          ? ARTHUR_DISPLAY_NAME
          : providerVoiceId);

    if (!ttsProvider || !providerVoiceId) {
      throw new AppError(
        "INVALID_VOICE",
        "catalogVoiceId or ttsProvider+providerVoiceId required",
        400
      );
    }

    const voiceForPrice =
      catalog ||
      (catalogVoiceId
        ? await getCatalogVoice(catalogVoiceId, { userId: session.userId, })
        : undefined) ||
      getDefaultCatalogVoice();
    const resolvedModel = drewRequest
      ? "kokoro/drew"
      : sowellRequest
        ? "sowell/am_sowell_avg"
        : heartRequest
          ? "kokoro/af_heart"
          : arthurRequest
            ? "kokoro/arthur"
            : lock
              ? lock.model
              : parsed.ttsOptions?.model || catalog?.model || voiceForPrice.model;

    if (
      !isAllowedSpeechModel(resolvedModel) &&
      !isAllowedCatalogVoice({
        model: resolvedModel,
        provider: catalog?.provider || ttsProvider,
      })
    ) {
      return NextResponse.json(
        {
          error:
            "That narrator isn't supported. Choose Standard or one of your cloned voices.",
        },
        { status: 400 }
      );
    }

    if (
      (catalog?.provider || ttsProvider) !== "fish" &&
      isHdVoice({
        model: `${resolvedModel} ${providerVoiceId}`,
        tags: catalog?.tags,
      })
    ) {
      return NextResponse.json(
        { error: "HD voices are a premium feature. Use a standard narrator." },
        { status: 403 }
      );
    }

    // Client `charCount` is ignored. Price and quota use the stored upload.
    const charCount = storedBookCharCount(upload);
    const price = estimatePriceEur({ charCount, voice: voiceForPrice });

    const jobKind = parsed.jobKind;
    const takehomeIdentity = {
      userId: session.userId,
      pdfStoragePath: parsed.pdfStoragePath,
      ttsProvider,
      catalogVoiceId,
      providerVoiceId,
    };
    const duplicateResponse = (jobId: string, status: string) => NextResponse.json({
      jobId,
      status,
      duplicate: true,
      message: "Take-home audiobook already exists",
      priceEstimate: price,
    });
    if (jobKind === "takehome") {
      assertCanDispatchTakehome();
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
          // The matching book may itself hold the last hours. Look it up
          // without reserving a create key for a genuinely new book.
          const existing = await oldestLiveJob(takehomeIdentity);
          if (existing) return duplicateResponse(existing.id, existing.status);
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
    }
    if (jobKind === "takehome" && catalog && !isTakehomeFriendly(catalog)) {
      return NextResponse.json(
        {
          error:
            "This narrator isn't suited for full audiobooks. Use a stock narrator or a cloned voice.",
        },
        { status: 400 }
      );
    }

    let jobId: string = randomUUID();
    const ttsOptions = JSON.stringify({
      ...(parsed.ttsOptions || {}),
      model: resolvedModel,
      ...(catalog?.stylePrompt ? { stylePrompt: catalog.stylePrompt } : {}),
      ...(catalog?.locale ? { locale: catalog.locale } : {}),
    });

    // Accent variants share a `providerVoiceId`, so the key includes the
    // catalog id. A live book is returned as-is. The key insert is one
    // statement, so two overlapping creates cannot both win.
    let takehomeKey: string | null = null;
    if (jobKind === "takehome") {
      let opened: Awaited<ReturnType<typeof beginTakehomeCreate>>;
      try {
        opened = await beginTakehomeCreate({ ...takehomeIdentity, jobId });
      } catch (err) {
        if (err instanceof TakehomeCreateBusyError) {
          return NextResponse.json({ error: err.message }, { status: 409 });
        }
        throw err;
      }
      if (opened.action === "use") {
        return duplicateResponse(opened.jobId, opened.status);
      }
      jobId = opened.jobId;
      takehomeKey = opened.idemKey;
    }

    // A book whose file is still being read is inserted as `waiting`.
    // The VM drain claims it once the upload is ready or failed.
    const initialStatus =
      jobKind === "takehome" && extract !== "ready" ? "waiting" : "queued";

    try {
      const insert = {
        sql: `INSERT INTO jobs (
           id, user_id, book_title, voice_name, status, progress,
           pdf_storage_path,
           generation_mode, job_kind, tts_provider, provider_voice_id,
           catalog_voice_id, tts_options, char_count, parent_job_id,
           price_estimate_eur, stream_max_chars, stream_cursor, stream_chars_used,
           next_section_index
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          jobId,
          session.userId,
          parsed.bookTitle,
          voiceName,
          initialStatus,
          0,
          parsed.pdfStoragePath,
          "stock",
          jobKind,
          ttsProvider,
          providerVoiceId,
          catalogVoiceId,
          ttsOptions,
          charCount,
          parsed.parentJobId ?? null,
          price.suggestedPriceEur,
          streamMaxChars(),
          0,
          0,
          0,
        ] as (string | number | null)[],
      };
      if (takehomeKey) {
        await executeBatch([
          insert,
          {
            sql: `UPDATE takehome_create_keys
                  SET committed = 1, reserved_until = 0
                  WHERE idem_key = ? AND job_id = ? AND committed = 0`,
            args: [takehomeKey, jobId],
          },
        ]);
      } else {
        await execute(insert.sql, insert.args);
      }
    } catch (err) {
      if (takehomeKey) await abortTakehomeCreate(takehomeKey, jobId);
      throw err;
    }

    // Generation is *enqueued*, never run here. The VM worker picks take-homes up.
    if (jobKind === "takehome") {
      const wake = () =>
        enqueueTakehomeAdvance(jobId).catch((err) => {
          console.error(`[jobs] take-home wake failed for ${jobId}`, err);
        });
      try {
        // Start the worker wake after the insert commits, and do not hold
        // the HTTP response for that POST. The drain still picks up a
        // queued row if the wake is dropped.
        after(wake);
      } catch {
        void wake();
      }
      // A cold L4 can take minutes to leave Modal's queue. Start that wait
      // when the book is created so it overlaps extract, instead of starting
      // at section 0.
      if (catalogVoiceId && isKokoroCpuVoiceId(catalogVoiceId)) {
        const userId = session.userId;
        const warmGpu = () =>
          dispatchKokoroPrewarm(userId).catch((err) => {
            console.warn(
              `[jobs] kokoro warm failed for ${jobId}`,
              err instanceof Error ? err.message : err
            );
          });
        try {
          after(warmGpu);
        } catch {
          void warmGpu();
        }
      }
      // The reference cut is about half a minute of CPU. Start it when the
      // book is created so it overlaps extract and the queue, instead of
      // sitting in front of section 0 when the script is split. The worker
      // returns 202 and builds in the background; `after` keeps that POST
      // alive after this response.
      if (catalogVoiceId && isFishCloneCatalogId(catalogVoiceId)) {
        const userId = session.userId;
        const voiceId = catalogVoiceId;
        const prepare = () =>
          prepareCloneReferenceForUse({
            userId,
            catalogVoiceId: voiceId,
            inline: false,
          }).catch(() => false);
        try {
          after(prepare);
        } catch {
          void prepare();
        }
      }
    }

    return NextResponse.json({
      jobId,
      status: initialStatus,
      progress: 0,
      mode: "stock",
      jobKind,
      priceEstimate: price,
      message:
        jobKind === "stream"
          ? "Stream session ready — open /api/jobs/{id}/stream to listen"
          : "Take-home job queued — generation starts shortly",
      streamUrl: jobKind === "stream" ? `/api/jobs/${jobId}/stream` : undefined,
    });
  } catch (error) {
    return handleApiError(error);
  }
}

function deferLeaseSweep(): void {
  const run = () =>
    nudgeStaleTakehomeJobs(1).catch((err) => {
      console.error("[jobs] lease sweep failed:", err);
    });
  try {
    // `after` keeps the sweep alive after the JSON is sent. It does not
    // delay that response. Returning the promise is what stops a frozen
    // isolate from dropping the write.
    after(run);
  } catch {
    // The handler is invoked outside a Next request scope in unit tests.
    void run();
  }
}

export async function GET(request: NextRequest) {
  try {
    await ensureTtsJobColumns();

    const { searchParams } = new URL(request.url);
    const { page, limit } = paginationSchema.parse({
      page: searchParams.get("page") || "1",
      limit: searchParams.get("limit") || "20",
    });

    // A first-time visitor has no library yet; an empty list is a friendlier
    // (and equally safe) answer than 401.
    const userId = await resolveSessionUserId(request);
    if (!userId) {
      return NextResponse.json({
        jobs: [],
        pagination: { page, limit, total: 0, totalPages: 0 },
      });
    }

    const offset = (page - 1) * limit;
    const folderParam = searchParams.get("folderId");
    let scope: JobListScope = { kind: "all" };
    if (folderParam === JOB_LIST_UNFILED) {
      scope = { kind: "unfiled" };
    } else if (folderParam) {
      const folderId = z.string().uuid().safeParse(folderParam);
      if (!folderId.success) {
        throw new AppError("INVALID_FOLDER", "That folder isn't available.", 400);
      }
      const owned = await queryOne<{ id: string }>(
        `SELECT id FROM library_folders WHERE id = ? AND user_id = ?`,
        [folderId.data, userId]
      );
      if (!owned) throw new NotFoundError("Folder not found");
      scope = { kind: "folder", folderId: folderId.data };
    }

    const where = jobListWhere(scope);
    const countResult = await queryOne<{ count: number }>(
      jobListCountSql(scope),
      [userId, ...where.extraArgs]
    );
    const count = countResult?.count ?? 0;

    const jobs = await query<Record<string, unknown>>(
      jobListSelectSql(scope),
      [userId, ...where.extraArgs, limit, offset]
    );

    // Cheap lease sweep so a crashed worker's job is queued again. This only
    // synthesizes when TTS_POLL_NUDGE_BUDGET_MS is non-zero (see process-job).
    // One job per list poll — keeps Hobby under the 60s function timeout.
    // The rows above were already read; awaiting the sweep held the library
    // on a write that does not change this response. It still runs after
    // the JSON is sent, and the next poll sees the requeued status.
    // Failed and cancelled rows are finished. Sweeping them on every library
    // read rewrote leases for books that will not run. The same 30s throttle
    // as a player poll keeps a long list from writing on each visit.
    const sweepable = jobs.some(
      (j) =>
        j.job_kind === "takehome" &&
        (j.status === "queued" ||
          j.status === "waiting" ||
          j.status === "processing")
    );
    if (sweepable && pollSweepDue()) deferLeaseSweep();

    let resumes = new Map<string, PlaybackPosition>();
    try {
      resumes = await listPlaybackPositions(
        userId,
        jobs.map((job) => String(job.id))
      );
    } catch (error) {
      console.error("resume positions unavailable:", error);
    }
    return NextResponse.json({
      jobs: await Promise.all(
        jobs.map(async (job) => ({
          ...(await withDirectDownloadUrl(serializeJob(job), job)),
          ...resumeFields(resumes.get(String(job.id)) ?? null),
        }))
      ),
      pagination: {
        page,
        limit,
        total: count,
        totalPages: Math.ceil(count / limit),
      },
    });
  } catch (error) {
    return handleApiError(error);
  }
}
