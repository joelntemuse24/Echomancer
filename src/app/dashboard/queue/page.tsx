"use client";

import {
  Download,
  Loader2,
  AlertCircle,
  ArrowRight,
  RotateCcw,
  Trash2,
  XCircle,
} from "lucide-react";
import { useEffect, useState, useCallback, useRef } from "react";
import Link from "next/link";
import { customerBookStatus } from "@/lib/errors-ui";
import { WaitMark } from "@/components/wait-mark";
import { EditableBookTitle } from "@/components/editable-book-title";
import { prepareNewAudiobook } from "@/lib/capacity/client";
import { CREATE_HREF, PREFETCH_SCREEN } from "@/lib/nav/routes";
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
import { omitRemovedJobs } from "@/lib/library/omit-removed-jobs";
import { libraryResumeLabel } from "@/lib/player/playback-position";
import { generationStatus } from "@/lib/player/generation-status";
import { libraryStatus, UX, voiceEngineStarting, WAIT } from "@/lib/ux-copy";
import { etaLabelSuffix } from "@/lib/tts/eta";
import { smoothedLabelFor, type EtaPrevMap } from "@/hooks/use-smoothed-eta";
import {
  audiobookDownloadUrl,
  audiobookFilename,
  isIosDownload,
  startAudiobookDownload,
} from "@/lib/download-client";

/**
 * Three lines on a phone (a real book title is often longer than two), one
 * truncated line from the md breakpoint up. `wrap-anywhere` keeps a single
 * unbroken word from pushing the row wider than the screen.
 */
const bookTitleClass =
  "min-w-0 max-w-full basis-full wrap-anywhere font-medium text-lg font-serif leading-snug max-md:line-clamp-3 md:basis-auto md:truncate";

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
        j.total_sections,
        j.segments?.filter((s) => s.status === "ready").length ?? 0,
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
  first_section_at?: number | null;
  waiting_for_text?: boolean | null;
  eta_state?: "estimating" | "live" | "finalizing" | "done" | null;
  elapsed_seconds?: number | null;
  elapsed_label?: string | null;
}

