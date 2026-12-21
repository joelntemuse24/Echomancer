"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { prepareNewAudiobook } from "@/lib/capacity/client";
import { CREATE_HREF, PREFETCH_SCREEN } from "@/lib/nav/routes";
import {
  SCREEN_JOBS,
  loadScreen,
  peekScreen,
} from "@/lib/nav/screen-cache";
import { NAV } from "@/lib/ux-copy";

type StudioBook = {
  id: string;
  book_title: string;
  voice_name: string | null;
  status: string;
  job_kind?: string | null;
};

type JobsPage = { jobs?: StudioBook[] };

function completedStudioBooks(jobs: StudioBook[]): StudioBook[] {
  return jobs.filter((job) => job.status === "ready" && job.job_kind !== "stream");
}

export default function StudioIndexPage() {
  const cached = peekScreen<JobsPage>(SCREEN_JOBS);
  const [jobs, setJobs] = useState<StudioBook[]>(cached?.jobs ?? []);
  const [entitled, setEntitled] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(!cached);
  const [error, setError] = useState(false);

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

  return (
    <div className="mx-auto w-full min-w-0 max-w-3xl space-y-6 pb-16">
      <h1 className="wrap-anywhere font-serif text-4xl font-light tracking-tight sm:text-5xl">
        Studio
      </h1>

      {entitled === false ? (
        <div className="space-y-3 border-b border-foreground/10 pb-6">
          <h2 className="font-serif text-lg tracking-tight">Studio is part of Premium</h2>
          <p className="text-sm text-muted-foreground">
            You can open a finished book and read its Studio sheet. Saving a cast, take, or export needs Premium.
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
            Finish an audiobook, then open it here to cast voices, pauses, and export.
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
        <ul className="border-t border-foreground/10">
          {books.map((job) => (
            <li key={job.id} className="border-b border-foreground/10">
              <Link
                href={`/dashboard/player/${job.id}?studio=1`}
                className="flex min-h-11 flex-col justify-center py-3"
              >
                <span className="wrap-anywhere font-serif text-lg leading-snug hover:underline hover:underline-offset-4">
                  {job.book_title}
                </span>
                {job.voice_name ? (
                  <span className="text-xs text-muted-foreground">{job.voice_name}</span>
                ) : null}
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
