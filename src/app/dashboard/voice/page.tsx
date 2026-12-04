"use client";

import {
  Loader2,
  ArrowLeft,
  Play,
  Square,
  Trash2,
  Check,
  Pencil,
  X,
} from "lucide-react";
import { useState, useEffect, useLayoutEffect, useRef, useMemo } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { userFriendlyError } from "@/lib/errors-ui";
import {
  cloneNameDraftFromFile,
  cloneNameOrFallback,
  cloneTitleFromDraft,
} from "@/lib/clone-name";
import {
  bookTitleFromFileName,
  UNTITLED_BOOK_TITLE,
} from "@/lib/book-title";
import {
  CloneQualityRiskError,
  completeCloneUpload,
  updateCloneVoice,
  uploadCloneVoice,
  type CloneQualityRisk,
  uploadIdFromStoragePath,
  type UploadedCloneVoice,
  type UploadChapter,
} from "@/lib/upload-client";
import { startStockBook } from "@/lib/stock-job-create";
import { useUploadExtractStatus } from "@/lib/use-upload-extract-status";
import { DEFAULT_CLONE_ACCENT } from "@/lib/tts/clone-accent";
import {
  looksLikeVideoCloneSample,
  SUPPORTED_CLONE_SAMPLE_ACCEPT,
} from "@/lib/clone-sample-formats";
import {
  describePickReadError,
  isFileReadError,
  reportPickError,
  SAMPLE_PREP_FAILED_MESSAGE,
  validateCloneSamplePick,
  VIDEO_AUDIO_DECODE_FAILED_MESSAGE,
} from "@/lib/file-pick";
import { toast } from "sonner";
import { PREVIEW_TEXT, sniffPreviewMime } from "@/lib/tts/preview-text";
import { PreviewAudioController } from "@/lib/preview-audio";
import {
  withNarratorRecommendation,
  type NarratorRecommendation,
} from "@/lib/tts/narrator-suggestion";
import {
  cancelBrowserSpeech,
  speakPreviewForStockVoice,
} from "@/lib/tts/browser-speech";
import {
  isEdgeStockVoice,
  SLIM_STOCK_VOICE_IDS,
} from "@/lib/tts/standard-voice";
import {
  capacityWarmForVoiceSelect,
  requestCapacityWarm,
  requestOmniVoicePageWarm,
  requestOmniVoicePrewarm,
} from "@/lib/capacity/client";
import { useViewerIdentity } from "@/components/viewer-identity";
import { stockPreviewUrl } from "@/lib/tts/stock-preview";
import {
  classifyClonePreviewRead,
  CLONE_PREVIEW_POLL_MS,
  clonePreparingAfterTokenCheck,
  clonePreviewButtonState,
  clonePreviewUiAfterRead,
  clonePreviewUiOnPlay,
  PREVIEW_PREPARING_LABEL,
  PREVIEW_RETRY_LABEL,
  previewControlLabel,
  type ClonePreviewButtonState,
} from "@/lib/tts/clone-preview-phase";
import {
  clonePreviewPollUrl,
  clonePreviewProbeUrl,
} from "@/lib/tts/clone-preview-url";
import {
  currentClonePreviewPreloadMode,
  planClonePreviewPreload,
} from "@/lib/tts/clone-preview-preload";
import { rowIsPressed, voiceIdAfterRowAction } from "@/lib/voice-row-selection";
import { cloneUploadLead } from "@/lib/youtube/clone-upload-copy";
import {
  clearStockVoicePick,
  listedCatalogVoiceId,
  readStockVoicePick,
  rememberedCloneOnRestore,
  writeStockVoicePick,
} from "@/lib/stock-voice-pick";
import { isCuratedFishStockVoice } from "@/lib/tts/curated-fish-stock";
import { WaitMark } from "@/components/wait-mark";
import { UX, VOICE_PATH, WAIT } from "@/lib/ux-copy";
import { CREATE_HREF, PREFETCH_SCREEN } from "@/lib/nav/routes";
import { useClientSearchParams } from "@/lib/nav/client-search";
import {
  SCREEN_VOICES,
  invalidateScreen,
  loadScreen,
  onScreenCacheReset,
  peekScreen,
  replaceScreenValue,
} from "@/lib/nav/screen-cache";
import { CloneQualityRiskNotice } from "@/components/clone-quality-risk";
import { YOUTUBE_COPY } from "@/lib/youtube/messages";
import { duplicateCloneDateLabel } from "@/lib/clone-list-label";
import { voiceIdAfterPathChange } from "@/lib/voice-path-selection";
import {
  isPersistableStandardVoiceId,
  isUserCloneVoice,
  parseVoicePath,
  selectionOnStandardPath,
  stockCardAudition,
  voicesForMainList,
  voicesForPath,
  withVoicePathParam,
  type VoicePath,
} from "@/lib/voice-path";
import { resolveVoiceContinue } from "@/lib/voice-continue";
import {
  DEFAULT_DELIVERY_PREF,
  deliveryPrefToTtsOptions,
  loadDeliveryPref,
  type DeliveryPref,
} from "@/app/dashboard/narration-delivery-controls";
import {
  CLONE_SAMPLE_QUALITY_COPY,
  type CloneSampleQualityReport,
} from "@/lib/tts/clone-sample-quality";
import { prepareCloneSampleFile } from "@/lib/tts/clone-sample-quality-browser";

const YoutubeClipPicker = dynamic(
  () =>
    import("@/components/youtube-clip-picker").then((mod) => mod.YoutubeClipPicker),
  {
    ssr: false,
    loading: () => (
      <div className="h-16" aria-busy="true">
        <span className="sr-only">Loading</span>
      </div>
    ),
  }
);

type VoicesPayload = {
  voices?: CatalogVoice[];
  fishCloneConfigured?: boolean;
};

type AccentId = "american" | "british" | "australian" | "irish" | "other";
type VibeId = "calm" | "warm" | "upbeat" | "smooth" | "dramatic" | "clear";

/** Narrator suggestions are a nicety: a slow poll that gives up after two minutes. */
const NARRATOR_POLL_MS = 10_000;
const NARRATOR_POLL_GIVE_UP_MS = 2 * 60_000;

interface CatalogVoice {
  id: string;
  provider?: string;
  providerVoiceId?: string;
  displayName: string;
  friendlyName?: string;
  personaLabel?: string;
  accent?: AccentId;
  vibe?: VibeId;
  language: string;
  locale: string;
  gender: string;
  style: string;
  tags: string[];
  model: string;
  latencyClass: string;
  listenRecommended?: boolean;
  createdAt?: number | null;
  /** Set when this clone already has a stored preview. Played like a stock sample. */
  previewUrl?: string;
}

function voiceTitle(v: CatalogVoice): string {
  return v.friendlyName || v.displayName;
}

function isClonedVoice(v: CatalogVoice): boolean {
  return isUserCloneVoice(v);
}

function catalogVoiceFromClone(clone: UploadedCloneVoice): CatalogVoice {
  const name = cloneNameOrFallback(clone.displayName);
  return {
    id: clone.catalogVoiceId,
    provider: "fish",
    displayName: name,
    friendlyName: name,
    accent: DEFAULT_CLONE_ACCENT,
    language: "en",
    locale: "en",
    gender: "",
    style: "",
    tags: ["cloned"],
    model: "",
    latencyClass: "",
  };
}

/** The back-link label. The shared helper already removes a file name's junk. */
function bookLinkLabel(name: string): string {
  const stripped = bookTitleFromFileName(name);
  if (stripped === UNTITLED_BOOK_TITLE) return "Book";
  return stripped;
}

