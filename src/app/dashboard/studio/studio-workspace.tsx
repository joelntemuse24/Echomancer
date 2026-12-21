"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { prepareNewAudiobook } from "@/lib/capacity/client";
import { CREATE_HREF, PREFETCH_SCREEN } from "@/lib/nav/routes";
import { useClientSearchParams } from "@/lib/nav/client-search";
import {
  SCREEN_JOBS,
  loadScreen,
  peekScreen,
} from "@/lib/nav/screen-cache";
import { NAV } from "@/lib/ux-copy";
import { InlineSelect } from "@/components/ui/inline-select";
import { StudioPanel } from "@/components/studio-panel";

type StudioBook = {
  id: string;
  book_title: string;
  voice_name: string | null;
  status: string;
  job_kind?: string | null;
};

type JobsPage = { jobs?: StudioBook[] };

const STUDIO_TOOLS = [
  ["Casting", "Assign a different narrator to a section, chapter, or dialogue speaker."],
  ["Sections", "Adjust pause, speed, and volume for any section, or regenerate a take."],
  ["Pronunciation", "Fix how names, places, and acronyms are spoken for this book or all books."],
  ["Music", "Upload a background track, set its volume, and preview it under narration."],
  ["Export", "Download MP3 or WAV audio, per-chapter ZIPs, or SRT subtitles."],
] as const;

function completedStudioBooks(jobs: StudioBook[]): StudioBook[] {
  return jobs.filter((job) => job.status === "ready" && job.job_kind !== "stream");
}

export default function StudioWorkspace() {
  const searchParams = useClientSearchParams();
  const requestedBook = searchParams.get("book")?.trim() || "";
  const cached = peekScreen<JobsPage>(SCREEN_JOBS);
  const [jobs, setJobs] = useState<StudioBook[]>(cached?.jobs ?? []);
  const [entitled, setEntitled] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(!cached);
  const [error, setError] = useState(false);
  const [selectedId, setSelectedId] = useState(requestedBook);

  const load = useCallback(async () => {
    if (!peekScreen(SCREEN_JOBS)) setLoading(true);
    try {
      const [jobsBody, planBody] = await Promise.all([
        loadScreen<JobsPage>(SCREEN_JOBS, "/api/jobs"),
        fetch("/api/pronunciation").then(async (response) => {
          if (!response.ok) throw new Error(String(response.status));
          return response.json() as Promise<{ entitled?: boolean }>;
        }),
      ]);
      setJobs(jobsBody.jobs ?? []);
      setEntitled(Boolean(planBody.entitled));
      setError(false);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const books = completedStudioBooks(jobs);
  const selected = books.find((job) => job.id === selectedId) ?? null;

  useEffect(() => {
    if (!requestedBook) return;
    setSelectedId(requestedBook);
  }, [requestedBook]);

  useEffect(() => {
    if (!selectedId || loading) return;
    if (books.some((job) => job.id === selectedId)) return;
    setSelectedId("");
  }, [books, loading, selectedId]);

  const bookOptions = useMemo(
    () =>
      books.map((job) => ({
        value: job.id,
        label: job.voice_name ? `${job.book_title} · ${job.voice_name}` : job.book_title,
      })),
    [books]
  );

  const chooseBook = (id: string) => {
    setSelectedId(id);
    const next = new URLSearchParams(window.location.search);
    if (id) next.set("book", id);
    else next.delete("book");
    const query = next.toString();
    window.history.replaceState(null, "", query ? `/dashboard/studio?${query}` : "/dashboard/studio");
  };

  return (
    <div className="mx-auto w-full min-w-0 max-w-3xl space-y-8 pb-16">
      <header className="space-y-3">
        <h1 className="wrap-anywhere font-serif text-4xl font-light tracking-tight sm:text-5xl">
          Studio
        </h1>
        <p className="max-w-2xl text-sm text-muted-foreground">
          Change voices, tune pacing, fix pronunciations, mix background audio, and export finished audiobooks.
        </p>
      </header>

      {entitled === false && !selected ? (
        <div className="space-y-3 border-b border-foreground/10 pb-6">
          <h2 className="font-serif text-lg tracking-tight">Studio is part of Premium</h2>
          <p className="text-sm text-muted-foreground">
            You can open a finished book and read its Studio tools. Saving a cast, take, or export needs Premium.
          </p>
          <Link
            href="/pricing"
            className="inline-flex min-h-11 items-center text-sm text-[var(--copper)] underline-offset-4 hover:underline"
          >
            See plans
          </Link>
        </div>
      ) : null}

      {loading && books.length === 0 ? (
        <p className="text-sm text-muted-foreground">Opening Studio…</p>
      ) : null}

      {error ? (
        <div className="flex flex-wrap items-center gap-x-3 text-sm">
          <p role="status" className="text-muted-foreground">
            Couldn&apos;t load your books.
          </p>
          <button
            type="button"
            onClick={() => void load()}
            className="inline-flex min-h-11 items-center text-sm text-muted-foreground hover:text-foreground"
          >
            Retry
          </button>
        </div>
      ) : null}

      {!loading && !error && books.length === 0 ? (
        <div className="space-y-3 border-t border-foreground/10 pt-6">
          <h2 className="font-serif text-2xl tracking-tight">No completed books yet</h2>
          <p className="text-sm text-muted-foreground">
            Finish an audiobook, then choose it here to cast voices, pauses, and export.
          </p>
          <Link
            href={CREATE_HREF}
            prefetch={PREFETCH_SCREEN}
            onClick={() => prepareNewAudiobook()}
            className="inline-flex min-h-11 items-center text-sm text-foreground underline-offset-4 hover:underline"
          >
            {NAV.newBook}
          </Link>
        </div>
      ) : null}

      {books.length > 0 ? (
        <div className="space-y-6">
          <InlineSelect
            label="Select an audiobook"
            value={selected?.id ?? ""}
            serif
            options={bookOptions}
            onChange={chooseBook}
          />
          {selected ? (
            <div className="flex flex-wrap items-center gap-x-5 text-sm">
              <Link
                href={`/dashboard/player/${selected.id}`}
                className="inline-flex min-h-11 items-center text-foreground underline-offset-4 hover:underline"
              >
                Open in player
              </Link>
              {selected.voice_name ? (
                <span className="text-muted-foreground">{selected.voice_name}</span>
              ) : null}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              Choose a finished audiobook to open its Studio tools.
            </p>
          )}
        </div>
      ) : null}

      {!selected ? (
        <ol className="space-y-5 border-t border-foreground/10 pt-6">
          {STUDIO_TOOLS.map(([name, description]) => (
            <li key={name} className="space-y-1">
              <h2 className="font-serif text-xl tracking-tight">{name}</h2>
              <p className="text-sm text-muted-foreground">{description}</p>
            </li>
          ))}
        </ol>
      ) : (
        <StudioPanel
          key={selected.id}
          jobId={selected.id}
          open
          variant="workspace"
          onClose={() => undefined}
        />
      )}
    </div>
  );
}
