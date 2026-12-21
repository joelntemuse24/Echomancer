"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { StudioSectionActions } from "@/components/studio-section-actions";

type Scope = "section" | "chapter" | "all" | "speaker";

interface StudioSection {
  index: number;
  chapterIndex: number;
  chapterTitle: string | null;
  speaker: string | null;
  text: string;
  voiceId: string | null;
  preDelayMs: number;
  speed: number | null;
  volumeDb: number;
}

interface StudioPayload {
  entitled: boolean;
  assignment: { byChapter: Record<string, string>; bySpeaker: Record<string, string> };
  chapters: Array<{ index: number; title: string | null; speakers: string[]; sectionCount: number }>;
  speakers: string[];
  sections: StudioSection[];
  dialogueStatus: string;
  music: { enabled: boolean; volumeDb: number; duckRatio: number; present: boolean };
  defaultVoiceId: string | null;
}

interface VoiceOption {
  id: string;
  name: string;
}

interface PronunciationEntry {
  id: string;
  phrase: string;
  spoken: string;
  jobId: string | null;
}

export function StudioPanel({
  jobId,
  open,
  onClose,
}: {
  jobId: string;
  open: boolean;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<"cast" | "sections" | "pronounce" | "export" | "music">("cast");
  const [studio, setStudio] = useState<StudioPayload | null>(null);
  const [voices, setVoices] = useState<VoiceOption[]>([]);
  const [entries, setEntries] = useState<PronunciationEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [scope, setScope] = useState<Scope>("chapter");
  const [voiceId, setVoiceId] = useState("");
  const [sectionIndex, setSectionIndex] = useState(0);
  const [chapterIndex, setChapterIndex] = useState(0);
  const [speaker, setSpeaker] = useState("");
  const [delayMs, setDelayMs] = useState(0);
  const [speed, setSpeed] = useState(1);
  const [volumeDb, setVolumeDb] = useState(0);
  const [phrase, setPhrase] = useState("");
  const [spoken, setSpoken] = useState("");
  const [exportFormat, setExportFormat] = useState<"mp3" | "wav">("mp3");
  const [exportPack, setExportPack] = useState<"file" | "zip">("file");
  const [exportSrt, setExportSrt] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const [studioRes, voicesRes, dictRes] = await Promise.all([
      fetch(`/api/jobs/${jobId}/studio`),
      fetch("/api/tts/voices"),
      fetch(`/api/jobs/${jobId}/pronunciation`),
    ]);
    if (!studioRes.ok) throw new Error("Could not open Studio");
    const payload = (await studioRes.json()) as StudioPayload;
    setStudio(payload);
    if (payload.speakers[0]) setSpeaker(payload.speakers[0]);
    let listed: VoiceOption[] = [];
    if (voicesRes.ok) {
      const body = (await voicesRes.json()) as {
        voices?: Array<{ id: string; name?: string; displayName?: string }>;
      };
      listed = (body.voices ?? []).map((voice) => ({
        id: voice.id,
        name: voice.displayName || voice.name || voice.id,
      }));
      setVoices(listed);
    }
    const assigned =
      payload.assignment.byChapter[String(chapterIndex)] || payload.defaultVoiceId || "";
    const listedIds = new Set(listed.map((voice) => voice.id));
    if (assigned && (listedIds.size === 0 || listedIds.has(assigned))) setVoiceId(assigned);
    else if (listed[0]) setVoiceId(listed[0].id);
    if (dictRes.ok) {
      const body = (await dictRes.json()) as { entries: PronunciationEntry[] };
      setEntries(body.entries);
    }
  }, [jobId, chapterIndex]);

  useEffect(() => {
    if (!open) return;
    setError(null);
    void load().catch((err: unknown) => {
      setError(err instanceof Error ? err.message : "Could not open Studio");
    });
  }, [open, load]);

  const selectedSection = studio?.sections.find((section) => section.index === sectionIndex);

  const previewBody = useMemo(
    () => ({
      preview: true,
      scope,
      voiceId,
      sectionIndex,
      chapterIndex,
      speaker,
    }),
    [scope, voiceId, sectionIndex, chapterIndex, speaker]
  );

  useEffect(() => {
    if (!open || !studio?.entitled || !voiceId) return;
    const handle = window.setTimeout(() => {
      void fetch(`/api/jobs/${jobId}/studio`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(previewBody),
      })
        .then(async (response) => {
          if (!response.ok) return;
          const body = (await response.json()) as { label?: string };
          setPreview(body.label ?? null);
        })
        .catch(() => undefined);
    }, 200);
    return () => window.clearTimeout(handle);
  }, [open, studio?.entitled, jobId, previewBody, voiceId]);

  if (!open) return null;

  const save = async (body: Record<string, unknown>) => {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`/api/jobs/${jobId}/studio`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (response.status === 402) {
        setError("Studio is part of Premium.");
        return;
      }
      if (response.status === 409) {
        setError("This book is still generating. Wait until it finishes, then try again.");
        return;
      }
      if (!response.ok) throw new Error("Could not save Studio");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save Studio");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-end justify-center bg-black/50 p-0 pb-[4.5rem] sm:items-center sm:p-6 sm:pb-6">
      <section
        role="dialog"
        aria-labelledby="studio-title"
        className="flex max-h-[calc(92vh-4.5rem)] w-full max-w-2xl flex-col overflow-hidden rounded-t-2xl border border-foreground/10 bg-background shadow-xl sm:max-h-[92vh] sm:rounded-2xl"
      >
        <header className="flex items-center justify-between border-b border-foreground/10 px-5 py-4">
          <div>
            <h2 id="studio-title" className="text-lg font-medium">
              Studio
            </h2>
            <p className="text-xs text-muted-foreground">
              Cast voices, pauses, takes, and export for this book.
            </p>
          </div>
          <button type="button" className="tap text-sm text-muted-foreground hover:text-foreground" onClick={onClose}>
            Close
          </button>
        </header>
        <div role="tablist" aria-label="Studio sections" className="flex gap-3 overflow-x-auto border-b border-foreground/10 px-5 py-2 text-xs">
          {(
            [
              ["cast", "Casting"],
              ["sections", "Sections"],
              ["pronounce", "Pronunciation"],
              ["export", "Export"],
              ["music", "Music"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              className={tab === id ? "text-foreground" : "text-muted-foreground hover:text-foreground"}
              onClick={() => setTab(id)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 text-sm">
          {error ? (
            <p role="alert" className="mb-3 text-destructive">
              {error}
            </p>
          ) : null}
          {!studio ? <p className="text-muted-foreground">Opening Studio…</p> : null}
          {studio && !studio.entitled ? (
            <p className="mb-4 text-muted-foreground">
              Studio casting, takes, and export are part of Premium. You can still read this book’s chapters and speakers.
            </p>
          ) : null}

          {studio && tab === "cast" ? (
            <div className="space-y-4">
              <label className="block space-y-1">
                <span className="text-xs text-muted-foreground">Voice</span>
                <select
                  className="w-full rounded-md border border-foreground/15 bg-background px-3 py-2"
                  value={voiceId}
                  onChange={(event) => setVoiceId(event.target.value)}
                >
                  {voices.map((voice) => (
                    <option key={voice.id} value={voice.id}>
                      {voice.name}
                    </option>
                  ))}
                </select>
              </label>
              <fieldset className="space-y-2">
                <legend className="text-xs text-muted-foreground">Apply to</legend>
                {(
                  [
                    ["section", "This section"],
                    ["chapter", "This chapter"],
                    ["all", "All chapters"],
                    ["speaker", "This speaker"],
                  ] as const
                ).map(([id, label]) => (
                  <label key={id} className="flex items-center gap-2">
                    <input
                      type="radio"
                      name="studio-scope"
                      checked={scope === id}
                      onChange={() => setScope(id)}
                    />
                    {label}
                  </label>
                ))}
              </fieldset>
              {scope === "section" ? (
                <label className="block space-y-1">
                  <span className="text-xs text-muted-foreground">Section</span>
                  <select
                    className="w-full rounded-md border border-foreground/15 bg-background px-3 py-2"
                    value={sectionIndex}
                    onChange={(event) => setSectionIndex(Number(event.target.value))}
                  >
                    {studio.sections.map((section) => (
                      <option key={section.index} value={section.index}>
                        Section {section.index + 1}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
              {scope === "chapter" ? (
                <label className="block space-y-1">
                  <span className="text-xs text-muted-foreground">Chapter</span>
                  <select
                    className="w-full rounded-md border border-foreground/15 bg-background px-3 py-2"
                    value={chapterIndex}
                    onChange={(event) => setChapterIndex(Number(event.target.value))}
                  >
                    {studio.chapters.map((chapter) => (
                      <option key={chapter.index} value={chapter.index}>
                        {chapter.title || `Chapter ${chapter.index + 1}`}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
              {scope === "speaker" ? (
                <label className="block space-y-1">
                  <span className="text-xs text-muted-foreground">Speaker</span>
                  <select
                    className="w-full rounded-md border border-foreground/15 bg-background px-3 py-2"
                    value={speaker}
                    onChange={(event) => setSpeaker(event.target.value)}
                  >
                    {studio.speakers.map((name) => (
                      <option key={name} value={name}>
                        {name}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
              <p className="text-xs text-muted-foreground">
                {preview ?? "Choose a voice to see how many sections will re-render."}
              </p>
              <button
                type="button"
                disabled={busy || !studio.entitled || !voiceId}
                className="tap rounded-md border border-foreground/15 px-3 py-2 disabled:opacity-40"
                onClick={() =>
                  void save({
                    scope,
                    voiceId,
                    sectionIndex,
                    chapterIndex,
                    speaker,
                  })
                }
              >
                Save casting
              </button>
              <button
                type="button"
                disabled={busy || !studio.entitled}
                className="tap ml-3 text-xs text-muted-foreground hover:text-foreground disabled:opacity-40"
                onClick={() => void save({ detectSpeakers: true })}
              >
                {studio.dialogueStatus === "running" ? "Detecting speakers…" : "Detect speakers"}
              </button>
              <ul className="space-y-2 pt-2 text-xs text-muted-foreground">
                {studio.chapters.map((chapter) => (
                  <li key={chapter.index}>
                    {chapter.title || `Chapter ${chapter.index + 1}`} · {chapter.sectionCount} sections
                    {chapter.speakers.length ? ` · ${chapter.speakers.join(", ")}` : ""}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {studio && tab === "sections" ? (
            <div className="space-y-4">
              <label className="block space-y-1">
                <span className="text-xs text-muted-foreground">Section</span>
                <select
                  className="w-full rounded-md border border-foreground/15 bg-background px-3 py-2"
                  value={sectionIndex}
                  onChange={(event) => {
                    const next = Number(event.target.value);
                    setSectionIndex(next);
                    const row = studio.sections.find((section) => section.index === next);
                    setDelayMs(row?.preDelayMs ?? 0);
                    setSpeed(row?.speed ?? 1);
                    setVolumeDb(row?.volumeDb ?? 0);
                  }}
                >
                  {studio.sections.map((section) => (
                    <option key={section.index} value={section.index}>
                      Section {section.index + 1}
                      {section.preDelayMs > 0 ? ` · pause ${(section.preDelayMs / 1000).toFixed(1)}s` : ""}
                    </option>
                  ))}
                </select>
              </label>
              {selectedSection?.preDelayMs ? (
                <p className="text-xs text-muted-foreground">
                  Pause marker: {(selectedSection.preDelayMs / 1000).toFixed(1)}s before this section.
                </p>
              ) : null}
              <label className="block space-y-1">
                <span className="text-xs text-muted-foreground">Pause before section (0–5s)</span>
                <input
                  type="range"
                  min={0}
                  max={5000}
                  step={100}
                  value={delayMs}
                  onChange={(event) => setDelayMs(Number(event.target.value))}
                  className="w-full"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-xs text-muted-foreground">Speed {speed.toFixed(2)}×</span>
                <input
                  type="range"
                  min={0.75}
                  max={1.5}
                  step={0.05}
                  value={speed}
                  onChange={(event) => setSpeed(Number(event.target.value))}
                  className="w-full"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-xs text-muted-foreground">Volume {volumeDb.toFixed(1)} dB</span>
                <input
                  type="range"
                  min={-12}
                  max={6}
                  step={0.5}
                  value={volumeDb}
                  onChange={(event) => setVolumeDb(Number(event.target.value))}
                  className="w-full"
                />
              </label>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={busy || !studio.entitled}
                  className="tap rounded-md border border-foreground/15 px-3 py-2 disabled:opacity-40"
                  onClick={() =>
                    void save({
                      scope: "section",
                      sectionIndex,
                      preDelayMs: delayMs,
                      speed,
                      volumeDb,
                    })
                  }
                >
                  Apply to this section
                </button>
                <button
                  type="button"
                  disabled={busy || !studio.entitled}
                  className="tap rounded-md border border-foreground/15 px-3 py-2 disabled:opacity-40"
                  onClick={() =>
                    void save({
                      scope: "chapter",
                      chapterIndex: selectedSection?.chapterIndex ?? 0,
                      preDelayMs: delayMs,
                      speed,
                      volumeDb,
                    })
                  }
                >
                  Apply to chapter
                </button>
                <button
                  type="button"
                  disabled={busy || !studio.entitled}
                  className="tap rounded-md border border-foreground/15 px-3 py-2 disabled:opacity-40"
                  onClick={() => void save({ scope: "all", preDelayMs: delayMs, speed, volumeDb })}
                >
                  Apply to all
                </button>
                <button
                  type="button"
                  disabled={busy || !studio.entitled}
                  className="tap rounded-md border border-foreground/15 px-3 py-2 disabled:opacity-40"
                  onClick={() => void save({ bulkHeadings: true, preDelayMs: delayMs || 800 })}
                >
                  Pause chapter headings
                </button>
              </div>
              {selectedSection ? (
                <StudioSectionActions jobId={jobId} index={selectedSection.index} />
              ) : null}
            </div>
          ) : null}

          {studio && tab === "pronounce" ? (
            <div className="space-y-3">
              <label className="block space-y-1">
                <span className="text-xs text-muted-foreground">Word or phrase</span>
                <input
                  className="w-full rounded-md border border-foreground/15 bg-background px-3 py-2"
                  value={phrase}
                  onChange={(event) => setPhrase(event.target.value)}
                />
              </label>
              <label className="block space-y-1">
                <span className="text-xs text-muted-foreground">Spoken respelling</span>
                <input
                  className="w-full rounded-md border border-foreground/15 bg-background px-3 py-2"
                  value={spoken}
                  onChange={(event) => setSpoken(event.target.value)}
                />
              </label>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={busy || !studio.entitled || !phrase.trim() || !spoken.trim()}
                  className="tap rounded-md border border-foreground/15 px-3 py-2 disabled:opacity-40"
                  onClick={async () => {
                    setBusy(true);
                    try {
                      const response = await fetch(`/api/jobs/${jobId}/pronunciation`, {
                        method: "POST",
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify({ phrase, spoken }),
                      });
                      if (!response.ok) throw new Error("Could not save pronunciation");
                      setPhrase("");
                      setSpoken("");
                      await load();
                    } catch (err) {
                      setError(err instanceof Error ? err.message : "Could not save pronunciation");
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  Save for this book
                </button>
                <button
                  type="button"
                  disabled={busy || !studio.entitled || !phrase.trim() || !spoken.trim()}
                  className="tap rounded-md border border-foreground/15 px-3 py-2 disabled:opacity-40"
                  onClick={async () => {
                    setBusy(true);
                    try {
                      const response = await fetch("/api/pronunciation", {
                        method: "POST",
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify({ phrase, spoken }),
                      });
                      if (!response.ok) throw new Error("Could not save pronunciation");
                      setPhrase("");
                      setSpoken("");
                      await load();
                    } catch (err) {
                      setError(err instanceof Error ? err.message : "Could not save pronunciation");
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  Save for all books
                </button>
              </div>
              <ul className="space-y-2 text-xs">
                {entries.map((entry) => (
                  <li key={entry.id} className="flex items-center justify-between gap-3">
                    <span>
                      {entry.phrase} → {entry.spoken}
                      {entry.jobId ? "" : " · all books"}
                    </span>
                    <button
                      type="button"
                      className="tap text-muted-foreground hover:text-foreground"
                      onClick={async () => {
                        await fetch(`/api/jobs/${jobId}/pronunciation?id=${entry.id}`, {
                          method: "DELETE",
                        });
                        await load();
                      }}
                    >
                      Remove
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {studio && tab === "export" ? (
            <div className="space-y-3">
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  checked={exportFormat === "mp3"}
                  onChange={() => setExportFormat("mp3")}
                />
                MP3
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  checked={exportFormat === "wav"}
                  onChange={() => setExportFormat("wav")}
                />
                WAV
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  checked={exportPack === "file"}
                  onChange={() => setExportPack("file")}
                />
                Single full-book file
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="radio"
                  checked={exportPack === "zip"}
                  onChange={() => setExportPack("zip")}
                />
                Split per chapter (ZIP)
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={exportSrt}
                  onChange={(event) => setExportSrt(event.target.checked)}
                />
                Include SRT subtitles
              </label>
              <a
                className={`tap inline-flex rounded-md border border-foreground/15 px-3 py-2 ${
                  studio.entitled ? "" : "pointer-events-none opacity-40"
                }`}
                href={`/api/jobs/${jobId}/export?format=${exportFormat}&pack=${exportPack}${
                  exportSrt ? "&srt=1" : ""
                }`}
              >
                Download export
              </a>
              <a
                className={`tap inline-flex rounded-md border border-foreground/15 px-3 py-2 ${
                  studio.entitled ? "" : "pointer-events-none opacity-40"
                }`}
                href={`/api/jobs/${jobId}/export?format=srt`}
              >
                Download SRT only
              </a>
            </div>
          ) : null}

          {studio && tab === "music" ? (
            <div className="space-y-3">
              <p className="text-xs text-muted-foreground">
                Optional. Unset books skip the mix entirely.
              </p>
              <label className="tap inline-flex cursor-pointer rounded-md border border-foreground/15 px-3 py-2">
                {studio.music.present ? "Replace bed audio" : "Upload bed audio"}
                <input
                  type="file"
                  accept="audio/*"
                  className="sr-only"
                  disabled={!studio.entitled}
                  onChange={async (event) => {
                    const file = event.target.files?.[0];
                    if (!file) return;
                    const response = await fetch(`/api/jobs/${jobId}/studio/music`, {
                      method: "POST",
                      headers: { "content-type": file.type || "application/octet-stream" },
                      body: file,
                    });
                    if (!response.ok) {
                      setError("Could not upload that audio file.");
                      return;
                    }
                    await load();
                  }}
                />
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={studio.music.enabled}
                  disabled={!studio.entitled || !studio.music.present}
                  onChange={async (event) => {
                    await fetch(`/api/jobs/${jobId}/studio/music`, {
                      method: "POST",
                      headers: { "content-type": "application/json" },
                      body: JSON.stringify({ enabled: event.target.checked }),
                    });
                    await load();
                  }}
                />
                Mix under narration
              </label>
              <label className="block space-y-1">
                <span className="text-xs text-muted-foreground">
                  Bed volume {studio.music.volumeDb} dB
                </span>
                <input
                  type="range"
                  min={-36}
                  max={0}
                  step={1}
                  className="w-full"
                  defaultValue={studio.music.volumeDb}
                  disabled={!studio.entitled}
                  onMouseUp={async (event) => {
                    await fetch(`/api/jobs/${jobId}/studio/music`, {
                      method: "POST",
                      headers: { "content-type": "application/json" },
                      body: JSON.stringify({
                        volumeDb: Number((event.target as HTMLInputElement).value),
                      }),
                    });
                    await load();
                  }}
                />
              </label>
            </div>
          ) : null}
        </div>
      </section>
    </div>
  );
}
