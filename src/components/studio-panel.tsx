"use client";

/**
 * Studio: pick a different narrator per chapter and per speaker.
 *
 * The panel is built from `GET /api/jobs/[id]/studio`, which owns the
 * chapter and speaker outline and the saved assignment. The voice list is
 * the one the rest of the app uses (`/api/tts/voices` → `voicesForMainList`),
 * so a card here is a card on the Voices screen.
 *
 * An empty assignment value means "the book's own voice", so a book that has
 * never been set stays a single narrator and only overrides are saved.
 */

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { SCREEN_VOICES, loadScreen } from "@/lib/nav/screen-cache";
import { PREFETCH_SCREEN } from "@/lib/nav/routes";
import { stockDisplayName } from "@/lib/tts/standard-voice";
import { voicesForMainList } from "@/lib/voice-path";

export interface StudioChapterRow {
  index: number;
  title: string | null;
  speakers: string[];
  sectionCount: number;
}

export interface StudioPayload {
  entitled: boolean;
  assignment: {
    byChapter: Record<string, string>;
    bySpeaker: Record<string, string>;
  };
  chapters: StudioChapterRow[];
  speakers: string[];
}

type VoiceRow = {
  id: string;
  displayName?: string;
  friendlyName?: string;
};

type VoicesPayload = { voices?: VoiceRow[] };

function voiceLabel(voice: VoiceRow): string {
  return voice.friendlyName || voice.displayName || voice.id;
}

/** A source may name a speaker with spaces or punctuation; a DOM id may not. */
function speakerId(speaker: string): string {
  return `studio-speaker-${speaker.replace(/[^A-Za-z0-9_-]+/g, "-").toLowerCase()}`;
}

/** JSON object keys are strings; normalise a map so a saved row is one shape. */
function stringMap(input: unknown): Record<string, string> {
  if (!input || typeof input !== "object") return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (typeof value === "string" && value.trim()) out[String(key)] = value.trim();
  }
  return out;
}

/** Drop an override when the book's own voice is chosen again. */
function withChoice(
  map: Record<string, string>,
  key: string,
  value: string
): Record<string, string> {
  const next = { ...map };
  if (value) next[key] = value;
  else delete next[key];
  return next;
}

/**
 * The default option. An empty value sends no override, so the book keeps the
 * voice it was created with; the panel never needs to know that voice's id.
 */
const BOOK_VOICE_LABEL = "Book voice";

/**
 * A voice a saved assignment names but the catalog no longer offers. The
 * catalog id (`clone:<uuid>`) is never customer copy, so a clone reads as
 * "Saved voice"; a retired stock row keeps its product name.
 */
function orphanVoiceLabel(id: string): string {
  if (id.startsWith("clone:")) return "Saved voice";
  return stockDisplayName(id) ?? "Saved voice";
}

