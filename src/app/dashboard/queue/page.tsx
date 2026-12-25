"use client";

import {
  Download,
  Folder,
  Loader2,
  Ellipsis,
  ArrowRight,
  RotateCcw,
  Trash2,
  XCircle,
} from "lucide-react";
import { Suspense, useEffect, useState, useCallback, useRef } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { customerBookStatus } from "@/lib/errors-ui";
import { useViewerIdentity } from "@/components/viewer-identity";
import { EditableBookTitle } from "@/components/editable-book-title";
import { prepareNewAudiobook } from "@/lib/capacity/client";
import { CREATE_HREF, LIBRARY_HREF, PREFETCH_SCREEN } from "@/lib/nav/routes";
import {
  SCREEN_JOBS,
  forgetJob,
  invalidateScreen,
  loadScreen,
  onScreenCacheReset,
  peekScreen,
  rememberJobsList,
} from "@/lib/nav/screen-cache";
import { libraryCardCanOpen, libraryCardCanPlay } from "@/lib/library/card-play";
import {
  libraryFolderShowsEmpty,
  libraryRootShowsEmptyCopy,
  libraryRootShowsNoBooks,
} from "@/lib/library/empty-state";
import { libraryFolderScreenKey, libraryJobsListUrl } from "@/lib/library/jobs-list-url";
import { omitRemovedJobs } from "@/lib/library/omit-removed-jobs";
import { libraryResumeLabel } from "@/lib/player/playback-position";
import { generationStatus } from "@/lib/player/generation-status";
import { GenerationSubtitle } from "@/components/generation-subtitle";
import { libraryStatus, NAV, UX } from "@/lib/ux-copy";
import { smoothedLabelFor, type EtaPrevMap } from "@/hooks/use-smoothed-eta";
import {
  audiobookDownloadUrl,
  audiobookFilename,
  isIosDownload,
  startAudiobookDownload,
} from "@/lib/download-client";

import { FolderMove, LibraryFolderHeader, useLibraryFolders } from "./library-folders";

const bookTitleClass = "block wrap-anywhere font-medium text-lg font-serif leading-snug";
const detailActionClass = "flex min-h-11 w-full items-center gap-3 px-2 text-left text-sm text-muted-foreground hover:text-foreground disabled:opacity-50";

type JobsPage = { jobs?: Job[]; pagination?: { total: number; totalPages: number } };

const LIBRARY_POLL_MIN_MS = 5_000;
const LIBRARY_POLL_MAX_MS = 30_000;
/** Ready books: refresh presigned download links inside their 12–13h life. */
const DOWNLOAD_URL_REFRESH_MS = 30 * 60 * 1000;

type LibraryAction = "delete" | "retry" | "cancel";

/** What a poll can move. Elapsed/ETA labels tick every call and are left out. */
function progressSignature(jobs: Job[]): string {
  return jobs
    .map((j) =>
      [
        j.id,
        j.status,
        j.progress,
        j.current_section,
        j.download_preparing ? 1 : 0,
        j.total_sections,
        j.segments?.filter((s) => s.status === "ready").length ?? j.current_section ?? 0,
        j.error_message ?? "",
      ].join(":")
    )
    .join("|");
}

interface Job {
  id: string;
  book_title: string;
  voice_name: string | null;
  status: "queued" | "waiting" | "processing" | "ready" | "failed" | "cancelled";
  progress: number;
  current_section: number;
  total_sections: number;
  audio_url?: string | null;
  /** Presigned R2 attachment link for a finished book (see direct-download.ts). */
  download_url?: string;
  download_preparing?: boolean;
  duration_seconds: number | null;
  error_message: string | null;
  warning?: string | null;
  created_at: string;
  updated_at: string;
  job_kind?: string | null;
  generation_mode?: string | null;
  tts_provider?: string | null;
  segments?: Array<{
    index: number;
    path: string;
    status: string;
    durationSeconds?: number | null;
  }> | null;
  resume_position_seconds?: number | null;
  resume_section_index?: number | null;
  stream_chars_used?: number | null;
  stream_max_chars?: number | null;
  eta_seconds?: number | null;
  eta_label?: string | null;
  catalog_voice_id?: string | null;
  generation_started_at?: number | null;
  first_section_at?: number | null;
  last_section_at?: number | null;
  waiting_for_text?: boolean | null;
  eta_state?: "estimating" | "live" | "finalizing" | "done" | null;
  elapsed_seconds?: number | null;
  elapsed_label?: string | null;
}