export default function QueuePage() {
  const cachedJobs = peekScreen<{ jobs?: Job[] }>(SCREEN_JOBS);
  const [jobs, setJobs] = useState<Job[]>(cachedJobs?.jobs ?? []);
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
    if (!peekScreen(SCREEN_JOBS)) setIsLoading(true);
    try {
      const data = await loadScreen<{ jobs?: Job[] }>(SCREEN_JOBS, "/api/jobs");
      const next = omitRemovedJobs(data.jobs || [], removedJobIdsRef.current);
      setJobs(next);
      setFetchError(null);
    } catch {
      setFetchError(peekScreen(SCREEN_JOBS) ? "refresh" : "load");
    } finally {
      setIsLoading(false);
    }
  }, []);

  // Background polls keep the current list visible, including on errors.
  // Returns whether any book's progress moved, so the poll can back off.
  const lastProgressRef = useRef<string>("");
  const refreshJobs = useCallback(async (): Promise<boolean> => {
    try {
      const data = await loadScreen<{ jobs?: Job[] }>(SCREEN_JOBS, "/api/jobs");
      const next = omitRemovedJobs(data.jobs || [], removedJobIdsRef.current);
      setJobs(next);
      setFetchError(null);
      const signature = progressSignature(next);
      const changed = signature !== lastProgressRef.current;
      lastProgressRef.current = signature;
      return changed;
    } catch {
      setFetchError("refresh");
      return false;
    }
  }, []);

  // Initial fetch
  useEffect(() => {
    fetchJobs();
  }, [fetchJobs]);

  // Keep the painted list in step with rename, delete, and polls.
  // This does not count as a fetch, so the next visit still revalidates.
  useEffect(() => {
    if (isLoading) return;
    rememberJobsList({ jobs });
  }, [jobs, isLoading]);

  useEffect(() => {
    return onScreenCacheReset(() => {
      setJobs([]);
      setIsLoading(true);
      void fetchJobs();
    });
  }, [fetchJobs]);

  const refreshRef = useRef(refreshJobs);
  refreshRef.current = refreshJobs;
  const hasActive = jobs.some(
    (j) => j.status === "processing" || j.status === "queued" || j.status === "waiting"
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

  // Ready books are not in the active poll, so their download_url would age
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
    const hasReadySection = job.segments?.some((s) => s.status === "ready");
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
    if (job.status !== "ready" && !job.segments?.some((s) => s.status === "ready")) {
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
      setJobs((prev) => omitRemovedJobs(prev, removedJobIdsRef.current));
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
    await runLibraryAction(job.id, "retry", "Couldn't retry. Try again.", async () => {
      const response = await fetch(`/api/jobs/${job.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "retry" }),
      });

      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.error || "Couldn't retry. Try again.");
      }

      setNotice(job.id, null);
      invalidateScreen(SCREEN_JOBS);
      refreshJobs();
    });
  };

  const formatDate = (dateStr: string) => {
    return new Date(dateStr).toLocaleDateString();
  };

  // Server-owned ETA, smoothed between polls. The library card shows the same
  // label the player does; neither side derives its own numbers.
  const etaPrevRef = useRef<EtaPrevMap>(new Map());
  const progressSuffix = (job: Job, now: number): string => {
    const label = smoothedLabelFor(etaPrevRef.current, job, now);
    const suffix = etaLabelSuffix(label, job.eta_state);
    return suffix ? ` · ${suffix}` : "";
  };

  const statusFor = (job: Job) => libraryStatus(job);

  const showBlockingError = fetchError === "load";
  const showPending = isLoading && jobs.length === 0 && !fetchError;

  return (
        <div className="mx-auto w-full min-w-0 max-w-3xl space-y-16 pb-16 font-sans">
      <div>
        <h1 className="text-5xl tracking-tight font-serif" style={{ fontWeight: 300 }}>Library</h1>
      </div>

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
      <div className="min-w-0 divide-y divide-border/30" aria-live="polite" aria-busy={hasActive}>
        {jobs.map((job) => (
          <div key={job.id} className="group w-full min-w-0 py-5">
            <div className="flex w-full min-w-0 flex-col justify-between gap-6 md:flex-row md:items-center">
              <div className="w-full min-w-0 flex-1 space-y-1">
                <div className="flex w-full min-w-0 flex-wrap items-center gap-3">
                  <EditableBookTitle
                    jobId={job.id}
                    title={job.book_title}
                    onRenamed={(title) =>
                      setJobs((prev) =>
                        prev.map((j) => (j.id === job.id ? { ...j, book_title: title } : j))
                      )
                    }
                    inputClassName="text-lg font-serif leading-snug"
                  >
                    {canOpen(job) ? (
                      <Link
                        href={playerHref(job)}
                        className={`${bookTitleClass} transition-colors hover:text-foreground/70`}
                      >
                        {job.book_title}
                      </Link>
                    ) : (
                      <h3 className={bookTitleClass}>{job.book_title}</h3>
                    )}
                  </EditableBookTitle>
                  {(() => {
                    const st = statusFor(job);
                    if (st.id === "ready") {
                      return (
                        <span className="text-xs px-2 py-0.5 rounded-sm bg-accent text-muted-foreground">
                          {st.label}
                        </span>
                      );
                    }
                    if (st.id === "ready_to_play") {
                      return (
                        <span className="text-xs px-2 py-0.5 rounded-sm bg-accent text-muted-foreground">
                          {st.label}
                        </span>
                      );
                    }
                    if (st.id === "failed") {
                      return (
                        <span className="text-xs px-2 py-0.5 rounded-sm bg-destructive/10 text-destructive border border-destructive/20 flex items-center gap-1.5">
                          <AlertCircle className="w-3 h-3" />
                          {st.label}
                        </span>
                      );
                    }
                    if (st.id === "listening") {
                      return (
                        <span className="text-xs px-2 py-0.5 rounded-sm bg-accent text-muted-foreground">
                          {st.label}
                        </span>
                      );
                    }
                    // Plain generating: the progress bar beside the title
                    // already carries the state, so no second label.
                    if (st.id === "generating") return null;
                    return (
                      <span className="text-xs px-2 py-0.5 rounded-sm bg-accent text-muted-foreground">
                        {st.label}
                      </span>
                    );
                  })()}
                </div>
                {job.status === "failed" && customerBookStatus(job.error_message, "failed") ? (
                  <p className="text-xs text-muted-foreground mt-1">{customerBookStatus(job.error_message, "failed")}</p>
                ) : null}
                {job.status === "ready" && customerBookStatus(job.warning, "ready") ? (
                  <p className="text-xs text-muted-foreground mt-1">{customerBookStatus(job.warning, "ready")}</p>
                ) : null}
                {notices[job.id] && (
                  <p className="text-xs text-muted-foreground mt-1" role="status">
                    {notices[job.id]}
                  </p>
                )}
                <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted-foreground">
                  <span>{job.voice_name}</span>
                  <span className="w-1 h-1 rounded-full bg-border" />
                  <span>{formatDate(job.created_at)}</span>
                </div>
              </div>

              <div className="flex w-full min-w-0 flex-wrap items-center gap-4 md:w-auto">
                {job.status === "processing" ||
                job.status === "queued" ||
                job.status === "waiting" ? (
                  <div className="flex items-center gap-4 w-full md:w-auto">
                    <Link
                      href={playerHref(job)}
                      className="flex flex-col items-end gap-2 flex-1 md:w-48 min-w-0"
                      aria-label={`Progress for ${job.book_title}`}
                    >
                      <div className="flex items-center justify-between w-full text-xs">
                        <span className="text-muted-foreground">
                          {job.job_kind === "stream" ? (
                            statusFor(job).label
                          ) : (
                            <WaitMark
                              phrases={
                                voiceEngineStarting(job)
                                  ? WAIT.startingEngine
                                  : WAIT.generating
                              }
                            />
                          )}
                        </span>
                        <span className="font-medium">
                          {job.job_kind === "stream"
                            ? `${job.progress}%${progressSuffix(job, Date.now() / 1000)}`
                            : generationStatus({
                                status: job.status,
                                currentSection: job.current_section,
                                totalSections: job.total_sections,
                                segments: job.segments,
                                etaLabel: smoothedLabelFor(
                                  etaPrevRef.current,
                                  job,
                                  Date.now() / 1000
                                ),
                                etaState: job.eta_state,
                                waitingForText: job.waiting_for_text,
                                provider: job.tts_provider,
                              }).line}
                        </span>
                      </div>
                      <div
                        className="w-full h-1 bg-accent rounded-full overflow-hidden"
                        role="progressbar"
                        aria-label={`${job.book_title} generation progress`}
                        aria-valuenow={
                          job.job_kind === "stream"
                            ? job.progress
                            : generationStatus({
                                status: job.status,
                                currentSection: job.current_section,
                                totalSections: job.total_sections,
                                segments: job.segments,
                                provider: job.tts_provider,
                              }).meter
                        }
                        aria-valuemin={0}
                        aria-valuemax={100}
                      >
                        <div
                          className="h-full bg-foreground transition-all duration-500 ease-out"
                          style={{
                            width: `${
                              job.job_kind === "stream"
                                ? job.progress
                                : generationStatus({
                                    status: job.status,
                                    currentSection: job.current_section,
                                    totalSections: job.total_sections,
                                    segments: job.segments,
                                    provider: job.tts_provider,
                                  }).meter
                            }%`,
                          }}
                        />
                      </div>
                      <span className="text-xs text-muted-foreground self-start">
                        {openLabel(job)} →
                      </span>
                    </Link>
                    <button
                      type="button"
                      disabled={pending[job.id] === "cancel"}
                      onClick={(e) => handleCancel(e, job.id)}
                      className="inline-flex min-h-11 min-w-11 items-center justify-center text-sm text-muted-foreground hover:text-destructive transition-colors disabled:opacity-50"
                      aria-label={`Cancel ${job.book_title}`}
                    >
                      {pending[job.id] === "cancel" ? (
                        <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin" />
                      ) : (
                        <XCircle aria-hidden="true" className="w-4 h-4" />
                      )}
                    </button>
                  </div>
                ) : job.status === "failed" || job.status === "cancelled" ? (
                  <div className="flex items-center gap-3">
                    {/* A cancelled job was stopped on purpose, so it is not offered a retry. */}
                    {job.status === "failed" && (
                      <button
                        type="button"
                        disabled={pending[job.id] === "retry"}
                        onClick={(e) => handleRetry(e, job)}
                        className="tap flex items-center gap-2 text-sm text-foreground hover:text-foreground/80 transition-colors disabled:opacity-50"
                        aria-label={`Retry ${job.book_title}`}
                      >
                        {pending[job.id] === "retry" ? (
                          <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin" />
                        ) : (
                          <RotateCcw aria-hidden="true" className="w-4 h-4" />
                        )}
                        Retry
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={pending[job.id] === "delete"}
                      onClick={(e) => handleDelete(e, job.id)}
                      className="inline-flex min-h-11 min-w-11 items-center justify-center text-sm text-muted-foreground hover:text-destructive transition-colors disabled:opacity-50"
                      aria-label={`Delete ${job.book_title}`}
                    >
                      {pending[job.id] === "delete" ? (
                        <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin" />
                      ) : (
                        <Trash2 aria-hidden="true" className="w-4 h-4" />
                      )}
                    </button>
                  </div>
                ) : (
                  <div className="flex max-w-full flex-wrap items-center gap-4 transition-opacity md:opacity-40 md:group-hover:opacity-100 md:focus-within:opacity-100">
                    {job.job_kind !== "stream" && (
                      <button
                        type="button"
                        onClick={(e) => handleDownload(e, job)}
                        className="inline-flex min-h-11 min-w-11 items-center justify-center text-sm text-muted-foreground hover:text-foreground transition-colors"
                        aria-label={`Download ${job.book_title}`}
                      >
                        <Download aria-hidden="true" className="w-4 h-4" />
                      </button>
                    )}
                    {canPlay(job) && (
                      <Link
                        href={playerHref(job)}
                        className="inline-flex min-h-11 items-center gap-2 text-sm font-medium rounded-sm"
                        aria-label={`${listenLabel(job)} ${job.book_title}`}
                      >
                        {listenLabel(job)}
                        <ArrowRight aria-hidden="true" className="w-4 h-4" />
                      </Link>
                    )}
                    <button
                      type="button"
                      disabled={pending[job.id] === "delete"}
                      onClick={(e) => handleDelete(e, job.id)}
                      className="inline-flex min-h-11 min-w-11 items-center justify-center text-sm text-muted-foreground hover:text-destructive transition-colors disabled:opacity-50"
                      aria-label={`Delete ${job.book_title}`}
                    >
                      {pending[job.id] === "delete" ? (
                        <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin" />
                      ) : (
                        <Trash2 aria-hidden="true" className="w-4 h-4" />
                      )}
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
        ))}

        {jobs.length === 0 && !isLoading && (
          <div className="flex flex-col items-center gap-3 rounded-xl border border-border/50 px-5 py-12 text-center">
            <h2 className="font-serif text-2xl">No audiobooks yet</h2>
            <Link
              href={CREATE_HREF}
              prefetch={PREFETCH_SCREEN}
              onClick={() => prepareNewAudiobook()}
              className="inline-flex min-h-11 items-center rounded-full bg-foreground px-5 text-sm text-background transition-opacity hover:opacity-85"
            >
              New audiobook
            </Link>
          </div>
        )}
      </div>
      ) : null}
    </div>
  );
}