export function StudioPanel({ jobId }: { jobId: string }) {
  const [data, setData] = useState<StudioPayload | null>(null);
  const [voices, setVoices] = useState<VoiceRow[]>([]);
  const [loadError, setLoadError] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const [byChapter, setByChapter] = useState<Record<string, string>>({});
  const [bySpeaker, setBySpeaker] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    let stopped = false;
    setLoadError(false);
    setData(null);
    setSaved(false);
    setSaveError(null);
    void Promise.all([
      fetch(`/api/jobs/${jobId}/studio`, {
        headers: { accept: "application/json" },
      }).then(async (response) => {
        if (!response.ok) throw new Error(String(response.status));
        return (await response.json()) as StudioPayload;
      }),
      // A missing catalog must not hide the panel: the assignment is still
      // readable and savable, only the pickers have nothing to offer.
      loadScreen<VoicesPayload>(SCREEN_VOICES, "/api/tts/voices").catch(
        () => ({ voices: [] }) as VoicesPayload
      ),
    ])
      .then(([studio, catalog]) => {
        if (stopped) return;
        setData(studio);
        setByChapter(stringMap(studio.assignment?.byChapter));
        setBySpeaker(stringMap(studio.assignment?.bySpeaker));
        setVoices(voicesForMainList(catalog.voices ?? []));
      })
      .catch(() => {
        if (!stopped) setLoadError(true);
      });
    return () => {
      stopped = true;
    };
  }, [jobId, reloadToken]);

  // A voice a book already names stays listed even if the catalog no longer
  // offers it, so a saved assignment is never silently rewritten to the default.
  const known = useMemo(() => new Set(voices.map((voice) => voice.id)), [voices]);
  const extraVoice = (assigned: string | undefined) =>
    assigned && !known.has(assigned) ? assigned : null;

  const entitled = data?.entitled === true;

  const save = async () => {
    if (!entitled || saving) return;
    setSaving(true);
    setSaveError(null);
    setSaved(false);
    try {
      const response = await fetch(`/api/jobs/${jobId}/studio`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ byChapter, bySpeaker }),
      });
      const body = (await response.json().catch(() => ({}))) as {
        error?: unknown;
        assignment?: StudioPayload["assignment"];
      };
      if (response.status === 402) {
        // The server, not the picker, decides the plan. The refused edit is
        // dropped and the read-only panel shows what is actually stored, so a
        // later save cannot carry it past a plan that has changed.
        setByChapter(stringMap(data?.assignment?.byChapter));
        setBySpeaker(stringMap(data?.assignment?.bySpeaker));
        setData((prev) => (prev ? { ...prev, entitled: false } : prev));
        return;
      }
      if (!response.ok) {
        throw new Error(
          typeof body.error === "string" && body.error.trim()
            ? body.error.trim()
            : "Couldn't save. Try again."
        );
      }
      setByChapter(stringMap(body.assignment?.byChapter));
      setBySpeaker(stringMap(body.assignment?.bySpeaker));
      setSaved(true);
    } catch (error) {
      setSaveError(
        error instanceof Error && error.message
          ? error.message
          : "Couldn't save. Try again."
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mx-auto w-full max-w-3xl px-4 pb-20 pt-8 font-sans md:pt-6">
      <Link
        href={`/dashboard/player/${jobId}`}
        prefetch={PREFETCH_SCREEN}
        className="tap inline-flex items-center gap-2 text-xs text-muted-foreground transition-colors hover:text-foreground"
      >
        Book
      </Link>

      <header className="mt-8 space-y-3">
        <h1
          className="font-serif text-4xl tracking-tight text-foreground md:text-5xl"
          style={{ fontWeight: 300 }}
        >
          Studio
        </h1>
        <p className="max-w-md text-sm leading-relaxed text-muted-foreground">
          A different narrator for a chapter, or for a speaker the book names.
        </p>
      </header>

      {loadError ? (
        <div className="mt-10 space-y-3">
          <p role="alert" className="text-sm text-muted-foreground">
            Couldn&apos;t load Studio.
          </p>
          <button
            type="button"
            onClick={() => setReloadToken((n) => n + 1)}
            className="tap text-sm text-muted-foreground transition-colors hover:text-foreground"
          >
            Retry
          </button>
        </div>
      ) : !data ? (
        <p className="mt-10 text-sm text-muted-foreground" aria-busy="true">
          Loading
        </p>
      ) : (
        <div className="mt-10 space-y-12">
          {!entitled ? (
            <p className="text-sm text-muted-foreground">
              <Link
                href="/pricing"
                className="tap underline decoration-foreground/30 underline-offset-4 transition-colors hover:text-foreground"
              >
                Studio is part of Premium
              </Link>
            </p>
          ) : null}

          <section aria-label="Chapters" className="space-y-4">
            <h2 className="font-sans text-[0.7rem] uppercase tracking-[0.18em] text-muted-foreground">
              Chapters
            </h2>
            {data.chapters.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                Chapters appear once the book has been read.
              </p>
            ) : (
              <ul>
                {data.chapters.map((chapter) => {
                  const key = String(chapter.index);
                  const assigned = byChapter[key];
                  const voice = extraVoice(assigned);
                  const title = chapter.title || `Chapter ${chapter.index + 1}`;
                  return (
                    <li key={key} className="py-2">
                      <div className="text-sm">
                        <label
                          htmlFor={`studio-chapter-${key}`}
                          className="block break-words text-muted-foreground"
                        >
                          {title}
                        </label>
                        <select
                          id={`studio-chapter-${key}`}
                          value={assigned ?? ""}
                          disabled={!entitled}
                          onChange={(event) => {
                            setByChapter((prev) =>
                              withChoice(prev, key, event.target.value)
                            );
                            setSaved(false);
                            setSaveError(null);
                          }}
                          className="mt-1 block min-h-11 w-full bg-transparent px-2 text-sm text-foreground disabled:opacity-60"
                        >
                          <option value="">{BOOK_VOICE_LABEL}</option>
                          {voice ? <option value={voice}>{orphanVoiceLabel(voice)}</option> : null}
                          {voices.map((option) => (
                            <option key={option.id} value={option.id}>
                              {voiceLabel(option)}
                            </option>
                          ))}
                        </select>
                      </div>
                      {chapter.sectionCount > 1 ? (
                        <p className="px-2 text-xs text-muted-foreground">
                          {chapter.sectionCount} sections
                        </p>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section aria-label="Speakers" className="space-y-4">
            <h2 className="font-sans text-[0.7rem] uppercase tracking-[0.18em] text-muted-foreground">
              Speakers
            </h2>
            {data.speakers.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                This book does not name its speakers.
              </p>
            ) : (
              <ul>
                {data.speakers.map((speaker) => {
                  const assigned = bySpeaker[speaker];
                  const voice = extraVoice(assigned);
                  return (
                    <li key={speaker} className="py-2">
                      <label
                        htmlFor={speakerId(speaker)}
                        className="block break-words text-sm text-muted-foreground"
                      >
                        {speaker}
                      </label>
                      <select
                        id={speakerId(speaker)}
                        value={assigned ?? ""}
                        disabled={!entitled}
                        onChange={(event) => {
                          setBySpeaker((prev) =>
                            withChoice(prev, speaker, event.target.value)
                          );
                          setSaved(false);
                          setSaveError(null);
                        }}
                        className="mt-1 block min-h-11 w-full bg-transparent px-2 text-sm text-foreground disabled:opacity-60"
                      >
                        <option value="">{BOOK_VOICE_LABEL}</option>
                        {voice ? <option value={voice}>{orphanVoiceLabel(voice)}</option> : null}
                        {voices.map((option) => (
                          <option key={option.id} value={option.id}>
                            {voiceLabel(option)}
                          </option>
                        ))}
                      </select>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {entitled ? (
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                disabled={saving}
                onClick={() => void save()}
                className="tap inline-flex min-h-11 items-center justify-center rounded-lg px-3 text-sm text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
              >
                {saving ? "Saving…" : "Save"}
              </button>
              {saved ? (
                <p role="status" className="text-sm text-muted-foreground">
                  Saved
                </p>
              ) : null}
              {saveError ? (
                <p role="alert" className="text-sm text-destructive">
                  {saveError}
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