async function fetchOlderPage(page: number, folderId: string | null): Promise<JobsPage> {
  const response = await fetch(libraryJobsListUrl(folderId, page));
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}

function listCacheKey(folderId: string | null): string {
  return folderId ? libraryFolderScreenKey(folderId) : SCREEN_JOBS;
}

async function loadJobsPage(folderId: string | null): Promise<JobsPage> {
  return loadScreen<JobsPage>(listCacheKey(folderId), libraryJobsListUrl(folderId));
}

function QueuePage() {
  const router = useRouter();
  const identity = useViewerIdentity();
  const searchParams = useSearchParams();
  const folderFromUrl = searchParams.get("folder");
  const [folderId, setFolderId] = useState<string | null>(folderFromUrl);
  const cacheKey = listCacheKey(folderId);
  const cachedJobs = peekScreen<JobsPage>(cacheKey);
  const [jobs, setJobs] = useState<Job[]>(cachedJobs?.jobs ?? []);
  const [pagination, setPagination] = useState(cachedJobs?.pagination);
  const [olderJobs, setOlderJobs] = useState<Job[]>([]);
  const [olderPage, setOlderPage] = useState(1);
  const olderPageRef = useRef(1);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState(false);
  const libraryGeneration = useRef(0);
  const [isLoading, setIsLoading] = useState(!cachedJobs);
  const [fetchError, setFetchError] = useState<"load" | "refresh" | null>(null);
  /** One quiet line per row for the last action on that book. */
  const [notices, setNotices] = useState<Record<string, string>>({});
  /** The action in flight per job, so its button can spin and ignore a second tap. */
  const [pending, setPending] = useState<Record<string, LibraryAction>>({});
  const setNotice = (jobId: string, message: string | null) =>
    setNotices((prev) => {
      const next = { ...prev };
      if (message) next[jobId] = message;
      else delete next[jobId];
      return next;
    });
  /** Books this page already deleted. A poll that started earlier cannot put them back. */
  const removedJobIdsRef = useRef<Set<string>>(new Set());

  // First paint uses the cache. A miss shows the heading and a quiet mark.
  const fetchJobs = useCallback(async () => {
    const generation = libraryGeneration.current;
    const key = listCacheKey(folderId);
    if (!peekScreen(key)) setIsLoading(true);
    try {
      const data = await loadJobsPage(folderId);
      if (generation !== libraryGeneration.current) return;
      const next = omitRemovedJobs(data.jobs || [], removedJobIdsRef.current);
      setJobs(next);
      setPagination(data.pagination);
      setFetchError(null);
    } catch (error) {
      if (generation !== libraryGeneration.current) return;
      if (folderId && error instanceof Error && error.message === "404") {
        setJobs([]);
        setOlderJobs([]);
        setPagination({ total: 0, totalPages: 0 });
        setFetchError(null);
      } else {
        setFetchError(peekScreen(key) ? "refresh" : "load");
      }
    } finally {
      if (generation === libraryGeneration.current) setIsLoading(false);
    }
  }, [folderId]);

  // Background polls keep the current list visible, including on errors.
  // Returns whether any book's progress moved, so the poll can back off.
  const lastProgressRef = useRef<string>("");
  const refreshJobs = useCallback(async (): Promise<boolean> => {
    const generation = libraryGeneration.current;
    const loadedPages = olderPageRef.current;
    try {
      const data = await loadJobsPage(folderId);
      const next = omitRemovedJobs(data.jobs ?? [], removedJobIdsRef.current);
      if (generation !== libraryGeneration.current) return false;
      setJobs(next);
      setPagination(data.pagination);
      const lastPage = Math.min(loadedPages, data.pagination?.totalPages ?? 1);
      const older = await Promise.all(Array.from({ length: Math.max(0, lastPage - 1) }, (_, index) => fetchOlderPage(index + 2, folderId)));
      if (generation !== libraryGeneration.current || loadedPages !== olderPageRef.current) return false;
      const olderRows = omitRemovedJobs(older.flatMap((page) => page.jobs ?? []), removedJobIdsRef.current);
      setOlderJobs(olderRows);
      setFetchError(null);
      const signature = progressSignature([...next, ...olderRows]);
      const changed = signature !== lastProgressRef.current;
      lastProgressRef.current = signature;
      return changed;
    } catch {
      if (generation === libraryGeneration.current) setFetchError("refresh");
      return false;
    }
  }, [folderId]);

  useEffect(() => {
    setFolderId(folderFromUrl);
  }, [folderFromUrl]);

  // Folder switches must drop the previous list before the next fetch paints.
  useEffect(() => {
    libraryGeneration.current += 1;
    const cached = peekScreen<JobsPage>(listCacheKey(folderId));
    setJobs(cached?.jobs ?? []);
    setPagination(cached?.pagination);
    setOlderJobs([]);
    olderPageRef.current = 1;
    setOlderPage(1);
    setLoadingOlder(false);
    setOlderError(false);
    setIsLoading(!cached);
    void fetchJobs();
  }, [fetchJobs, folderId]);

  // Keep the painted list in step with rename, delete, and polls.
  // This does not count as a fetch, so the next visit still revalidates.
  useEffect(() => {
    if (isLoading) return;
    rememberJobsList({ jobs, pagination }, { listKey: listCacheKey(folderId) });
  }, [jobs, pagination, isLoading, folderId]);

  useEffect(() => {
    return onScreenCacheReset(() => {
      libraryGeneration.current += 1;
      setJobs([]);
      setOlderJobs([]);
      olderPageRef.current = 1;
      setOlderPage(1);
      setPagination(undefined);
      setLoadingOlder(false);
      setOlderError(false);
      setIsLoading(true);
      void fetchJobs();
    });
  }, [fetchJobs]);

  const refreshRef = useRef(refreshJobs);
  refreshRef.current = refreshJobs;
  const hasActive = [...jobs, ...olderJobs].some(
    (j) => j.status === "processing" || j.status === "queued" || j.status === "waiting" || j.download_preparing
  );
  // Each poll is a Vercel invocation: start at 5s, stretch ×1.5 up to 30s
  // while no book moves, and snap back on any change or when the tab returns.
  useEffect(() => {
    if (!hasActive) return;
    let delay = LIBRARY_POLL_MIN_MS;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    const schedule = () => {
      if (stopped) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(tick, delay);
    };
    const tick = async () => {
      if (stopped) return;
      if (document.visibilityState !== "visible") {
        schedule();
        return;
      }
      const changed = await refreshRef.current();
      delay = changed
        ? LIBRARY_POLL_MIN_MS
        : Math.min(LIBRARY_POLL_MAX_MS, Math.round(delay * 1.5));
      schedule();
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        delay = LIBRARY_POLL_MIN_MS;
        void tick();
      }
    };
    schedule();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [hasActive]);

  // Finished downloads are not in the active poll, so their download_url would age
  // out on a tab left open. Refresh on return and every half hour.
  useEffect(() => {
    const pull = () => {
      if (document.visibilityState !== "visible") return;
      void refreshRef.current();
    };
    const timer = setInterval(pull, DOWNLOAD_URL_REFRESH_MS);
    document.addEventListener("visibilitychange", pull);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", pull);
    };
  }, []);

  /**
   * Where a card's "Listen" link points. Take-home jobs open in segment mode
   * once any section is ready so a listener can start before the book finishes.
   */
  const playerHref = (job: Job): string => {
    if (job.job_kind === "stream") {
      return `/dashboard/player/${job.id}?mode=stream`;
    }
    const hasReadySection =
      job.segments?.some((s) => s.status === "ready") ||
      (job.current_section ?? 0) > 0 ||
      Boolean(job.first_section_at);
    return hasReadySection && job.status !== "ready"
      ? `/dashboard/player/${job.id}?mode=segments`
      : `/dashboard/player/${job.id}`;
  };

  const canPlay = (job: Job): boolean => libraryCardCanPlay(job);

  /** Open the player — including while generating, so progress is visible. */
  const canOpen = (job: Job): boolean => libraryCardCanOpen(job);

  const listenLabel = (job: Job): string =>
    libraryResumeLabel({
      status: job.status,
      jobKind: job.job_kind,
      positionSeconds: job.resume_position_seconds,
      sectionIndex: job.resume_section_index,
      durationSeconds: job.duration_seconds,
      segments: job.segments,
    }) ?? "Listen";

  const openLabel = (job: Job): string => {
    if (canPlay(job)) return listenLabel(job);
    if (job.status === "processing" || job.status === "queued" || job.status === "waiting") {
      return "Progress";
    }
    return "Open";
  };

  const handleDownload = (e: React.MouseEvent, job: Job) => {
    e.stopPropagation();
    if (
      job.status !== "ready" &&
      !job.segments?.some((s) => s.status === "ready") &&
      !((job.current_section ?? 0) > 0 || job.first_section_at)
    ) {
      setNotice(job.id, "Not ready to download yet.");
      return;
    }
    const href = audiobookDownloadUrl(
      job.download_url,
      `/api/jobs/${job.id}/download`
    );
    if (!href) {
      setNotice(job.id, "That download link expired. Try again.");
      void refreshJobs();
      return;
    }
    try {
      startAudiobookDownload(href, audiobookFilename(job.book_title));
      setNotice(job.id, isIosDownload() ? UX.downloadOpened : null);
    } catch (err) {
      setNotice(job.id, err instanceof Error ? err.message : "Download failed. Try again.");
    }
  };

  const pendingRef = useRef<Record<string, LibraryAction>>({});

  /**
   * One action per book at a time. The ref is the double-click guard (state
   * lands a render later), and state drives the disabled button and spinner.
   */
  const runLibraryAction = async (
    jobId: string,
    action: LibraryAction,
    failureMessage: string,
    work: () => Promise<void>
  ) => {
    if (pendingRef.current[jobId]) return;
    pendingRef.current = { ...pendingRef.current, [jobId]: action };
    setPending((prev) => ({ ...prev, [jobId]: action }));
    try {
      await work();
    } catch (error) {
      setNotice(
        jobId,
        error instanceof Error ? error.message : failureMessage
      );
    } finally {
      const next = { ...pendingRef.current };
      delete next[jobId];
      pendingRef.current = next;
      setPending((prev) => {
        const rest = { ...prev };
        delete rest[jobId];
        return rest;
      });
    }
  };

  const handleDelete = async (e: React.MouseEvent, jobId: string) => {
    e.stopPropagation();
    if (pendingRef.current[jobId]) return;
    if (!confirm("Delete this audiobook?")) return;
    await runLibraryAction(jobId, "delete", "Couldn't delete. Try again.", async () => {
      const response = await fetch(`/api/jobs/${jobId}`, { method: "DELETE" });
      if (!response.ok) {
        const data = (await response.json().catch(() => null)) as {
          error?: unknown;
        } | null;
        const message = typeof data?.error === "string" ? data.error : "";
        throw new Error(message || "Couldn't delete. Try again.");
      }
      removedJobIdsRef.current.add(jobId);
      forgetJob(jobId);
      invalidateScreen(SCREEN_JOBS);
      if (folderId) invalidateScreen(libraryFolderScreenKey(folderId));
      setJobs((prev) => omitRemovedJobs(prev, removedJobIdsRef.current));
      setOlderJobs((prev) => omitRemovedJobs(prev, removedJobIdsRef.current));
      setDetailsJobId((openId) => openId === jobId ? null : openId);
      setNotice(jobId, null);
    });
  };

  const handleCancel = async (e: React.MouseEvent, jobId: string) => {
    e.stopPropagation();
    await runLibraryAction(jobId, "cancel", "Couldn't cancel. Try again.", async () => {
      const response = await fetch(`/api/jobs/${jobId}/cancel`, { method: "POST" });
      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.error || "Couldn't cancel. Try again.");
      }
      setNotice(jobId, null);
      invalidateScreen(SCREEN_JOBS);
      refreshJobs();
    });
  };

  const handleRetry = async (e: React.MouseEvent, job: Job) => {
    e.stopPropagation();
    if (!identity?.signedIn) {
      router.push(`/sign-in?next=${encodeURIComponent("/dashboard/queue")}`);
      return;
    }
    await runLibraryAction(job.id, "retry", "Couldn't retry. Try again.", async () => {
      const response = await fetch(`/api/jobs/${job.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "retry" }),
      });

      if (!response.ok) {
        const data = await response.json();
        if (response.status === 401 || data.code === "SIGN_IN_REQUIRED") {
          router.push(`/sign-in?next=${encodeURIComponent("/dashboard/queue")}`);
          return;
        }
        throw new Error(data.error || "Couldn't retry. Try again.");
      }

      setNotice(job.id, null);
      invalidateScreen(SCREEN_JOBS);
      refreshJobs();
    });
  };

  const [detailsJobId, setDetailsJobId] = useState<string | null>(null);
  const detailsRef = useRef<HTMLDivElement>(null);
  const detailsButtonRef = useRef<HTMLButtonElement>(null);
  const etaPrevRef = useRef<EtaPrevMap>(new Map());

  useEffect(() => {
    if (!detailsJobId) return;
    const dismissOutside = (event: Event) => {
      // composedPath keeps the clicked element's ancestors even if the click
      // swapped it out (Rename replaces its button with the title input).
      if (detailsRef.current && !event.composedPath().includes(detailsRef.current)) {
        setDetailsJobId(null);
      }
    };
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (detailsRef.current?.contains(document.activeElement)) detailsButtonRef.current?.focus();
      setDetailsJobId(null);
    };
    document.addEventListener("click", dismissOutside);
    document.addEventListener("focusin", dismissOutside);
    document.addEventListener("keydown", dismissOnEscape);
    return () => {
      document.removeEventListener("click", dismissOutside);
      document.removeEventListener("focusin", dismissOutside);
      document.removeEventListener("keydown", dismissOnEscape);
    };
  }, [detailsJobId]);

  const folders = useLibraryFolders();
  const folder = folders.folders.find((item) => item.id === folderId);
  const currentIds = new Set(jobs.map((job) => job.id));
  const visibleJobs = [...jobs, ...new Map(olderJobs.filter((job) => !currentIds.has(job.id)).map((job) => [job.id, job])).values()];
  const hasOlder = olderPage < (pagination?.totalPages ?? 1);
  const loadOlder = async () => {
    const generation = libraryGeneration.current;
    setLoadingOlder(true);
    setOlderError(false);
    try {
      const next = await fetchOlderPage(olderPage + 1, folderId);
      if (generation !== libraryGeneration.current) return;
      setOlderJobs((prev) => {
        const unique = new Map([...prev, ...(next.jobs ?? [])].map((job) => [job.id, job]));
        return omitRemovedJobs([...unique.values()], removedJobIdsRef.current);
      });
      olderPageRef.current = olderPage + 1;
      setOlderPage(olderPage + 1);
      setPagination(next.pagination);
    } catch {
      if (generation === libraryGeneration.current) setOlderError(true);
    } finally {
      if (generation === libraryGeneration.current) setLoadingOlder(false);
    }
  };
  const openFolder = (id: string | null) => {
    setDetailsJobId(null);
    setFolderId(id);
    router.replace(id ? `${LIBRARY_HREF}?folder=${encodeURIComponent(id)}` : LIBRARY_HREF);
  };

  useEffect(() => {
    if (!folderId || !folders.ready) return;
    if (!folders.folders.some((item) => item.id === folderId)) {
      setFolderId(null);
      router.replace(LIBRARY_HREF);
    }
  }, [folderId, folders.folders, folders.ready, router]);

  const showBlockingError = fetchError === "load";
  const showPending = isLoading && jobs.length === 0 && !fetchError;

  return (
    <div className="library-plain mx-auto w-full min-w-0 max-w-3xl space-y-6 pb-16">
      <LibraryFolderHeader
        key={folder?.id ?? folderId ?? "library"}
        model={folders}
        folder={folder ?? (folderId ? { id: folderId, name: "Folder" } : undefined)}
        onOpen={openFolder}
      />

      {showPending ? (
        <div className="flex items-center justify-center py-20" aria-busy="true">
          <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
          <span className="sr-only">Loading</span>
        </div>
      ) : null}

      {showBlockingError ? (
        <div className="text-center py-24 space-y-3">
          <p role="status" className="text-sm text-destructive">Couldn&apos;t load your library.</p>
          <button
            type="button"
            onClick={() => fetchJobs()}
            className="tap text-sm text-muted-foreground hover:text-foreground transition-colors"
          >
            Retry
          </button>
        </div>
      ) : null}

      {fetchError === "refresh" ? (
        <div className="flex flex-wrap items-center gap-x-3 text-sm">
          <p role="status" className="text-muted-foreground">Couldn&apos;t refresh your library.</p>
          <button type="button" onClick={() => void fetchJobs()} className="min-h-11 underline underline-offset-4">
            Retry
          </button>
        </div>
      ) : null}

      {!showPending && !showBlockingError ? (
      <section aria-label={folder ? "Folder titles" : "Library titles"}>
        <div className={visibleJobs.length || (!folder && folders.folders.length) ? "min-w-0 px-3 sm:px-4" : undefined}>
        {!folder
          ? folders.folders.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => openFolder(item.id)}
                className="group flex w-full min-w-0 items-center gap-3 py-3 text-left"
              >
                <Folder aria-hidden="true" className="size-5 shrink-0 text-muted-foreground" strokeWidth={1.5} />
                <span className={`${bookTitleClass} group-hover:underline group-hover:underline-offset-4`}>
                  {item.name}
                </span>
              </button>
            ))
          : null}
        {visibleJobs.map((job) => {
          const open = detailsJobId === job.id;
          const panelId = `book-details-${job.id}`;
          const active = job.status === "processing" || job.status === "queued" || job.status === "waiting";
          const etaLabel = open && active
            ? smoothedLabelFor(etaPrevRef.current, job, Date.now() / 1000)
            : null;
          const progress = open && (active || job.download_preparing) && job.job_kind !== "stream"
            ? generationStatus({
                status: job.status,
                catalogVoiceId: job.catalog_voice_id,
                generationStartedAt: job.generation_started_at,
                firstSectionAt: job.first_section_at,
                audioUrl: job.audio_url,
                currentSection: job.current_section,
                totalSections: job.total_sections,
                segments: job.segments,
                etaLabel,
                etaState: job.eta_state,
                waitingForText: job.waiting_for_text,
                downloadPreparing: job.download_preparing,
              })
            : null;
          const meter = progress?.meter ?? job.progress;
          const status = libraryStatus(job).label;
          const message = job.status === "failed"
            ? customerBookStatus(job.error_message, "failed")
            : job.status === "ready" ? customerBookStatus(job.warning, "ready") : null;
          return (
            <div key={job.id} className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 py-3">
              <div className="min-w-0">
                <h2 className={bookTitleClass}>
                  {canOpen(job) ? (
                    <Link href={playerHref(job)} className="hover:underline underline-offset-4">
                      {job.book_title}
                    </Link>
                  ) : job.book_title}
                </h2>
              </div>
              <div className="contents" ref={open ? detailsRef : null}>
                <button
                  type="button"
                  ref={open ? detailsButtonRef : null}
                  aria-label={`Details for ${job.book_title}`}
                  aria-expanded={open}
                  aria-controls={open ? panelId : undefined}
                  onClick={() => setDetailsJobId(open ? null : job.id)}
                  className="grid size-11 place-items-center rounded-full text-muted-foreground hover:text-foreground aria-expanded:text-foreground"
                >
                  <Ellipsis aria-hidden="true" className="size-5" />
                </button>
                {open ? (
                  <section
                    id={panelId}
                    aria-label={`Details for ${job.book_title}`}
                    className="col-span-full mt-2 w-full max-w-64 justify-self-end bg-popover p-3 text-popover-foreground"
                  >
                    <dl className="space-y-2 px-2 pb-3 text-sm">
                      <div className="flex justify-between gap-3">
                        <dt className="text-muted-foreground">Status</dt>
                        <dd className="text-right">
                          {progress?.activity ? <GenerationSubtitle activity={progress.activity} /> : status}
                        </dd>
                      </div>
                      {active && (progress == null || (progress.percent != null && progress.meter > 0)) ? (
                        <div className="space-y-1">
                          <dt className="sr-only">Progress</dt>
                          <dd>
                            <progress className="block h-1 w-full accent-foreground" aria-label="Generation progress" value={meter} max={100} />
                          </dd>
                        </div>
                      ) : null}
                    </dl>
                    {message ? <p className="wrap-anywhere px-2 pb-3 text-xs text-muted-foreground">{message}</p> : null}
                    {notices[job.id] ? <p className="wrap-anywhere px-2 pb-3 text-xs text-muted-foreground" role="status">{notices[job.id]}</p> : null}
                    {folders.ready && (folder || folders.folders.length) ? (
                      <div className="px-2 py-3">
                        <FolderMove
                          model={folders}
                          currentFolderId={folder?.id ?? null}
                          ids={[job.id]}
                          onDone={() => {
                            setDetailsJobId(null);
                            invalidateScreen(SCREEN_JOBS);
                            if (folderId) invalidateScreen(libraryFolderScreenKey(folderId));
                            setJobs((prev) => prev.filter((item) => item.id !== job.id));
                            setOlderJobs((prev) => prev.filter((item) => item.id !== job.id));
                            void refreshJobs();
                          }}
                        />
                      </div>
                    ) : null}
                    <div className="pt-1">
                      {canOpen(job) ? (
                        <Link href={playerHref(job)} className={detailActionClass}>
                          <ArrowRight aria-hidden="true" className="size-4" /> {openLabel(job)}
                        </Link>
                      ) : null}
                      <EditableBookTitle
                        jobId={job.id}
                        title={job.book_title}
                        showRenameAction
                        buttonClassName={`${detailActionClass} justify-start text-foreground`}
                        onRenamed={(title) => {
                          const rename = (items: Job[]) => items.map((item) => item.id === job.id ? { ...item, book_title: title } : item);
                          setJobs(rename);
                          setOlderJobs(rename);
                        }}
                      />
                      {job.status === "ready" && job.job_kind !== "stream" ? (
                        <button type="button" className={detailActionClass} onClick={(e) => handleDownload(e, job)} aria-label={`Download ${job.book_title}`}>
                          <Download aria-hidden="true" className="size-4" /> Download
                        </button>
                      ) : null}
                      {job.status === "failed" ? (
                        <button type="button" disabled={Boolean(pending[job.id])} className={detailActionClass} onClick={(e) => void handleRetry(e, job)} aria-label={`Retry ${job.book_title}`}>
                          {pending[job.id] === "retry" ? <Loader2 aria-hidden="true" className="size-4 animate-spin" /> : <RotateCcw aria-hidden="true" className="size-4" />}
                          Retry
                        </button>
                      ) : null}
                      <button
                        type="button"
                        disabled={Boolean(pending[job.id])}
                        className={`${detailActionClass} text-destructive`}
                        onClick={(e) => void (active ? handleCancel(e, job.id) : handleDelete(e, job.id))}
                        aria-label={`${active ? "Stop" : "Delete"} ${job.book_title}`}
                      >
                        {pending[job.id] === (active ? "cancel" : "delete")
                          ? <Loader2 aria-hidden="true" className="size-4 animate-spin" />
                          : active ? <XCircle aria-hidden="true" className="size-4" /> : <Trash2 aria-hidden="true" className="size-4" />}
                        {active ? "Stop generation" : "Delete"}
                      </button>
                    </div>
                  </section>
                ) : null}
              </div>
            </div>
          );
        })}
        </div>

        {libraryFolderShowsEmpty({
          inFolder: Boolean(folderId),
          visibleCount: visibleJobs.length,
          loading: isLoading || loadingOlder || Boolean(folderId && !folders.ready),
          hasOlder,
        }) ? (
          <p className="py-10 text-center text-sm text-muted-foreground">This folder is empty.</p>
        ) : null}
        {libraryRootShowsEmptyCopy({
          inFolder: Boolean(folderId),
          visibleCount: visibleJobs.length,
          foldersReady: folders.ready,
          filedCount: folders.assignments.length,
          hasOlder,
        }) ? (
          <p className="py-10 text-center text-sm text-muted-foreground">
            {hasOlder ? "No titles in this view yet." : "All titles are in folders."}
          </p>
        ) : null}
        {hasOlder ? (
          <div className="mt-4 text-center">
            {olderError ? <p role="status" className="text-sm text-muted-foreground">Couldn’t load more titles.</p> : null}
            <button type="button" className="min-h-11 px-4 text-sm text-muted-foreground hover:text-foreground" disabled={loadingOlder} onClick={() => void loadOlder()}>
              {loadingOlder ? "Loading…" : "Load more titles"}
            </button>
          </div>
        ) : null}
        {libraryRootShowsNoBooks({
          inFolder: Boolean(folderId),
          unfiledCount: jobs.length,
          loading: isLoading,
          foldersReady: folders.ready,
          filedCount: folders.assignments.length,
        }) && (
          <div className="flex flex-col items-center gap-3 px-5 py-12 text-center">
            <h2 className="font-serif text-2xl">No audiobooks yet</h2>
            <Link
              href={CREATE_HREF}
              prefetch={PREFETCH_SCREEN}
              onClick={() => prepareNewAudiobook()}
              className="inline-flex min-h-11 items-center rounded-full bg-foreground px-5 text-sm text-background transition-opacity hover:opacity-85"
            >
              {NAV.newBook}
            </Link>
          </div>
        )}
      </section>
      ) : null}
    </div>
  );
}

export default function LibraryPage() {
  return (
    <Suspense
      fallback={
        <div className="flex items-center justify-center py-20" aria-busy="true">
          <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
          <span className="sr-only">Loading</span>
        </div>
      }
    >
      <QueuePage />
    </Suspense>
  );
}
