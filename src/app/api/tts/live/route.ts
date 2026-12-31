/**
 * Fish Audio live HTTP stream proxy.
 *
 * Pipes chunked MP3 from Fish `POST /v1/tts` so the browser can progressive-play
 * a preview (or short sample) without waiting for the full clip. Prefer this
 * over `/api/tts/preview` for Fish / clone voices.
 *
 * WebSocket `/api/tts/live` is not used here — that protocol is for token-by-token
 * LLM text. Preview and listen already have the full string.
 *
 * A saved clone's one-line preview is never synthesized here. A stored take is
 * replayed. A local `omni:` id with no bake plays the stored sample. A leftover
 * Fish id with nothing stored is `202`. `GET /api/tts/clones/[id]/preview` is
 * what the picker asks for. Both routes derive the text and speed through
 * `clone-preview.ts`, so the storage key always matches.
 */

import { NextRequest, NextResponse } from "next/server";
import { getCatalogVoice } from "@/lib/tts/catalog";
import {
  FishRateLimitError,
  isFishConfigured,
  isFishLiveVoice,
  startFishHttpStream,
} from "@/lib/tts/providers/fish";
import { ProviderSlotBusyError } from "@/lib/tts/provider-slots";
import {
  clientIp,
  createRateLimiter,
  rateLimitIdentity,
} from "@/lib/rate-limit";
import { isHdVoice } from "@/lib/tts/premium";
import { userFriendlyError } from "@/lib/errors-ui";
import { PREVIEW_TEXT } from "@/lib/tts/preview-text";
import { heartReady } from "@/lib/tts/heart-voice";
import { arthurReady } from "@/lib/tts/arthur-voice";
import { coercePlainCatalogVoiceId } from "@/lib/tts/standard-voice";
import {
  deliveryUserInputFromUnknown,
  type DeliveryUserInput,
} from "@/lib/tts/delivery-settings";
import { resolveSessionUserId } from "@/lib/auth/session";
import { cloneRowIdFromCatalogId, isFishCloneCatalogId, isLocalCloneVoiceId } from "@/lib/tts/fish-clone";
import { getClonedVoiceForUser } from "@/lib/turso/cloned-voices";
import {
  clonePreviewStatusHeaders,
  findStoredClonePreview,
  isStorablePreview,
  MAX_PREVIEW_CHARS,
  noteStoredClonePreview,
  planClonePreview,
  previewAudioOrNotModified,
  respondCloneSamplePreview,
} from "@/lib/tts/clone-preview";
import { z } from "zod";

export const runtime = "nodejs";
/** A stored clone clip is private. Do not freeze this route. */
export const dynamic = "force-dynamic";
/** Streaming preview — stay under Hobby limits; Fish emits early chunks. */
export const maxDuration = 60;

const liveRateLimit = createRateLimiter("tts-live", 20, 60_000, { onError: "closed" });

const liveTtsOptionsSchema = z
  .object({
    pauseStyle: z.enum(["auto", "sparse", "normal"]).optional(),
    normalizeTitles: z.union([z.literal("auto"), z.boolean()]).optional(),
    deliveryPrefix: z.union([z.literal("auto"), z.boolean()]).optional(),
  })
  .optional();

const bodySchema = z.object({
  catalogVoiceId: z.string().min(1).max(200),
  /** Optional sample text; defaults to the shared preview line. */
  text: z.string().min(1).max(MAX_PREVIEW_CHARS).optional(),
  ttsOptions: liveTtsOptionsSchema,
});

type LiveInput = {
  catalogVoiceId: string;
  text: string;
  ttsOptions: DeliveryUserInput;
};

function parseAutoBool(raw: string | null): boolean | "auto" | undefined {
  if (raw == null || raw === "") return undefined;
  if (raw === "auto") return "auto";
  if (raw === "true" || raw === "1" || raw === "on") return true;
  if (raw === "false" || raw === "0" || raw === "off") return false;
  return undefined;
}

function ttsOptionsFromSearchParams(
  searchParams: URLSearchParams
): DeliveryUserInput {
  return deliveryUserInputFromUnknown({
    pauseStyle: searchParams.get("pauseStyle") || undefined,
    normalizeTitles: parseAutoBool(searchParams.get("normalizeTitles")),
    deliveryPrefix: parseAutoBool(searchParams.get("deliveryPrefix")),
  });
}

async function parseLiveInput(
  request: NextRequest
): Promise<LiveInput | NextResponse> {
  if (request.method === "GET") {
    const { searchParams } = new URL(request.url);
    const catalogVoiceId = searchParams.get("catalogVoiceId");
    if (!catalogVoiceId) {
      return NextResponse.json(
        { error: "Choose a voice." },
        { status: 400 }
      );
    }
    const textParam = searchParams.get("text") || undefined;
    if (textParam && textParam.length > MAX_PREVIEW_CHARS) {
      return NextResponse.json(
        { error: `Live samples are limited to ${MAX_PREVIEW_CHARS} characters.` },
        { status: 400 }
      );
    }
    return {
      catalogVoiceId,
      text: (textParam?.trim() || PREVIEW_TEXT).slice(0, MAX_PREVIEW_CHARS),
      ttsOptions: ttsOptionsFromSearchParams(searchParams),
    };
  }

  const raw = await request.json().catch(() => ({}));
  const parsed = bodySchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Choose a voice." },
      { status: 400 }
    );
  }
  return {
    catalogVoiceId: parsed.data.catalogVoiceId,
    text: (parsed.data.text?.trim() || PREVIEW_TEXT).slice(0, MAX_PREVIEW_CHARS),
    ttsOptions: deliveryUserInputFromUnknown(parsed.data.ttsOptions),
  };
}