/** Fish HTTP chunked preview — progressive MP3, no wait-for-full-clip. */
function ChapterList({
  chapters,
  depth = 0,
}: {
  chapters: UploadChapter[];
  depth?: number;
}) {
  return (
    <ul
      className={
        depth === 0
          ? "mx-auto max-h-64 max-w-sm space-y-2 overflow-y-auto"
          : "mt-1 space-y-1"
      }
    >
      {chapters.map((chapter) => (
        <li
          key={`${depth}-${chapter.index}-${chapter.charStart}`}
          className="text-sm text-muted-foreground"
          style={depth > 0 ? { paddingLeft: "0.75rem" } : undefined}
        >
          <span className="block truncate">{chapter.title}</span>
          {chapter.subtitle ? (
            <span className="block truncate text-xs text-muted-foreground/80">
              {chapter.subtitle}
            </span>
          ) : null}
          {chapter.children && chapter.children.length > 0 ? (
            <ChapterList chapters={chapter.children} depth={depth + 1} />
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function usesFishLivePreview(v: CatalogVoice, fishConfigured: boolean | null): boolean {
  if (!fishConfigured) return false;
  if (isCuratedFishStockVoice(v)) return true;
  if (isClonedVoice(v)) return true;
  if (v.model.toLowerCase().includes("fish-audio")) return true;
  return v.tags.some((t) => t.toLowerCase() === "fish-audio");
}

function previewGlyph(state: ClonePreviewButtonState) {
  if (state === "preparing") {
    return (
      <span
        className="inline-flex items-center gap-1.5 font-sans text-xs"
        role="status"
      >
        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
        <span>{PREVIEW_PREPARING_LABEL}</span>
      </span>
    );
  }
  if (state === "loading") {
    return <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />;
  }
  if (state === "failed") {
    return (
      <span className="inline-flex items-center font-sans text-xs">
        {PREVIEW_RETRY_LABEL}
      </span>
    );
  }
  if (state === "playing") return <Square className="h-3.5 w-3.5" />;
  return <Play className="h-3.5 w-3.5" />;
}

async function previewFailure(
  response: Response
): Promise<{ code: string | null; retryAfterMs: number }> {
  try {
    const data = (await response.json()) as { code?: unknown; retryAfterMs?: unknown };
    return {
      code: typeof data.code === "string" ? data.code : null,
      retryAfterMs:
        typeof data.retryAfterMs === "number" && data.retryAfterMs > 0
          ? data.retryAfterMs
          : 0,
    };
  } catch {
    return { code: null, retryAfterMs: 0 };
  }
}

export default function VoiceSelectionPage() {
  const router = useRouter();
  const identity = useViewerIdentity();
  const searchParams = useClientSearchParams();
  const pdfPath = searchParams.get("pdfPath") || "";
  const pdfName = searchParams.get("pdfName") || "";
  const charCount = Number(searchParams.get("charCount") || "0");
  const uploadId =
    searchParams.get("uploadId") || uploadIdFromStoragePath(pdfPath) || "";

  const cachedVoices = peekScreen<VoicesPayload>(SCREEN_VOICES);
  const [allVoices, setAllVoices] = useState<CatalogVoice[]>(
    cachedVoices?.voices ?? []
  );
  const [loading, setLoading] = useState(!cachedVoices);
  const [voicesLoadError, setVoicesLoadError] = useState(false);
  const [selectedVoiceId, setSelectedVoiceId] = useState<string | null>(null);
  const [pinnedVoiceId, setPinnedVoiceId] = useState<string | null>(null);
  /** After a clone, show only that voice until they ask for the rest. */
  const [soloVoiceId, setSoloVoiceId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const renameCancelRef = useRef(false);
  const [creating, setCreating] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [fishCloneConfigured, setFishCloneConfigured] = useState<boolean | null>(
    typeof cachedVoices?.fishCloneConfigured === "boolean"
      ? cachedVoices.fishCloneConfigured
      : null
  );
  const [previewingId, setPreviewingId] = useState<string | null>(null);
  const [previewPreparingId, setPreviewPreparingId] = useState<string | null>(null);
  const [previewFailedId, setPreviewFailedId] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState<string | null>(null);
  const previewTokenRef = useRef(0);
  const previewOwnerRef = useRef(0);
  /** Earliest time Retry may ask for another Fish bake, per clone. */
  const previewRetryAtRef = useRef(new Map<string, number>());
  const [previewCooldownUntil, setPreviewCooldownUntil] = useState<number>(0);
  const [cooldownTick, setCooldownTick] = useState(0);
  const [deliveryPref, setDeliveryPref] = useState<DeliveryPref>(
    DEFAULT_DELIVERY_PREF
  );
  const [cloneFile, setCloneFile] = useState<File | null>(null);
  const [cloneNameDraft, setCloneNameDraft] = useState("");
  const [cloneQuality, setCloneQuality] = useState<CloneSampleQualityReport | null>(
    null
  );
  const [cloneQualityChecking, setCloneQualityChecking] = useState(false);
  /** Worker gate said "may not clone well"; the sample is already uploaded. */
  const [cloneRisk, setCloneRisk] = useState<{
    uploadId: string;
    risk: CloneQualityRisk;
    startBook: boolean;
  } | null>(null);
  const [cloning, setCloning] = useState(false);
  const [cloneUploadPct, setCloneUploadPct] = useState<number | null>(null);
  const [deletingCloneId, setDeletingCloneId] = useState<string | null>(null);
  const [voicesReloadToken, setVoicesReloadToken] = useState(0);
  // The single upload-status poller. Extraction runs in the background; the
  // voice list and previews never wait on it, and neither does Make audiobook.
  const {
    status: extractStatus,
    chars: extractChars,
    error: extractError,
    chapters,
  } = useUploadExtractStatus(uploadId || null, { charCount });
  const [narrator, setNarrator] = useState<NarratorRecommendation | null>(null);
  const [narratorSettled, setNarratorSettled] = useState(!uploadId);
  const [narratorPending, setNarratorPending] = useState(false);
  const previewAudioRef = useRef<PreviewAudioController | null>(null);
  const browserSpeechActiveRef = useRef(false);
  const previewCacheRef = useRef<Map<string, { url: string; mime: string }>>(
    new Map()
  );
  const cloneFileRef = useRef<HTMLInputElement | null>(null);
  const continueLockRef = useRef(false);
  const narratorTouchedRef = useRef(false);
  const stockPickRef = useRef<ReturnType<typeof readStockVoicePick>>(null);

  // One audio element at a time, and a pause we caused is never an error.
  const getPreviewAudio = (): PreviewAudioController => {
    if (!previewAudioRef.current) {
      previewAudioRef.current = new PreviewAudioController(() => new Audio());
    }
    return previewAudioRef.current;
  };

  useLayoutEffect(() => {
    const pick = readStockVoicePick();
    if (!pick) return;
    if (pick.catalogVoiceId.startsWith("clone:")) {
      stockPickRef.current = pick;
      narratorTouchedRef.current = true;
      return;
    }
    if (!isPersistableStandardVoiceId(pick.catalogVoiceId)) return;
    stockPickRef.current = pick;
    narratorTouchedRef.current = true;
    setSelectedVoiceId(pick.catalogVoiceId);
  }, []);

  useEffect(() => {
    setDeliveryPref(loadDeliveryPref());
  }, []);

  useEffect(() => {
    if (!identity?.signedIn) return;
    const pick = readStockVoicePick();
    if (!pick?.catalogVoiceId.startsWith("clone:")) return;
    requestOmniVoicePageWarm(pick.catalogVoiceId, true);
  }, [identity?.signedIn]);

  useEffect(() => {
    if (!uploadId || extractStatus === "failed") {
      setNarratorSettled(true);
      return;
    }
    // The query string is empty on the server render. Once the upload id
    // arrives, this pass is still open so the waiting line can show.
    if (extractStatus !== "ready") {
      setNarratorSettled(false);
      return;
    }
    let cancelled = false;
    let timer = 0;
    let stopTimer = 0;
    let inFlight = false;
    // A suggestion is a nicety here: poll on a slow timer, give up after two
    // minutes, skip ticks in a hidden tab, and pick the wait back up when the
    // listener returns.
    const stop = () => {
      window.clearTimeout(timer);
      window.clearTimeout(stopTimer);
    };
    const finish = () => {
      stop();
      if (!cancelled) {
        setNarratorPending(false);
        setNarratorSettled(true);
      }
    };
    const pull = () => {
      if (cancelled || inFlight) return;
      if (document.visibilityState === "hidden") {
        timer = window.setTimeout(pull, NARRATOR_POLL_MS);
        return;
      }
      inFlight = true;
      void fetch(`/api/pdf/upload/${uploadId}/narrator`)
        .then(async (res) => {
          if (cancelled) return;
          if (!res.ok) {
            stop();
            setNarratorSettled(true);
            return;
          }
          const data = (await res.json()) as {
            narrator?: NarratorRecommendation | null;
            pending?: boolean;
          };
          if (data.narrator?.catalogVoiceId) setNarrator(data.narrator);
          const pending = data.pending === true && !data.narrator?.catalogVoiceId;
          setNarratorPending(pending);
          if (!pending) {
            finish();
            return;
          }
          timer = window.setTimeout(pull, NARRATOR_POLL_MS);
        })
        .catch(() => {
          if (!cancelled) setNarratorSettled(true);
        })
        .finally(() => {
          inFlight = false;
        });
    };
    const onVisible = () => {
      if (cancelled || document.visibilityState === "hidden") return;
      window.clearTimeout(timer);
      pull();
    };
    pull();
    stopTimer = window.setTimeout(finish, NARRATOR_POLL_GIVE_UP_MS);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      stop();
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [uploadId, extractStatus]);

  useEffect(() => {
    if (previewCooldownUntil <= Date.now()) return;
    const id = setInterval(() => setCooldownTick((t) => t + 1), 1000);
    return () => clearInterval(id);
  }, [previewCooldownUntil]);

  useEffect(() => {
    const cache = previewCacheRef.current;
    return () => {
      for (const entry of cache.values()) URL.revokeObjectURL(entry.url);
      cache.clear();
    };
  }, []);

  useEffect(() => {
    const warmed: HTMLAudioElement[] = [];
    let cancelled = false;
    const start = () => {
      if (cancelled) return;
      for (const id of [...SLIM_STOCK_VOICE_IDS, "sowell"]) {
        const url = stockPreviewUrl(id);
        if (!url) continue;
        const audio = new Audio();
        audio.preload = "auto";
        audio.src = url;
        warmed.push(audio);
      }
    };
    // After the screen's own fetch. Preloading every sample on mount
    // competed with the next navigation.
    const idleId = window.requestIdleCallback
      ? window.requestIdleCallback(start, { timeout: 2000 })
      : null;
    const timerId = idleId == null ? window.setTimeout(start, 200) : null;
    return () => {
      cancelled = true;
      if (idleId != null) window.cancelIdleCallback(idleId);
      if (timerId != null) window.clearTimeout(timerId);
      for (const audio of warmed) audio.src = "";
    };
  }, []);

  const previewOnCooldown = Date.now() < previewCooldownUntil;
  void cooldownTick;

  useEffect(() => {
    return onScreenCacheReset(() => {
      setAllVoices([]);
      setLoading(true);
      setVoicesReloadToken((n) => n + 1);
    });
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (voicesReloadToken > 0) invalidateScreen(SCREEN_VOICES);
    if (!peekScreen(SCREEN_VOICES)) setLoading(true);
    loadScreen<VoicesPayload>(SCREEN_VOICES, "/api/tts/voices")
      .then((data) => {
        if (cancelled) return;
        setVoicesLoadError(false);
        setAllVoices(data.voices || []);
        setFishCloneConfigured(
          typeof data.fishCloneConfigured === "boolean"
            ? data.fishCloneConfigured
            : null
        );
      })
      .catch(() => {
        if (cancelled) return;
        setVoicesLoadError(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [voicesReloadToken]);

  // The clone tab is client state with the URL param kept in step: switching
  // it must not pay for a Next route navigation.
  const searchedPath = searchParams.get("path");
  const [pathParam, setPathParam] = useState<string | null>(searchedPath);
  // A real navigation (Back, or a link carrying ?path=) still wins. Comparing
  // the value keeps this from undoing a replaceState on the next render.
  const lastSearchedPathRef = useRef(searchedPath);
  useEffect(() => {
    if (lastSearchedPathRef.current === searchedPath) return;
    lastSearchedPathRef.current = searchedPath;
    setPathParam(searchedPath);
  }, [searchedPath]);
  const voicePath = parseVoicePath(pathParam);
  // No path opens the Standard pile. Clone stays an explicit choice.
  const activePath: VoicePath = voicePath === "clone" ? "clone" : "standard";
  const pathVoices = useMemo(
    () => voicesForPath(allVoices, activePath),
    [allVoices, activePath]
  );
  const stockVoices = useMemo(
    () => voicesForPath(allVoices, "standard"),
    [allVoices]
  );
  const cloneVoices = useMemo(
    () => voicesForPath(allVoices, "clone"),
    [allVoices]
  );
  const mainVoices = useMemo(
    () => voicesForMainList(allVoices),
    [allVoices]
  );
  const soloVoice = soloVoiceId
    ? (allVoices.find((voice) => voice.id === soloVoiceId) ?? null)
    : null;
  const selectableVoices = activePath === "clone" ? pathVoices : mainVoices;

  useEffect(() => {
    const plan = planClonePreviewPreload({
      voices: selectableVoices,
      selectedId: selectedVoiceId,
      mode: currentClonePreviewPreloadMode(),
    });
    if (plan.length === 0) return;
    const warmed: HTMLAudioElement[] = [];
    let cancelled = false;
    const start = () => {
      if (cancelled) return;
      for (const item of plan) {
        const audio = new Audio();
        audio.preload = item.preload;
        audio.src = item.url;
        warmed.push(audio);
      }
    };
    const idleId = window.requestIdleCallback
      ? window.requestIdleCallback(start, { timeout: 1500 })
      : null;
    const timerId = idleId == null ? window.setTimeout(start, 200) : null;
    return () => {
      cancelled = true;
      if (idleId != null) window.cancelIdleCallback(idleId);
      if (timerId != null) window.clearTimeout(timerId);
      for (const audio of warmed) audio.src = "";
    };
  }, [selectableVoices, selectedVoiceId]);
  const selectedVoice =
    selectableVoices.find((voice) => voice.id === selectedVoiceId) ?? null;
  const pendingSample =
    activePath === "clone" && fishCloneConfigured === true && cloneFile != null;

  useEffect(() => {
    if (pinnedVoiceId) {
      if (pathVoices.some((voice) => voice.id === pinnedVoiceId)) {
        if (selectedVoiceId !== pinnedVoiceId) setSelectedVoiceId(pinnedVoiceId);
        return;
      }
      // Catalog reload hasn't returned the new clone yet. Don't snap back
      // to whichever saved voice happens to be first.
      if (loading) return;
      setPinnedVoiceId(null);
      return;
    }
    if (loading || voicesLoadError) return;
    const cloneIds = cloneVoices.map((voice) => voice.id);
    const restored = rememberedCloneOnRestore({
      selectedId: selectedVoiceId,
      rememberedId: stockPickRef.current?.catalogVoiceId ?? null,
      cloneIds,
      loaded: !voicesLoadError,
      loadFailed: voicesLoadError,
    });
    if (restored.dropRemembered) {
      stockPickRef.current = null;
      clearStockVoicePick();
    }
    if (restored.clearTouched) narratorTouchedRef.current = false;
    const selectedId = restored.selectedId;
    if (activePath === "clone") {
      // Opening the clone list does not select the first clone.
      const next = voiceIdAfterPathChange({
        path: "clone",
        selectedId,
        pathIds: pathVoices.map((voice) => voice.id),
      });
      if (next !== selectedVoiceId) setSelectedVoiceId(next);
      return;
    }
    const next = selectionOnStandardPath({
      selectedId,
      stockIds: stockVoices.map((voice) => voice.id),
      cloneIds,
      explicitStockId: stockPickRef.current?.catalogVoiceId,
      suggestedId: narrator?.catalogVoiceId,
      narratorTouched: narratorTouchedRef.current,
    });
    if (next !== selectedVoiceId) setSelectedVoiceId(next);
  }, [
    pathVoices,
    stockVoices,
    cloneVoices,
    selectedVoiceId,
    pinnedVoiceId,
    loading,
    voicesLoadError,
    activePath,
    narrator,
  ]);

  const setVoicePath = (path: VoicePath | null) => {
    setPinnedVoiceId(null);
    const q = withVoicePathParam(
      new URLSearchParams(window.location.search),
      path
    );
    const qs = q.toString();
    window.history.replaceState(
      null,
      "",
      qs ? `/dashboard/voice?${qs}` : "/dashboard/voice"
    );
    setPathParam(q.get("path"));
  };

  const clearPendingSample = () => {
    setCloneRisk(null);
    setCloneFile(null);
    setCloneNameDraft("");
    setCloneQuality(null);
    setCloneQualityChecking(false);
    setCloneUploadPct(null);
    if (cloneFileRef.current) cloneFileRef.current.value = "";
  };

  const rememberVoice = (id: string) => {
    if (!isPersistableStandardVoiceId(id) && !id.startsWith("clone:")) return;
    narratorTouchedRef.current = true;
    const pick = {
      catalogVoiceId: id,
      delivery: "standard" as const,
    };
    stockPickRef.current = pick;
    writeStockVoicePick(pick);
  };

  const selectVoice = (id: string, opts?: { dismissSample?: boolean }) => {
    setPinnedVoiceId(null);
    setSelectedVoiceId(id);
    if (opts?.dismissSample) clearPendingSample();
    rememberVoice(id);
    const warm = capacityWarmForVoiceSelect(id);
    if (warm) requestCapacityWarm(warm);
    if (id.startsWith("clone:")) requestOmniVoicePrewarm(id, "action");
    if (activePath === "clone" && isPersistableStandardVoiceId(id)) {
      setVoicePath(null);
    }
  };

  const stopPreviewPlayback = () => {
    previewAudioRef.current?.stop();
    if (browserSpeechActiveRef.current) {
      cancelBrowserSpeech();
      browserSpeechActiveRef.current = false;
    }
    setPreviewingId(null);
    setPreviewLoading(null);
  };

  /**
   * Fish HTTP chunked preview URL for a voice.
   *
   * A clone's sample is a fixed one-liner, so it is requested without delivery
   * overrides: a stock preview keeps the person's preferences.
   */
  const livePreviewUrl = (voice: CatalogVoice): string => {
    const deliveryOpts = deliveryPrefToTtsOptions(deliveryPref);
    const liveParams = new URLSearchParams({
      catalogVoiceId: voice.id,
      _: String(Date.now()),
    });
    if (deliveryOpts.pauseStyle !== "auto") {
      liveParams.set("pauseStyle", deliveryOpts.pauseStyle);
    }
    if (deliveryOpts.normalizeTitles !== "auto") {
      liveParams.set(
        "normalizeTitles",
        deliveryOpts.normalizeTitles ? "true" : "false"
      );
    }
    if (deliveryOpts.deliveryPrefix !== "auto") {
      liveParams.set(
        "deliveryPrefix",
        deliveryOpts.deliveryPrefix ? "true" : "false"
      );
    }
    return `/api/tts/live?${liveParams.toString()}`;
  };

  const applyPreparing = (voiceId: string, token: number, show: boolean) => {
    // Read the token inside the update. A Stop that already moved it must not
    // be overwritten by a Preparing write queued just before the click.
    setPreviewPreparingId((current) =>
      clonePreparingAfterTokenCheck({
        preparingId: current,
        voiceId,
        requestToken: token,
        activeToken: previewTokenRef.current,
        ownerToken: previewOwnerRef.current,
        show,
      }).preparingId
    );
    const next = clonePreparingAfterTokenCheck({
      preparingId: previewOwnerRef.current === token ? voiceId : null,
      voiceId,
      requestToken: token,
      activeToken: previewTokenRef.current,
      ownerToken: previewOwnerRef.current,
      show,
    });
    previewOwnerRef.current = next.ownerToken;
  };

  /** A stopped or replaced attempt drops Preparing. A newer attempt keeps its own. */
  const releasePreview = (voiceId: string, token: number) => {
    const owner = previewOwnerRef.current;
    if (owner !== 0 && owner !== token) return;
    previewOwnerRef.current = 0;
    setPreviewPreparingId((current) => (current === voiceId ? null : current));
    setPreviewFailedId((current) => (current === voiceId ? null : current));
    setPreviewLoading((current) => (current === voiceId ? null : current));
    setPreviewingId((current) => (current === voiceId ? null : current));
  };

  /**
   * A saved clone's preview URL.
   *
   * The first Play reads storage. That GET has no cache-buster, so a stored
   * clip can stay in the browser cache. A miss enqueues one Fish bake of the
   * standard line, and only that 202 turns the row to Preparing. Later reads
   * only poll, and those polls keep a cache-buster. `PREVIEW_BAKE_FAILED` and
   * a poll that ends still preparing both return null so the row can show Try
   * again. Retry is `POST { retry: true }`, which is the only way to bake again.
   */
  const clonedPreviewUrl = async (
    voice: CatalogVoice,
    token: number,
    opts?: { retry?: boolean }
  ): Promise<string | null> => {
    // A preview is immutable for a given clone and recipe, so a clip already
    // fetched in this session replays from memory with no request at all.
    const cached = previewCacheRef.current.get(voice.id);
    if (cached) return cached.url;

    const path = `/api/tts/clones/${encodeURIComponent(voice.id)}/preview`;
    const current = () => previewTokenRef.current === token;

    const clipFrom = async (
      response: Response
    ): Promise<{ kind: "audio"; url: string } | { kind: "preparing" } | { kind: "failed" }> => {
      if (response.status === 429) setPreviewCooldownUntil(Date.now() + 60_000);
      const failure = response.ok
        ? { code: null, retryAfterMs: 0 }
        : await previewFailure(response);
      const kind = classifyClonePreviewRead(response.status, failure.code);
      if (kind === "failed" && failure.retryAfterMs > 0) {
        previewRetryAtRef.current.set(voice.id, Date.now() + failure.retryAfterMs);
      }
      if (kind !== "audio") return { kind };
      const buf = await response.arrayBuffer();
      if (buf.byteLength < 256) return { kind: "failed" };
      const mime = sniffPreviewMime(buf, response.headers.get("content-type"));
      const url = URL.createObjectURL(new Blob([buf], { type: mime }));
      previewCacheRef.current.set(voice.id, { url, mime });
      return { kind: "audio", url };
    };

    try {
      const first = opts?.retry
        ? await clipFrom(
            await fetch(path, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              cache: "no-store",
              body: JSON.stringify({ retry: true }),
            })
          )
        : await clipFrom(await fetch(clonePreviewProbeUrl(voice.id)));
      if (!current()) {
        releasePreview(voice.id, token);
        return null;
      }
      if (first.kind === "audio") return first.url;
      if (first.kind === "failed") return null;

      // The request path does not render. Preparing is this 202 only.
      const baking = clonePreviewUiAfterRead(voice.id, "preparing");
      if (baking.preparingId) applyPreparing(voice.id, token, true);
      if (!current()) {
        releasePreview(voice.id, token);
        return null;
      }
      toast.message("Preparing preview");
      for (const waitMs of CLONE_PREVIEW_POLL_MS) {
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        if (!current()) {
          releasePreview(voice.id, token);
          return null;
        }
        const ready = await clipFrom(
          await fetch(clonePreviewPollUrl(voice.id, Date.now()), {
            cache: "no-store",
          })
        );
        if (!current()) {
          releasePreview(voice.id, token);
          return null;
        }
        if (ready.kind === "audio") return ready.url;
        if (ready.kind === "failed") return null;
      }
      return null;
    } catch {
      if (!current()) releasePreview(voice.id, token);
      return null;
    }
  };

  const previewVoice = async (voice: CatalogVoice) => {
    const playingThis =
      previewingId === voice.id &&
      (previewAudioRef.current?.active ||
        browserSpeechActiveRef.current ||
        previewLoading === voice.id);
    const preparingThis = previewPreparingId === voice.id;
    const retryingThis = previewFailedId === voice.id;
    if (playingThis || preparingThis) {
      previewTokenRef.current += 1;
      previewOwnerRef.current = 0;
      const kept = voiceIdAfterRowAction({
        action: "stop-preview",
        voiceId: voice.id,
        selectedId: selectedVoiceId,
      });
      if (kept) setSelectedVoiceId(kept);
      stopPreviewPlayback();
      setPreviewingId(null);
      setPreviewPreparingId(null);
      setPreviewFailedId(null);
      setPreviewLoading(null);
      return;
    }
    if (stockCardAudition(voice) === "select-only") {
      stopPreviewPlayback();
      const next = voiceIdAfterRowAction({
        action: "select",
        voiceId: voice.id,
        selectedId: selectedVoiceId,
      });
      if (next) selectVoice(next, { dismissSample: true });
      return;
    }
    if (Date.now() < previewCooldownUntil) {
      toast.error("Wait a moment.");
      return;
    }
    if (
      retryingThis &&
      Date.now() < (previewRetryAtRef.current.get(voice.id) ?? 0)
    ) {
      toast.error("Wait a moment.");
      return;
    }
    stopPreviewPlayback();
    const next = voiceIdAfterRowAction({
      action: "preview",
      voiceId: voice.id,
      selectedId: selectedVoiceId,
    });
    if (next) selectVoice(next, { dismissSample: !isClonedVoice(voice) });
    const token = ++previewTokenRef.current;
    previewOwnerRef.current = token;
    const opening = clonePreviewUiOnPlay(voice.id);
    setPreviewingId(null);
    setPreviewFailedId(opening.failedId);
    setPreviewPreparingId(opening.preparingId);
    setPreviewLoading(opening.loadingId);

    const audio = getPreviewAudio();
    const still = () => previewTokenRef.current === token;
    const stoppedDuringPreview = () => {
      if (still()) return false;
      releasePreview(voice.id, token);
      return true;
    };
    // A pause we asked for is not an error, so only a real failure reaches the
    // toast. `onEnd` and `onError` both leave the row idle again.
    const clearPreview = () => {
      if (stoppedDuringPreview()) return;
      setPreviewingId(null);
      setPreviewPreparingId(null);
      setPreviewLoading(null);
    };
    const sampleFailed = () => {
      clearPreview();
      toast.error("Couldn't play the sample. Try again.");
    };
    const samplePlayed = () => {
      clearPreview();
    };
    const markPlaying = () => {
      if (stoppedDuringPreview()) return;
      setPreviewLoading(null);
      setPreviewPreparingId(null);
      setPreviewingId(voice.id);
    };

    const recorded = isClonedVoice(voice)
      ? voice.previewUrl || null
      : stockPreviewUrl(voice.id);
    if (recorded) {
      const outcome = await audio.play([recorded], {
        onStart: markPlaying,
        onEnd: samplePlayed,
      });
      if (stoppedDuringPreview()) return;
      if (outcome === "played") {
        markPlaying();
        return;
      }
      if (outcome === "interrupted") return;
    }

    // Edge short sample — matching neural only (never a random system voice).
    if (isEdgeStockVoice(voice)) {
      setPreviewLoading(voice.id);
      try {
        const result = await speakPreviewForStockVoice(PREVIEW_TEXT, voice, {
          onEnd: () => {
            browserSpeechActiveRef.current = false;
            clearPreview();
          },
          onError: () => {
            browserSpeechActiveRef.current = false;
            clearPreview();
          },
        });
        if (stoppedDuringPreview()) return;
        if (result === "played") {
          browserSpeechActiveRef.current = true;
          markPlaying();
          return;
        }
      } catch (e: unknown) {
        if (stoppedDuringPreview()) return;
        toast.error(e instanceof Error ? e.message : "Couldn't play the sample. Try again.");
        clearPreview();
        return;
      }
      // Matching neural isn't in this browser — server Edge TTS, not a system voice.
    }

    // Fish short sample — progressive HTTP stream (chunks as they arrive).
    if (usesFishLivePreview(voice, fishCloneConfigured)) {
      setPreviewLoading(voice.id);
      if (isClonedVoice(voice)) {
        // A saved clone plays its stored MP3. A miss is one Fish bake of the
        // standard line. This screen does not stream that line, and it does
        // not start the S2 pool.
        const url = await clonedPreviewUrl(voice, token, { retry: retryingThis });
        if (stoppedDuringPreview()) return;
        if (!url) {
          setPreviewPreparingId(null);
          setPreviewLoading(null);
          setPreviewingId(null);
          setPreviewFailedId(voice.id);
          toast.error("Couldn't prepare the preview.");
          return;
        }
        const outcome = await audio.play([url], {
          onStart: markPlaying,
          onEnd: samplePlayed,
          onError: sampleFailed,
        });
        if (still() && outcome === "played") markPlaying();
        return;
      }
      const live = await audio.play([livePreviewUrl(voice)], {
        onStart: markPlaying,
        onEnd: samplePlayed,
        onError: sampleFailed,
      });
      if (still() && live === "played") markPlaying();
      return;
    }

    const cached = previewCacheRef.current.get(voice.id);
    if (cached) {
      const outcome = await audio.play([cached.url], {
        onStart: markPlaying,
        onEnd: samplePlayed,
        onError: sampleFailed,
      });
      if (stoppedDuringPreview()) return;
      if (outcome === "played") markPlaying();
      else if (outcome !== "interrupted") clearPreview();
      return;
    }

    setPreviewLoading(voice.id);
    try {
      const res = await fetch("/api/tts/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ catalogVoiceId: voice.id }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        if (res.status === 429) setPreviewCooldownUntil(Date.now() + 60_000);
        throw new Error(userFriendlyError(data.error || "Couldn't play the sample"));
      }
      const headerType = res.headers.get("content-type") || "";
      const buf = await res.arrayBuffer();
      if (buf.byteLength < 256) {
        throw new Error("That sample was empty. Try again.");
      }
      const mime = sniffPreviewMime(buf, headerType);
      const blob = new Blob([buf], { type: mime });
      const url = URL.createObjectURL(blob);
      previewCacheRef.current.set(voice.id, { url, mime });
      const outcome = await audio.play([url], {
        onStart: markPlaying,
        onEnd: samplePlayed,
        onError: sampleFailed,
      });
      if (still() && outcome === "played") markPlaying();
    } catch (e: unknown) {
      if (stoppedDuringPreview()) return;
      clearPreview();
      toast.error(e instanceof Error ? e.message : "Couldn't play the sample. Try again.");
    }
  };

  const createStockJob = async (voice: CatalogVoice) => {
    if (voice.id.startsWith("clone:")) requestOmniVoicePrewarm(voice.id, "action");
    if (!pdfPath) {
      rememberVoice(voice.id);
      router.push("/");
      return;
    }
    if (extractStatus === "failed") {
      setStartError(
        userFriendlyError(extractError || "Couldn't read this document. Try another file.")
      );
      return;
    }
    setStartError(null);
    setCreating(true);
    try {
      // The job is created right away — even while extraction or text
      // cleanup is still running — and the player shows that progress.
      // Nothing here waits on the upload; a hang or a dropped request
      // surfaces as a visible error after a bounded timeout.
      const started = await startStockBook({
        pdfStoragePath: pdfPath,
        bookTitle: bookTitleFromFileName(pdfName),
        catalogVoiceId: voice.id,
        voiceName: voiceTitle(voice),
        charCount: extractChars || charCount || undefined,
        ttsOptions: deliveryPrefToTtsOptions(deliveryPref),
      });
      // The voice step is spent once the book exists: replace it so Back
      // from the player returns to where the book came from, not here.
      router.replace(`/dashboard/player/${started.jobId}`);
    } catch (e: unknown) {
      setStartError(
        userFriendlyError(e instanceof Error ? e.message : "Couldn't start. Try again.")
      );
      setCreating(false);
    }
  };

  const onCloneFileChange = async (file: File | null) => {
    setCloneRisk(null);
    setCloneQuality(null);
    if (!file) {
      setCloneFile(null);
      setCloneNameDraft("");
      setCloneQualityChecking(false);
      return;
    }
    // Every path out of here is visible: a Drive pick that can't be read,
    // an unsupported file, or a set sample. The read happens now, while
    // the pick is fresh, before any other async work.
    setCloneQualityChecking(true);
    try {
      const verdict = await validateCloneSamplePick(file);
      if (!verdict.ok) {
        toast.error(verdict.message);
        setCloneFile(null);
        setCloneNameDraft("");
        return;
      }
      setCloneNameDraft(cloneNameDraftFromFile(file.name));
      setCloneFile(file);
      const prepared = await prepareCloneSampleFile(file);
      // A video container the browser can't decode is not sent raw —
      // Fish takes audio, and the undecoded MP4/MOV would fail there
      // instead of saying so here. Audio files still proceed as-is.
      if (!prepared.decoded && looksLikeVideoCloneSample(file.name, file.type)) {
        reportPickError("clone-sample", VIDEO_AUDIO_DECODE_FAILED_MESSAGE, {
          name: file.name,
          type: file.type || "(none)",
        });
        toast.error(userFriendlyError(VIDEO_AUDIO_DECODE_FAILED_MESSAGE));
        setCloneFile(null);
        setCloneNameDraft("");
        return;
      }
      setCloneFile(prepared.file);
      setCloneQuality(prepared.report);
      const report = prepared.report;
      if (report?.verdict === "fail") {
        toast.error(report.headline);
      }
    } catch (error) {
      // prepareCloneSampleFile decodes in the browser; a Drive file whose
      // grant expired reads as NotReadableError here, not silently. Only
      // genuine read failures get the download-first message — decode and
      // other prep errors say so in their own words.
      const message = isFileReadError(error)
        ? describePickReadError()
        : SAMPLE_PREP_FAILED_MESSAGE;
      reportPickError("clone-sample", message, {
        name: file.name,
        type: file.type || "(none)",
        error,
      });
      toast.error(userFriendlyError(message));
      setCloneFile(null);
      setCloneNameDraft("");
    } finally {
      setCloneQualityChecking(false);
    }
  };

  const voiceContinueInput = () => ({
    path: activePath,
    hasPendingSample: pendingSample,
    qualityVerdict: cloneQuality?.verdict ?? null,
    qualityChecking: cloneQualityChecking,
    busy: creating || cloning,
    hasSelectedVoice: selectedVoice != null,
    hasBook: Boolean(pdfPath),
    voicesLoading: loading || voicesLoadError,
    cloneMissing:
      !loading &&
      Boolean(selectedVoiceId?.startsWith("clone:")) &&
      !cloneVoices.some((voice) => voice.id === selectedVoiceId),
  });

  const continueVoiceStep = async () => {
    if (continueLockRef.current) return;
    const decision = resolveVoiceContinue(voiceContinueInput());
    if (decision.type === "blocked") {
      if (decision.reason === "quality-fail") {
        toast.error(
          cloneQuality?.headline || "Too much echo to clone."
        );
      }
      return;
    }
    if (decision.type === "start-selected") {
      if (!selectedVoice) return;
      // This page already warmed a saved clone. The book joins that
      // container. A second POST here starts another GPU.
      continueLockRef.current = true;
      try {
        await createStockJob(selectedVoice);
      } finally {
        continueLockRef.current = false;
      }
      return;
    }
    if (!cloneFile) return;

    continueLockRef.current = true;
    setCloning(true);
    setCloneUploadPct(null);
    const startBook = decision.type === "clone-and-start";
    try {
      const clone = await uploadCloneVoice(cloneFile, {
        title: cloneTitleFromDraft(cloneNameDraft),
        accent: DEFAULT_CLONE_ACCENT,
        onPhase: (phase) => setCloneUploadPct(phase === "reading" ? 0 : 1),
        onProgress: (fraction) =>
          setCloneUploadPct(Math.max(1, Math.round(fraction * 100))),
      });
      await finishClonedVoice(clone, startBook);
    } catch (err) {
      if (err instanceof CloneQualityRiskError) {
        setCloneRisk({ uploadId: err.uploadId, risk: err.risk, startBook });
        return;
      }
      toast.error(
        userFriendlyError(
          err instanceof Error ? err.message : "Couldn't clone that voice. Try another sample."
        )
      );
    } finally {
      continueLockRef.current = false;
      setCloning(false);
      setCloneUploadPct(null);
    }
  };

  /** "Continue anyway" on the quality warning: clone the uploaded sample. */
  const continueRiskyClone = async () => {
    if (!cloneRisk || continueLockRef.current) return;
    const { uploadId, startBook } = cloneRisk;
    continueLockRef.current = true;
    setCloning(true);
    try {
      const clone = await completeCloneUpload(
        uploadId,
        { title: cloneTitleFromDraft(cloneNameDraft), accent: DEFAULT_CLONE_ACCENT },
        { acceptQualityRisk: true }
      );
      setCloneRisk(null);
      await finishClonedVoice(clone, startBook);
    } catch (err) {
      toast.error(
        userFriendlyError(
          err instanceof Error ? err.message : "Couldn't clone that voice. Try another sample."
        )
      );
    } finally {
      continueLockRef.current = false;
      setCloning(false);
    }
  };

  const finishClonedVoice = async (clone: UploadedCloneVoice, startBook: boolean) => {
    const clonedVoice = catalogVoiceFromClone(clone);
    setPinnedVoiceId(clonedVoice.id);
    setSelectedVoiceId(clonedVoice.id);
    setSoloVoiceId(clonedVoice.id);
    setAllVoices((prev) =>
      prev.some((voice) => voice.id === clonedVoice.id)
        ? prev
        : [clonedVoice, ...prev]
    );
    clearPendingSample();
    setVoicesReloadToken((n) => n + 1);
    if (!startBook) {
      toast.success(`${clone.displayName || "Voice"} is ready.`);
      return;
    }
    await createStockJob(clonedVoice);
  };

  const adoptClonedVoice = (clone: UploadedCloneVoice) => {
    const clonedVoice = catalogVoiceFromClone(clone);
    setPinnedVoiceId(clonedVoice.id);
    setSelectedVoiceId(clonedVoice.id);
    setSoloVoiceId(clonedVoice.id);
    setAllVoices((prev) =>
      prev.some((voice) => voice.id === clonedVoice.id)
        ? prev
        : [clonedVoice, ...prev]
    );
    clearPendingSample();
    setVoicesReloadToken((n) => n + 1);
    toast.success(`${clone.displayName || "Voice"} is ready.`);
  };

  const deleteClone = async (voice: CatalogVoice) => {
    if (!isClonedVoice(voice)) return;
    const name = voiceTitle(voice);
    if (!window.confirm(`Delete ${name}? Books already made with it stay.`)) return;
    setDeletingCloneId(voice.id);
    try {
      const res = await fetch(`/api/tts/clones/${encodeURIComponent(voice.id)}`, {
        method: "DELETE",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || "Couldn't delete that clone. Try again.");
      }
      toast.success("Clone removed.");
      setAllVoices((prev) => prev.filter((item) => item.id !== voice.id));
      if (stockPickRef.current?.catalogVoiceId === voice.id) {
        stockPickRef.current = null;
        clearStockVoicePick();
      }
      if (selectedVoiceId === voice.id) {
        narratorTouchedRef.current = false;
        setSelectedVoiceId(null);
      }
      setLoading(true);
      setVoicesReloadToken((n) => n + 1);
    } catch (err) {
      toast.error(
        userFriendlyError(
          err instanceof Error ? err.message : "Couldn't delete that clone. Try again."
        )
      );
    } finally {
      setDeletingCloneId(null);
    }
  };

  const renderVoiceCard = (voice: CatalogVoice) => {
    const cloned = isClonedVoice(voice);
    const audition = stockCardAudition(voice);
    const selectOnly = audition === "select-only";
    const isPlaying = previewingId === voice.id;
    const isSelected = rowIsPressed(selectedVoiceId, voice.id) && !pendingSample;
    const isLoadingPreview = previewLoading === voice.id;
    const previewState = clonePreviewButtonState({
      preparing: previewPreparingId === voice.id,
      loading: isLoadingPreview,
      playing: isPlaying,
      failed: previewFailedId === voice.id,
    });
    const isPreparing = previewState === "preparing";
    const isPreviewFailed = previewState === "failed";
    const listedSuggestion = narrator
      ? listedCatalogVoiceId(
          narrator.catalogVoiceId,
          stockVoices.map((item) => item.id)
        )
      : null;
    const label = withNarratorRecommendation(
      voiceTitle(voice),
      listedSuggestion === voice.id
    );
    const voiceNote = cloned
      ? [VOICE_PATH.cloneMark, duplicateCloneDateLabel(cloneVoices, voice)]
          .filter(Boolean)
          .join(" · ")
      : null;
    const previewLabel = previewControlLabel({
      preparing: isPreparing,
      playing: isPlaying && !isPreparing,
      failed: isPreviewFailed,
      name: label,
    });
    const previewBusyElsewhere =
      (!!previewLoading && previewLoading !== voice.id) ||
      (previewOnCooldown && previewingId !== voice.id);
    const lineClass = (active: boolean) =>
      `flex w-full min-h-11 touch-manipulation items-center gap-1 text-left font-serif text-lg tracking-tight transition-colors disabled:opacity-30 disabled:cursor-not-allowed ${
        active
          ? "text-foreground"
          : "text-muted-foreground hover:text-foreground"
      }`;
    const glyph = previewGlyph(previewState);
    const previewWide = isPreparing || isPreviewFailed;
    const saveRename = async () => {
      if (renameCancelRef.current) {
        renameCancelRef.current = false;
        setRenamingId(null);
        return;
      }
      const next = renameDraft.replace(/\s+/g, " ").trim();
      setRenamingId(null);
      if (!next || next === voiceTitle(voice)) return;
      try {
        const updated = await updateCloneVoice(voice.id, { title: next });
        const name = updated.displayName || next;
        setAllVoices((prev) =>
          prev.map((item) =>
            item.id === voice.id
              ? { ...item, displayName: name, friendlyName: name }
              : item
          )
        );
        const cached = peekScreen<VoicesPayload>(SCREEN_VOICES);
        if (cached?.voices) {
          replaceScreenValue(SCREEN_VOICES, {
            ...cached,
            voices: cached.voices.map((item) =>
              item.id === voice.id
                ? { ...item, displayName: name, friendlyName: name }
                : item
            ),
          });
        }
      } catch (err) {
        toast.error(
          userFriendlyError(err instanceof Error ? err.message : "Couldn't rename. Try again.")
        );
      }
    };
    return (
      <div key={voice.id} className="flex items-start gap-1 py-3">
        <div className="min-w-0 flex-1 text-left">
          {cloned ? (
            <div className={lineClass(isSelected)} style={{ fontWeight: 300 }}>
              <button
                type="button"
                disabled={previewBusyElsewhere}
                aria-pressed={isSelected}
                aria-label={previewLabel}
                onClick={() => {
                  void previewVoice(voice);
                }}
                aria-busy={isPreparing || previewState === "loading" || undefined}
                className={`inline-flex h-11 shrink-0 items-center justify-center border-0 bg-transparent p-0 text-muted-foreground ${
                  previewWide ? "w-auto gap-1 px-1" : "w-11"
                }`}
              >
                {glyph}
              </button>
              {renamingId === voice.id ? (
                <input
                  autoFocus
                  value={renameDraft}
                  maxLength={80}
                  aria-label="Voice name"
                  onChange={(event) => setRenameDraft(event.target.value)}
                  onFocus={(event) => event.currentTarget.select()}
                  onBlur={() => void saveRename()}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      event.currentTarget.blur();
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      renameCancelRef.current = true;
                      setRenamingId(null);
                    }
                  }}
                  className="min-w-0 flex-1 border-b border-foreground/40 bg-transparent font-serif text-lg outline-none"
                />
              ) : (
                <span className="flex min-w-0 flex-1 items-center">
                  <button
                    type="button"
                    aria-pressed={isSelected}
                    className="min-w-0 flex-1 truncate border-0 bg-transparent p-0 text-left"
                    onClick={() => {
                      const next = voiceIdAfterRowAction({
                        action: "select",
                        voiceId: voice.id,
                        selectedId: selectedVoiceId,
                      });
                      if (next) selectVoice(next);
                    }}
                  >
                    {label}
                  </button>
                  <button
                    type="button"
                    aria-label={`Rename ${label}`}
                    onClick={() => {
                      renameCancelRef.current = false;
                      setRenameDraft(voiceTitle(voice));
                      setRenamingId(voice.id);
                    }}
                    className="inline-flex h-11 w-11 shrink-0 items-center justify-center border-0 bg-transparent p-0 text-muted-foreground hover:text-foreground"
                  >
                    <Pencil aria-hidden="true" className="h-3.5 w-3.5" />
                  </button>
                </span>
              )}
              {isSelected ? (
                <Check
                  aria-hidden="true"
                  className="ml-auto h-3.5 w-3.5 shrink-0 text-foreground"
                  strokeWidth={1.35}
                />
              ) : null}
            </div>
          ) : (
          <button
            type="button"
            disabled={selectOnly ? false : previewBusyElsewhere}
            aria-pressed={isSelected}
            aria-label={selectOnly ? label : previewLabel}
            onClick={() => {
              void previewVoice(voice);
            }}
            className={lineClass(isSelected)}
            style={{ fontWeight: 300 }}
          >
            <span
              className={`inline-flex h-11 shrink-0 items-center justify-center text-muted-foreground ${
                previewWide ? "w-auto px-1" : "w-11"
              }`}
            >
              {selectOnly ? null : glyph}
            </span>
            <span className="min-w-0 truncate">{label}</span>
            {isSelected ? (
              <Check
                aria-hidden="true"
                className="ml-auto h-3.5 w-3.5 shrink-0 text-foreground"
                strokeWidth={1.35}
              />
            ) : null}
          </button>
          )}
          {voiceNote ? (
            <p className="pl-11 text-xs leading-snug text-muted-foreground">{voiceNote}</p>
          ) : null}
        </div>
        {cloned ? (
          <button
            type="button"
            disabled={deletingCloneId === voice.id}
            onClick={() => {
              void deleteClone(voice);
            }}
            className="shrink-0 inline-flex min-h-11 min-w-11 touch-manipulation items-center justify-center text-muted-foreground hover:text-foreground transition-colors disabled:opacity-30 disabled:cursor-not-allowed"
            title="Delete"
            aria-label="Delete"
          >
            {deletingCloneId === voice.id ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Trash2 className="w-3.5 h-3.5" />
            )}
          </button>
        ) : null}
      </div>
    );
  };

  const showNarratorWait =
    Boolean(uploadId) && narratorPending && !narratorSettled;
  const stockUnavailable = !loading && !voicesLoadError && mainVoices.length === 0;
  const continueDecision = resolveVoiceContinue(voiceContinueInput());
  const continueLabel =
    continueDecision.type === "clone-only" ? "Clone voice" : UX.makeAudiobook;
  const submitBlocked =
    continueDecision.type === "blocked" &&
    (continueDecision.reason === "voices-loading" ||
      continueDecision.reason === "clone-missing");
  const showContinue =
    !loading &&
    !submitBlocked &&
    (pendingSample ||
      (activePath === "clone"
        ? cloneVoices.length > 0
        : mainVoices.length > 0));

  return (
    <div className="mx-auto max-w-xl px-2 pb-28 pt-10 font-sans md:pb-20">
      <div className="mb-16 text-center">
        <h1
          className="font-serif text-5xl tracking-tight md:text-6xl"
          style={{ fontWeight: 300 }}
        >
          {VOICE_PATH.title}
        </h1>
      </div>

      {pdfName && (
        <div className="mb-10 flex justify-center">
          <Link
            href={CREATE_HREF}
            prefetch={PREFETCH_SCREEN}
            aria-label={`Back, ${bookLinkLabel(pdfName)}`}
            className="inline-flex min-h-11 max-w-full touch-manipulation items-center gap-2 px-3 text-sm text-foreground/80 transition-colors hover:text-foreground"
          >
            <ArrowLeft className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{bookLinkLabel(pdfName)}</span>
          </Link>
        </div>
      )}
      {extractStatus === "failed" && extractError ? (
        <p className="mb-8 text-center text-sm text-muted-foreground">
          {userFriendlyError(extractError)}
        </p>
      ) : null}
      {chapters.length > 0 ? (
        <nav aria-label="Chapters" className="mb-14">
          <ChapterList chapters={chapters} />
        </nav>
      ) : null}

      {soloVoice ? (
        <div className="mx-auto max-w-sm">
          <button
            type="button"
            onClick={() => setSoloVoiceId(null)}
            className="tap mb-8 text-xs text-muted-foreground hover:text-foreground"
          >
            All voices
          </button>
          <div className="divide-y divide-border/40">{renderVoiceCard(soloVoice)}</div>
        </div>
      ) : null}

      {voicesLoadError ? (
        <p role="alert" className="mb-8 text-center text-sm text-muted-foreground">
          Couldn&apos;t load voices.{" "}
          <button
            type="button"
            className="underline"
            onClick={() => {
              setLoading(true);
              setVoicesReloadToken((n) => n + 1);
            }}
          >
            Try again
          </button>
        </p>
      ) : null}

      {!soloVoice && loading ? (
        <div className="flex justify-center py-20">
          {extractStatus === "preparing" ? (
            <WaitMark phrases={WAIT.ingest} />
          ) : (
            <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
          )}
        </div>
      ) : !soloVoice && stockUnavailable ? (
        <p className="py-16 text-center text-muted-foreground">
          {VOICE_PATH.stockUnavailable}
        </p>
      ) : !soloVoice ? (
        <>
          {uploadId ? (
            <div
              className="flex h-10 items-center justify-center"
              aria-live="polite"
            >
              {showNarratorWait ? <WaitMark phrases={WAIT.ingest} /> : null}
            </div>
          ) : null}
          <div className="mx-auto max-w-sm divide-y divide-border/40">
            {mainVoices.map((voice) => renderVoiceCard(voice))}
          </div>
        </>
      ) : null}

      {!soloVoice ? (
      <div className="mx-auto mt-12 max-w-sm">
        <button
          type="button"
          aria-expanded={activePath === "clone"}
          onClick={() => setVoicePath(activePath === "clone" ? null : "clone")}
          className={`flex min-h-11 w-full items-center font-serif text-lg tracking-tight transition-colors ${
            activePath === "clone"
              ? "border-b border-foreground text-foreground"
              : "text-muted-foreground hover:text-foreground"
          }`}
          style={{ fontWeight: 300 }}
        >
          {VOICE_PATH.cloneTitle}
        </button>
      </div>
      ) : null}

      {!soloVoice && activePath === "clone" && fishCloneConfigured && (
        <div className="mx-auto mb-6 mt-8 max-w-sm space-y-6">
          <p className="text-sm text-muted-foreground">{cloneUploadLead(Boolean(cloneFile))}</p>
          <input
            ref={cloneFileRef}
            type="file"
            accept={SUPPORTED_CLONE_SAMPLE_ACCEPT}
            disabled={cloning || creating}
            onChange={(e) => {
              const file = e.target.files?.[0];
              // Reset so picking the same Drive file again still fires.
              e.target.value = "";
              void onCloneFileChange(file || null);
            }}
            className="sr-only"
            aria-label={YOUTUBE_COPY.orUpload}
          />
          <button
            type="button"
            disabled={cloning || creating}
            onClick={() => cloneFileRef.current?.click()}
            className="tap text-sm text-muted-foreground transition-colors hover:text-foreground disabled:opacity-30"
          >
            {YOUTUBE_COPY.orUpload}
          </button>
          {cloneFile && (
            <label className="block space-y-2">
              <span className="text-xs text-muted-foreground">Name</span>
              <input
                value={cloneNameDraft}
                maxLength={80}
                aria-label="Voice name"
                onChange={(event) => setCloneNameDraft(event.target.value)}
                className="w-full border-b border-foreground/40 bg-transparent font-serif text-lg outline-none"
              />
            </label>
          )}
          {cloneFile && (
            <p className="flex items-center gap-3 text-xs text-muted-foreground" data-testid="clone-pick-state">
              <span className="truncate">
                {cloneFile.name} · {Math.round(cloneFile.size / 1024)} KB
                {cloneUploadPct != null
                  ? cloneUploadPct === 0
                    ? " · Reading…"
                    : ` · Uploading… ${cloneUploadPct}%`
                  : ""}
              </span>
              <button
                type="button"
                onClick={clearPendingSample}
                disabled={cloning || creating}
                className="tap inline-flex shrink-0 items-center gap-1 text-muted-foreground transition-colors hover:text-foreground disabled:opacity-30"
                aria-label="Remove"
              >
                <X className="h-3 w-3" />
                Remove
              </button>
            </p>
          )}
          <YoutubeClipPicker
            disabled={cloning || creating}
            hideUnavailable={Boolean(cloneFile)}
            onBusy={setCloning}
            onCloned={adoptClonedVoice}
            onUploadInstead={() => cloneFileRef.current?.click()}
          />
          {cloneQualityChecking && (
            <p className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <Loader2 className="h-3 w-3 animate-spin" />
              Checking…
            </p>
          )}
          {cloneQuality?.verdict === "fail" && (
            <div className="space-y-1 border border-red-500/30 bg-red-500/5 px-3 py-3">
              <p className="text-sm text-red-700 dark:text-red-400">
                {cloneQuality.headline}
              </p>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {cloneQuality.primary_message}
              </p>
              {cloneQuality.fails.some(
                (f) =>
                  f.code === "too_reverberant" || f.code === "echo_in_speech"
              ) ? (
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {CLONE_SAMPLE_QUALITY_COPY.reverbDetail}
                </p>
              ) : (
                cloneQuality.fails[0]?.detail && (
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {cloneQuality.fails[0].detail}
                  </p>
                )
              )}
            </div>
          )}
          {cloneRisk && (
            <CloneQualityRiskNotice
              risk={cloneRisk.risk}
              busy={cloning || creating}
              onChooseAnother={() => {
                clearPendingSample();
                cloneFileRef.current?.click();
              }}
              onContinue={() => void continueRiskyClone()}
            />
          )}
          {!cloneRisk && cloneQuality?.verdict === "warn" && (
            <div className="space-y-1 border border-amber-500/30 bg-amber-500/5 px-3 py-3">
              <p className="text-sm text-amber-800 dark:text-amber-300">
                {cloneQuality.headline}
              </p>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {cloneQuality.primary_message}
              </p>
            </div>
          )}
        </div>
      )}

      {!soloVoice && activePath === "clone" && fishCloneConfigured === false && (
        <p className="mx-auto mt-8 max-w-sm text-center text-sm text-muted-foreground">
          {VOICE_PATH.cloneUnavailable}
        </p>
      )}

      {!soloVoice && activePath === "clone" && cloneVoices.length > 0 ? (
        <div className="mx-auto mt-12 max-w-sm">
          <p className="pb-2 text-xs text-muted-foreground">{VOICE_PATH.yourVoices}</p>
          <div className="divide-y divide-border/40">
            {cloneVoices.map((voice) => renderVoiceCard(voice))}
          </div>
        </div>
      ) : null}

      {showContinue ? (
        <div className="flex justify-center pb-4 pt-16">
          <button
            type="button"
            aria-label={continueLabel}
            disabled={continueDecision.type === "blocked"}
            onClick={() => void continueVoiceStep()}
            className="inline-flex min-h-11 items-center justify-center gap-2 border-b border-foreground px-1 pb-1 font-serif text-lg tracking-tight text-foreground transition-opacity hover:opacity-70 disabled:cursor-not-allowed disabled:opacity-30"
            style={{ fontWeight: 300 }}
          >
            {creating || cloning ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : null}
            {continueLabel}
          </button>
        </div>
      ) : null}
      {startError ? (
        <p className="text-center text-sm text-muted-foreground" role="status">
          {startError}
        </p>
      ) : null}
    </div>
  );
}