async function handleLive(request: NextRequest): Promise<NextResponse | Response> {
  try {
    const userId = await resolveSessionUserId(request);
    const ip = clientIp(request);
    if (
      !(await liveRateLimit(
        await rateLimitIdentity({ userId, ip })
      ))
    ) {
      return NextResponse.json(
        { error: "Wait a minute." },
        { status: 429 }
      );
    }

    const input = await parseLiveInput(request);
    if (input instanceof NextResponse) return input;

    // A stale Echomancer Andrew id is Drew before lookup, so this route
    // never binds a new request to the unlisted Paradee row.
    const catalog = await getCatalogVoice(
      coercePlainCatalogVoiceId(input.catalogVoiceId, {
        heart: heartReady(),
        arthur: arthurReady(),
      }),
      { userId }
    );
    if (!catalog) {
      return NextResponse.json(
        { error: "That voice isn't available." },
        { status: 404 }
      );
    }

    // Clone one-liners are stored MP3s. They do not need FISH_API_KEY.
    // Leftover Fish catalog voices still require the key.
    if (
      !isFishCloneCatalogId(catalog.id) &&
      !isFishLiveVoice({
        provider: catalog.provider,
        model: catalog.model,
        catalogVoiceId: catalog.id,
        tags: catalog.tags,
      })
    ) {
      return NextResponse.json(
        {
          error:
            "This sample isn't available for this narrator.",
        },
        { status: 400 }
      );
    }

    if (catalog.provider !== "fish" && isHdVoice(catalog)) {
      return NextResponse.json(
        { error: "HD voices are a premium feature. Use a standard narrator." },
        { status: 403 }
      );
    }

    const abort = new AbortController();
    request.signal.addEventListener("abort", () => abort.abort());

    const plan = planClonePreview({
      catalogVoiceId: catalog.id,
      text: input.text,
      model: catalog.model,
      ttsOptions: input.ttsOptions,
    });

    // A saved clone's preview line is served from storage when one exists.
    // `catalog` came from the user-scoped lookup above, so this only ever
    // reaches the caller's own clone. Custom sample text stays live.
    const isClonePreview =
      isStorablePreview(input.text) && isFishCloneCatalogId(catalog.id);
    if (isClonePreview) {
      // Any saved take answers: a leftover Fish bake, the legacy Fish 2.1
      // object, or an older s2-pro file. A local-id clone with no cached
      // bake plays its stored sample. This stream never starts Fish or a GPU.
      const stored = await findStoredClonePreview(catalog, plan, input.text);
      if (stored) {
        await noteStoredClonePreview(catalog.id, stored.path);
        return previewAudioOrNotModified(request, stored.audio, "stored", stored.path);
      }
      if (isLocalCloneVoiceId(catalog.providerVoiceId) && userId) {
        const rowId = cloneRowIdFromCatalogId(catalog.id);
        const row = rowId ? await getClonedVoiceForUser(userId, rowId) : null;
        const sample = await respondCloneSamplePreview(row?.sample_storage_path);
        if (sample) return sample;
      }
      return NextResponse.json(
        { error: "Preparing preview", code: "PREVIEW_PREPARING" },
        { status: 202, headers: clonePreviewStatusHeaders() }
      );
    }

    if (!isFishConfigured()) {
      return NextResponse.json(
        {
          error:
            "This sample isn't available. Try again.",
        },
        { status: 503 }
      );
    }

    const { response: fishRes, endLive } = await startFishHttpStream(
      {
        text: plan.script,
        voiceId: catalog.providerVoiceId,
        catalogVoiceId: catalog.id,
        language: catalog.locale,
        model: catalog.model,
        speed: plan.speed,
        signal: abort.signal,
      },
      { latency: "balanced" }
    );

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          if (!fishRes.body) {
            const buf = Buffer.from(await fishRes.arrayBuffer());
            if (buf.length) controller.enqueue(new Uint8Array(buf));
            controller.close();
            return;
          }
          const reader = fishRes.body.getReader();
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (abort.signal.aborted) break;
              if (value?.length) controller.enqueue(value);
            }
            controller.close();
          } finally {
            reader.releaseLock();
          }
        } catch (err) {
          console.error("[tts/live] stream error:", err);
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        } finally {
          await endLive();
        }
      },
      cancel() {
        abort.abort();
        void endLive();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "audio/mpeg",
        "Cache-Control": "no-store",
        "X-Accel-Buffering": "no",
        "X-Echomancer-Stream": "fish-http",
      },
    });
  } catch (error) {
    if (error instanceof ProviderSlotBusyError) {
      return NextResponse.json(
        {
          error: "That voice is busy right now. Nothing else was substituted.",
          code: "PREVIEW_CAPACITY",
        },
        { status: 503 }
      );
    }
    console.error("[tts/live] error:", error);
    const raw = error instanceof Error ? error.message : "Preview failed";
    const status =
      error instanceof FishRateLimitError
        ? 429
        : error instanceof Error && /Fish TTS 4\d\d/.test(error.message)
          ? 502
          : 500;
    return NextResponse.json(
      { error: userFriendlyError(raw) },
      { status }
    );
  }
}

export async function GET(request: NextRequest) {
  return handleLive(request);
}

export async function POST(request: NextRequest) {
  return handleLive(request);
}
