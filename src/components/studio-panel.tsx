"use client";

import Link from "next/link";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { usePlayback } from "@/components/playback-provider";
import { StudioSectionActions } from "@/components/studio-section-actions";
import { InlineSelect } from "@/components/ui/inline-select";
import { Slider } from "@/components/ui/slider";
import {
  pauseMainPlayer,
  playMusicMix,
  playStudioBlob,
  playStudioUrl,
  setMusicBedGain,
  stopStudioAudition,
} from "@/lib/studio/audition";
import {
  invalidateStudioPrefetch,
  prefetchStudio,
} from "@/lib/studio/prefetch";

type Scope = "section" | "chapter" | "all" | "speaker";
type StudioTab = "cast" | "sections" | "pronounce" | "export" | "music";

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
  audioUrl?: string | null;
}

interface SpeakerStat {
  lines: number;
  sections: number;
}

interface StudioPayload {
  entitled: boolean;
  assignment: { byChapter: Record<string, string>; bySpeaker: Record<string, string> };
  chapters: Array<{ index: number; title: string | null; speakers: string[]; sectionCount: number }>;
  speakers: string[];
  speakerStats?: Record<string, SpeakerStat>;
  suggestions?: string[];
  sections: StudioSection[];
  dialogueStatus: string;
  music: { enabled: boolean; volumeDb: number; duckRatio: number; present: boolean };
  defaultVoiceId: string | null;
}

interface VoiceOption {
  id: string;
  name: string;
  group: "Cloned" | "Catalog";
}

interface PronunciationEntry {
  id: string;
  phrase: string;
  spoken: string;
  jobId: string | null;
}

const STUDIO_TRIGGER_ID = "studio-trigger";
const PREMIUM_GATE_ID = "studio-premium-gate";
const TABS: ReadonlyArray<readonly [StudioTab, string, string]> = [
  [
    "cast",
    "Casting",
    "Assign a different narrator to a section, chapter, or dialogue speaker.",
  ],
  [
    "sections",
    "Sections",
    "Adjust pause, speed, and volume for any section, or regenerate a take.",
  ],
  [
    "pronounce",
    "Pronunciation",
    "Fix how names, places, and acronyms are spoken for this book or all books.",
  ],
  [
    "export",
    "Export",
    "Download MP3 or WAV audio, per-chapter ZIPs, or SRT subtitles.",
  ],
  [
    "music",
    "Music",
    "Upload a background track, set its volume, and preview it under narration.",
  ],
];

const quietAction =
  "inline-flex min-h-11 items-center text-sm text-muted-foreground transition-colors hover:text-foreground disabled:opacity-40";
const primaryAction =
  "inline-flex min-h-11 items-center text-sm text-foreground underline underline-offset-4 transition-colors hover:underline disabled:opacity-40";
const actionRow = "flex flex-col gap-3 border-t border-foreground/10 pt-4";
const secondaryRow = "flex flex-wrap items-center gap-x-5 gap-y-1";
const fieldClass =
  "mt-1 block min-h-11 w-full border-b border-foreground/15 bg-transparent text-sm text-foreground outline-none";
const groupLabel = "text-xs uppercase tracking-wide text-muted-foreground";

function formatPause(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

function formatSpeed(speed: number): string {
  return `${speed.toFixed(2)}×`;
}

function formatDb(value: number): string {
  const abs = Math.abs(value).toFixed(1);
  if (value > 0) return `+${abs} dB`;
  if (value < 0) return `−${abs} dB`;
  return "0.0 dB";
}

function sectionAudioUrl(
  jobId: string,
  index: number,
  storedUrl?: string | null
): string {
  if (storedUrl) return storedUrl;
  return `/api/storage/audiobooks/${jobId}/sections/${String(index).padStart(4, "0")}.mp3`;
}

function speakerStatLabel(name: string, stats: SpeakerStat | undefined): string {
  if (!stats) return name;
  const lineWord = stats.lines === 1 ? "line" : "lines";
  const sectionWord = stats.sections === 1 ? "section" : "sections";
  return `${name} · ${stats.lines} ${lineWord} across ${stats.sections} ${sectionWord}`;
}

function StudioSwitch({
  checked,
  onCheckedChange,
  disabled,
  describedBy,
  title,
  children,
}: {
  checked: boolean;
  onCheckedChange: (next: boolean) => void;
  disabled?: boolean;
  describedBy?: string;
  title?: string;
  children: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-describedby={describedBy}
      title={title}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
      className="inline-flex min-h-11 items-center gap-3 text-sm text-foreground disabled:opacity-40"
    >
      <span
        aria-hidden="true"
        className="relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors"
        style={{ background: checked ? "var(--foreground)" : "var(--switch-background)" }}
      >
        <span
          className={`absolute top-0.5 size-4 rounded-full bg-background transition-transform ${
            checked ? "translate-x-4" : "translate-x-0.5"
          }`}
        />
      </span>
      {children}
    </button>
  );
}

function Choice({
  checked,
  onSelect,
  disabled,
  describedBy,
  title,
  children,
}: {
  checked: boolean;
  onSelect: () => void;
  disabled?: boolean;
  describedBy?: string;
  title?: string;
  children: string;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      aria-describedby={describedBy}
      title={title}
      disabled={disabled}
      onClick={onSelect}
      className={`flex min-h-11 w-full items-center text-left text-sm transition-colors disabled:opacity-40 ${
        checked ? "text-foreground" : "text-muted-foreground hover:text-foreground"
      }`}
    >
      {children}
    </button>
  );
}

export function StudioPanel({
  jobId,
  open,
  onClose,
  currentSectionIndex = 0,
  onSeekSection,
  variant = "sheet",
}: {
  jobId: string;
  open: boolean;
  onClose: () => void;
  currentSectionIndex?: number;
  onSeekSection?: (index: number) => void;
  variant?: "sheet" | "workspace";
}) {
  const { audioRef, playing } = usePlayback();
  const [tab, setTab] = useState<StudioTab>("cast");
  const [studio, setStudio] = useState<StudioPayload | null>(null);
  const [voices, setVoices] = useState<VoiceOption[]>([]);
  const [entries, setEntries] = useState<PronunciationEntry[]>([]);
  const [suggestions, setSuggestions] = useState<string[]>([]);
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
  const [musicVolumeDb, setMusicVolumeDb] = useState(0);
  const [busy, setBusy] = useState(false);
  const [audition, setAudition] = useState<string | null>(null);
  const [suggestOpen, setSuggestOpen] = useState(true);
  const sheetRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const spokenRef = useRef<HTMLInputElement>(null);
  const didFocus = useRef(false);
  const syncedOpen = useRef(false);
  const previewArmed = useRef(false);
  const headingId = useId();
  const workspace = variant === "workspace";

  const applyPayload = useCallback(
    (payload: StudioPayload, listed: VoiceOption[], dict: PronunciationEntry[], nextSuggestions: string[]) => {
      setStudio(payload);
      setMusicVolumeDb(payload.music.volumeDb);
      if (payload.speakers[0]) setSpeaker((current) => current || payload.speakers[0]!);
      setVoices(listed);
      const assigned =
        payload.assignment.byChapter[String(chapterIndex)] || payload.defaultVoiceId || "";
      const listedIds = new Set(listed.map((voice) => voice.id));
      if (assigned && (listedIds.size === 0 || listedIds.has(assigned))) setVoiceId(assigned);
      else if (listed[0]) setVoiceId(listed[0].id);
      setEntries(dict);
      setSuggestions(nextSuggestions.length ? nextSuggestions : payload.suggestions ?? []);
    },
    [chapterIndex]
  );

  const load = useCallback(async (fresh = false) => {
    if (fresh) invalidateStudioPrefetch(jobId);
    const packed = await prefetchStudio(jobId);
    const payload = packed.studio as StudioPayload;
    const voiceBody = packed.voices as {
      voices?: Array<{ id: string; name?: string; displayName?: string }>;
    };
    const listed = (voiceBody.voices ?? []).map((voice) => ({
      id: voice.id,
      name: voice.displayName || voice.name || voice.id,
      group: voice.id.startsWith("clone:") ? ("Cloned" as const) : ("Catalog" as const),
    }));
    const dictBody = packed.pronunciation as {
      entries?: PronunciationEntry[];
      suggestions?: string[];
    };
    applyPayload(payload, listed, dictBody.entries ?? [], dictBody.suggestions ?? []);
  }, [jobId, applyPayload]);

  useEffect(() => {
    return () => {
      stopStudioAudition();
    };
  }, []);

  useEffect(() => {
    if (!open) {
      syncedOpen.current = false;
      stopStudioAudition();
      setAudition(null);
      return;
    }
    setError(null);
    previewArmed.current = false;
    void load().catch((err: unknown) => {
      setError(err instanceof Error ? err.message : "Could not open Studio");
    });
  }, [open, load]);

  useEffect(() => {
    if (!open || !studio || syncedOpen.current) return;
    syncedOpen.current = true;
    const index = Number.isInteger(currentSectionIndex) ? currentSectionIndex : 0;
    setSectionIndex(index);
    const row = studio?.sections.find((section) => section.index === index);
    if (row) {
      setChapterIndex(row.chapterIndex);
      setDelayMs(row.preDelayMs);
      setSpeed(row.speed ?? 1);
      setVolumeDb(row.volumeDb);
    }
  }, [open, currentSectionIndex, studio]);

  useEffect(() => {
    if (playing) {
      stopStudioAudition();
      setAudition(null);
    }
  }, [playing]);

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
    if (!syncedOpen.current) return;
    if (!previewArmed.current) {
      previewArmed.current = true;
      setPreview(null);
      return;
    }
    const handle = window.setTimeout(() => {
      void fetch(`/api/jobs/${jobId}/studio`, {
        method: "PUT",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(previewBody),
      })
        .then(async (response) => {
          if (!response.ok) return;
          const body = (await response.json()) as {
            label?: string | null;
            rerenderCount?: number;
          };
          const count = typeof body.rerenderCount === "number" ? body.rerenderCount : 0;
          setPreview(count > 0 ? body.label ?? `Will re-render ${count} ${count === 1 ? "section" : "sections"}` : null);
        })
        .catch(() => undefined);
    }, 200);
    return () => window.clearTimeout(handle);
  }, [open, studio?.entitled, jobId, previewBody, voiceId]);

  useEffect(() => {
    if (workspace) return;
    if (!open) {
      if (didFocus.current) {
        didFocus.current = false;
        document.getElementById(STUDIO_TRIGGER_ID)?.focus();
      }
      return;
    }
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (document.querySelector('[role="listbox"]')) return;
      onClose();
    };
    window.addEventListener("keydown", onKey);
    if (!didFocus.current) {
      didFocus.current = true;
    }
    return () => {
      document.body.style.overflow = previous;
      window.removeEventListener("keydown", onKey);
    };
  }, [open, onClose, workspace]);

  const selectSection = (index: number) => {
    setError(null);
    setSectionIndex(index);
    const row = studio?.sections.find((section) => section.index === index);
    if (row) {
      setChapterIndex(row.chapterIndex);
      setDelayMs(row.preDelayMs);
      setSpeed(row.speed ?? 1);
      setVolumeDb(row.volumeDb);
    }
    onSeekSection?.(index);
  };

  const stopAudition = () => {
    stopStudioAudition();
    setAudition(null);
  };

  const playPreviewClip = async (body: Record<string, unknown>, key: string) => {
    if (audition === key) {
      stopAudition();
      return;
    }
    pauseMainPlayer(audioRef.current);
    setError(null);
    try {
      const response = await fetch(`/api/jobs/${jobId}/studio/preview`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (response.status === 402) {
        setError("Studio is part of Premium.");
        return;
      }
      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(payload.error || "Could not preview that clip");
      }
      const blob = await response.blob();
      await playStudioBlob(blob, {
        playbackRate: 1,
        volumeDb: typeof body.volumeDb === "number" ? body.volumeDb : 0,
        onEnded: () => setAudition(null),
      });
      setAudition(key);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not preview that clip");
      setAudition(null);
    }
  };

  if (!open) return null;

  const locked = Boolean(studio && !studio.entitled);
  const lockTitle = locked ? "Studio is part of Premium" : undefined;
  const lockDescribedBy = locked ? PREMIUM_GATE_ID : undefined;

  const save = async (body: Record<string, unknown>) => {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`/api/jobs/${jobId}/studio`, {
        method: "PUT",
        credentials: "same-origin",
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
      await load(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save Studio");
    } finally {
      setBusy(false);
    }
  };

  const moveTab = (direction: -1 | 1) => {
    const index = TABS.findIndex(([id]) => id === tab);
    const next = (index + direction + TABS.length) % TABS.length;
    const nextTab = TABS[next]![0];
    stopAudition();
    setError(null);
    setTab(nextTab);
    tabRefs.current[next]?.focus();
  };

  const voiceOptions = voices.map((voice) => ({
    value: voice.id,
    label: voice.name,
    group: voice.group,
  }));

  return (
    <div
      ref={sheetRef}
      id="studio-sheet"
      role={workspace ? "region" : "dialog"}
      aria-modal={workspace ? undefined : true}
      aria-labelledby={headingId}
      className={
        workspace
          ? "w-full bg-background"
          : "fixed inset-x-0 top-16 bottom-[73px] z-40 overflow-y-auto overscroll-contain bg-background md:bottom-0 md:left-auto md:w-[28rem] md:border-l md:border-foreground/15"
      }
    >
      <div
        className={
          workspace
            ? "flex items-center justify-between"
            : "sticky top-0 z-10 flex items-center justify-between bg-background px-4"
        }
      >
        <h2 id={headingId} className="font-serif text-2xl tracking-tight">
          {workspace ? "Tools" : "Studio"}
        </h2>
        {workspace ? null : (
          <button
            type="button"
            data-sheet-close=""
            onClick={onClose}
            className="inline-flex min-h-11 items-center px-2 text-sm text-muted-foreground transition-colors hover:text-foreground"
          >
            Close
          </button>
        )}
      </div>
      <div
        role="tablist"
        aria-label="Studio sections"
        className={`flex gap-3 overflow-x-auto border-b border-foreground/10 sm:gap-4 ${workspace ? "" : "px-4"}`}
        onKeyDown={(event) => {
          if (event.key === "ArrowRight") {
            event.preventDefault();
            moveTab(1);
          } else if (event.key === "ArrowLeft") {
            event.preventDefault();
            moveTab(-1);
          }
        }}
      >
        {TABS.map(([id, label], index) => (
          <button
            key={id}
            ref={(node) => {
              tabRefs.current[index] = node;
            }}
            type="button"
            role="tab"
            id={`studio-tab-${id}`}
            aria-selected={tab === id}
            aria-controls={`studio-panel-${id}`}
            tabIndex={tab === id ? 0 : -1}
            className={`inline-flex min-h-11 items-center text-sm transition-colors hover:text-foreground ${
              tab === id
                ? "border-b border-foreground text-foreground"
                : "border-b border-transparent text-muted-foreground"
            }`}
            onClick={() => {
              if (id !== tab) {
                stopAudition();
                setError(null);
              }
              setTab(id);
            }}
          >
            {label}
          </button>
        ))}
      </div>
      <div className={`space-y-6 py-6 text-sm ${workspace ? "" : "px-4"}`}>
        {error ? (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        ) : null}
        {!studio ? <p className="text-muted-foreground">Opening Studio…</p> : null}
        {studio && !studio.entitled ? (
          <div id={PREMIUM_GATE_ID} className="space-y-3 border-b border-foreground/10 pb-6">
            <h3 className="font-serif text-lg tracking-tight">Studio is part of Premium</h3>
            <p className="text-sm text-muted-foreground">
              You can read this book’s chapters and speakers. Saving a cast, take, or export needs Premium.
            </p>
            <Link
              href="/pricing"
              className="inline-flex min-h-11 items-center text-sm text-[var(--copper)] underline-offset-4 hover:underline"
            >
              See plans
            </Link>
          </div>
        ) : null}

        {studio && tab === "cast" ? (
          <div id="studio-panel-cast" role="tabpanel" aria-labelledby="studio-tab-cast" className="space-y-6">
            <p className="text-sm text-muted-foreground">{TABS[0]![2]}</p>
            <InlineSelect
              label="Voice"
              value={voiceId}
              serif
              options={voiceOptions}
              onChange={(next) => {
                setError(null);
                setVoiceId(next);
              }}
            />
            <fieldset className="space-y-1">
              <legend className={groupLabel}>Apply to</legend>
              <div role="radiogroup" aria-label="Apply to" className="flex flex-col">
                {(
                  [
                    ["section", "This section"],
                    ["chapter", "This chapter"],
                    ["all", "All chapters"],
                    ["speaker", "This speaker"],
                  ] as const
                ).map(([id, label]) => (
                  <Choice key={id} checked={scope === id} onSelect={() => setScope(id)}>
                    {label}
                  </Choice>
                ))}
              </div>
            </fieldset>
            {scope === "section" ? (
              <InlineSelect
                label="Section"
                value={String(sectionIndex)}
                options={studio.sections.map((section) => ({
                  value: String(section.index),
                  label: `Section ${section.index + 1}`,
                }))}
                onChange={(next) => selectSection(Number(next))}
              />
            ) : null}
            {scope === "chapter" ? (
              <InlineSelect
                label="Chapter"
                value={String(chapterIndex)}
                options={studio.chapters.map((chapter) => ({
                  value: String(chapter.index),
                  label: chapter.title || `Chapter ${chapter.index + 1}`,
                }))}
                onChange={(next) => {
                  const chapter = Number(next);
                  setChapterIndex(chapter);
                  const first = studio.sections.find((section) => section.chapterIndex === chapter);
                  if (first) selectSection(first.index);
                }}
              />
            ) : null}
            {scope === "speaker" ? (
              <>
                <InlineSelect
                  label="Speaker"
                  value={speaker}
                  options={studio.speakers.map((name) => ({
                    value: name,
                    label: speakerStatLabel(name, studio.speakerStats?.[name]),
                  }))}
                  onChange={(next) => {
                    setError(null);
                    setSpeaker(next);
                  }}
                />
                {studio.speakerStats?.[speaker] ? (
                  <p className="text-xs text-muted-foreground">
                    {speakerStatLabel(speaker, studio.speakerStats[speaker])}
                  </p>
                ) : null}
              </>
            ) : null}
            {preview ? <p className="text-xs text-muted-foreground">{preview}</p> : null}
            <div className={actionRow}>
              <button
                type="button"
                disabled={busy || locked || !voiceId}
                title={lockTitle}
                aria-describedby={lockDescribedBy}
                className={primaryAction}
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
              <div className={secondaryRow}>
                <button
                  type="button"
                  disabled={busy || locked || !voiceId}
                  title={lockTitle}
                  aria-describedby={lockDescribedBy}
                  className={quietAction}
                  onClick={() =>
                    void playPreviewClip(
                      { sectionIndex, voiceId, speed, volumeDb },
                      "cast-preview"
                    )
                  }
                >
                  {audition === "cast-preview" ? "Stop preview" : "Preview"}
                </button>
                <button
                  type="button"
                  disabled={busy || locked}
                  title={lockTitle}
                  aria-describedby={lockDescribedBy}
                  className={quietAction}
                  onClick={() => void save({ detectSpeakers: true })}
                >
                  {studio.dialogueStatus === "running" ? "Detecting speakers…" : "Detect speakers"}
                </button>
              </div>
            </div>
            <ul className="space-y-2 text-xs text-muted-foreground">
              {studio.chapters.map((chapter) => (
                <li key={chapter.index}>
                  <button
                    type="button"
                    className="inline-flex min-h-11 items-center text-left text-xs text-muted-foreground transition-colors hover:text-foreground"
                    onClick={() => {
                      setChapterIndex(chapter.index);
                      const first = studio.sections.find(
                        (section) => section.chapterIndex === chapter.index
                      );
                      if (first) selectSection(first.index);
                    }}
                  >
                    {chapter.title || `Chapter ${chapter.index + 1}`} · {chapter.sectionCount} sections
                    {chapter.speakers.length ? ` · ${chapter.speakers.join(", ")}` : ""}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {studio && tab === "sections" ? (
          <div id="studio-panel-sections" role="tabpanel" aria-labelledby="studio-tab-sections" className="space-y-6">
            <p className="text-sm text-muted-foreground">{TABS[1]![2]}</p>
            <InlineSelect
              label="Section"
              value={String(sectionIndex)}
              options={studio.sections.map((section) => ({
                value: String(section.index),
                label: `Section ${section.index + 1}${
                  section.preDelayMs > 0 ? ` · pause ${(section.preDelayMs / 1000).toFixed(1)}s` : ""
                }`,
              }))}
              onChange={(next) => selectSection(Number(next))}
            />
            {selectedSection?.preDelayMs ? (
              <p className="text-xs text-muted-foreground">
                Pause marker: {(selectedSection.preDelayMs / 1000).toFixed(1)}s before this section.
              </p>
            ) : null}
            <div className="space-y-2">
              <div className="flex items-baseline justify-between gap-3">
                <span className={groupLabel}>Pause before section</span>
                <span className="tabular-nums text-xs text-muted-foreground">{formatPause(delayMs)}</span>
              </div>
              <Slider
                aria-label="Pause before section"
                valueText={formatPause(delayMs)}
                min={0}
                max={5000}
                step={100}
                value={[delayMs]}
                disabled={locked}
                aria-describedby={lockDescribedBy}
                title={lockTitle}
                onValueChange={(next) => setDelayMs(next[0] ?? 0)}
              />
            </div>
            <div className="space-y-2">
              <div className="flex items-baseline justify-between gap-3">
                <span className={groupLabel}>Speed</span>
                <span className="tabular-nums text-xs text-muted-foreground">{formatSpeed(speed)}</span>
              </div>
              <Slider
                aria-label="Speed"
                valueText={formatSpeed(speed)}
                min={0.75}
                max={1.5}
                step={0.05}
                value={[speed]}
                disabled={locked}
                aria-describedby={lockDescribedBy}
                title={lockTitle}
                onValueChange={(next) => setSpeed(next[0] ?? 1)}
              />
            </div>
            <div className="space-y-2">
              <div className="flex items-baseline justify-between gap-3">
                <span className={groupLabel}>Volume</span>
                <span className="tabular-nums text-xs text-muted-foreground">{formatDb(volumeDb)}</span>
              </div>
              <Slider
                aria-label="Volume"
                valueText={formatDb(volumeDb)}
                min={-12}
                max={6}
                step={0.5}
                value={[volumeDb]}
                disabled={locked}
                aria-describedby={lockDescribedBy}
                title={lockTitle}
                onValueChange={(next) => setVolumeDb(next[0] ?? 0)}
              />
            </div>
            <div className={actionRow}>
              <button
                type="button"
                disabled={busy || locked}
                title={lockTitle}
                aria-describedby={lockDescribedBy}
                className={primaryAction}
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
                Apply changes
              </button>
              <div className={secondaryRow}>
                <button
                  type="button"
                  disabled={busy || locked || !selectedSection}
                  title={lockTitle}
                  aria-describedby={lockDescribedBy}
                  className={quietAction}
                  onClick={async () => {
                    setError(null);
                    if (audition === "section-preview") {
                      stopAudition();
                      return;
                    }
                    const savedVoice = selectedSection?.voiceId || studio.defaultVoiceId || "";
                    const voiceChanged = Boolean(voiceId && savedVoice && voiceId !== savedVoice);
                    pauseMainPlayer(audioRef.current);
                    if (!voiceChanged) {
                      try {
                        await playStudioUrl(
                          sectionAudioUrl(jobId, sectionIndex, selectedSection?.audioUrl),
                          {
                            playbackRate: speed,
                            volumeDb,
                            onEnded: () => setAudition(null),
                          }
                        );
                        setAudition("section-preview");
                      } catch {
                        setError("Could not preview that section");
                      }
                      return;
                    }
                    await playPreviewClip(
                      { sectionIndex, voiceId, speed, volumeDb },
                      "section-preview"
                    );
                  }}
                >
                  {audition === "section-preview" ? "Stop preview" : "Preview"}
                </button>
                <button
                  type="button"
                  disabled={busy || locked}
                  title={lockTitle}
                  aria-describedby={lockDescribedBy}
                  className={quietAction}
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
                  disabled={busy || locked}
                  title={lockTitle}
                  aria-describedby={lockDescribedBy}
                  className={quietAction}
                  onClick={() => void save({ scope: "all", preDelayMs: delayMs, speed, volumeDb })}
                >
                  Apply to all
                </button>
                <button
                  type="button"
                  disabled={busy || locked}
                  title={lockTitle}
                  aria-describedby={lockDescribedBy}
                  className={quietAction}
                  onClick={() => void save({ bulkHeadings: true, preDelayMs: delayMs || 800 })}
                >
                  Pause chapter headings
                </button>
              </div>
            </div>
            {selectedSection ? (
              <StudioSectionActions jobId={jobId} index={selectedSection.index} />
            ) : null}
          </div>
        ) : null}

        {studio && tab === "pronounce" ? (
          <div id="studio-panel-pronounce" role="tabpanel" aria-labelledby="studio-tab-pronounce" className="space-y-6">
            <p className="text-sm text-muted-foreground">{TABS[2]![2]}</p>
            <label className="block">
              <span className={groupLabel}>Word or phrase</span>
              <input
                className={fieldClass}
                value={phrase}
                disabled={locked}
                title={lockTitle}
                aria-describedby={lockDescribedBy}
                onChange={(event) => setPhrase(event.target.value)}
              />
            </label>
            <label className="block">
              <span className={groupLabel}>Spoken respelling</span>
              <input
                ref={spokenRef}
                className={fieldClass}
                value={spoken}
                disabled={locked}
                title={lockTitle}
                aria-describedby={lockDescribedBy}
                onChange={(event) => setSpoken(event.target.value)}
              />
            </label>
            {suggestions.length > 0 ? (
              <div className="space-y-2">
                <button
                  type="button"
                  className={quietAction}
                  onClick={() => setSuggestOpen((value) => !value)}
                >
                  {suggestOpen ? "Hide suggestions" : "Suggested from this book"}
                </button>
                {suggestOpen ? (
                  <div className="flex flex-wrap gap-x-4">
                    {suggestions.map((term) => (
                      <button
                        key={term}
                        type="button"
                        className={quietAction}
                        disabled={locked}
                        title={lockTitle}
                        aria-describedby={lockDescribedBy}
                        onClick={() => {
                          setPhrase(term);
                          spokenRef.current?.focus();
                        }}
                      >
                        {term}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
            <div className={actionRow}>
              <button
                type="button"
                disabled={busy || locked || !phrase.trim() || !spoken.trim()}
                title={lockTitle}
                aria-describedby={lockDescribedBy}
                className={primaryAction}
                onClick={async () => {
                  setBusy(true);
                  try {
                    const response = await fetch(`/api/jobs/${jobId}/pronunciation`, {
                      method: "POST",
                      credentials: "same-origin",
                      headers: { "content-type": "application/json" },
                      body: JSON.stringify({ phrase, spoken }),
                    });
                    if (!response.ok) throw new Error("Could not save pronunciation");
                    setPhrase("");
                    setSpoken("");
                    await load(true);
                  } catch (err) {
                    setError(err instanceof Error ? err.message : "Could not save pronunciation");
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Save for this book
              </button>
              <div className={secondaryRow}>
              <button
                type="button"
                disabled={busy || locked || !spoken.trim()}
                title={lockTitle}
                aria-describedby={lockDescribedBy}
                className={quietAction}
                onClick={() =>
                  void playPreviewClip(
                    {
                      spoken: spoken.trim(),
                      voiceId: studio.defaultVoiceId || voiceId,
                    },
                    "pronounce-draft"
                  )
                }
              >
                {audition === "pronounce-draft" ? "Stop" : "Test"}
              </button>
              <button
                type="button"
                disabled={busy || locked || !phrase.trim() || !spoken.trim()}
                title={lockTitle}
                aria-describedby={lockDescribedBy}
                className={quietAction}
                onClick={async () => {
                  setBusy(true);
                  try {
                    const response = await fetch("/api/pronunciation", {
                      method: "POST",
                      credentials: "same-origin",
                      headers: { "content-type": "application/json" },
                      body: JSON.stringify({ phrase, spoken }),
                    });
                    if (!response.ok) throw new Error("Could not save pronunciation");
                    setPhrase("");
                    setSpoken("");
                    await load(true);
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
            </div>
            <ul className="space-y-1 text-sm">
              {entries.map((entry) => (
                <li key={entry.id} className="flex items-center justify-between gap-3 border-b border-foreground/10">
                  <span>
                    {entry.phrase} → {entry.spoken}
                    {entry.jobId ? "" : " · all books"}
                  </span>
                  <span className="flex items-center">
                    <button
                      type="button"
                      className={quietAction}
                      disabled={locked}
                      title={lockTitle}
                      aria-describedby={lockDescribedBy}
                      onClick={() =>
                        void playPreviewClip(
                          {
                            spoken: entry.spoken,
                            voiceId: studio.defaultVoiceId || voiceId,
                          },
                          `pronounce-${entry.id}`
                        )
                      }
                    >
                      {audition === `pronounce-${entry.id}` ? "Stop" : "Test"}
                    </button>
                    <button
                      type="button"
                      className={quietAction}
                      disabled={locked}
                      title={lockTitle}
                      aria-describedby={lockDescribedBy}
                      onClick={async () => {
                        await fetch(`/api/jobs/${jobId}/pronunciation?id=${entry.id}`, {
                          method: "DELETE",
                          credentials: "same-origin",
                        });
                        await load(true);
                      }}
                    >
                      Remove
                    </button>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {studio && tab === "export" ? (
          <div id="studio-panel-export" role="tabpanel" aria-labelledby="studio-tab-export" className="space-y-6">
            <p className="text-sm text-muted-foreground">{TABS[3]![2]}</p>
            <fieldset>
              <legend className={groupLabel}>Format</legend>
              <div role="radiogroup" aria-label="Format">
                <Choice
                  checked={exportFormat === "mp3"}
                  disabled={locked}
                  title={lockTitle}
                  describedBy={lockDescribedBy}
                  onSelect={() => setExportFormat("mp3")}
                >
                  MP3
                </Choice>
                <Choice
                  checked={exportFormat === "wav"}
                  disabled={locked}
                  title={lockTitle}
                  describedBy={lockDescribedBy}
                  onSelect={() => setExportFormat("wav")}
                >
                  WAV
                </Choice>
              </div>
            </fieldset>
            <fieldset>
              <legend className={groupLabel}>Pack</legend>
              <div role="radiogroup" aria-label="Pack">
                <Choice
                  checked={exportPack === "file"}
                  disabled={locked}
                  title={lockTitle}
                  describedBy={lockDescribedBy}
                  onSelect={() => setExportPack("file")}
                >
                  Single full-book file
                </Choice>
                <Choice
                  checked={exportPack === "zip"}
                  disabled={locked}
                  title={lockTitle}
                  describedBy={lockDescribedBy}
                  onSelect={() => setExportPack("zip")}
                >
                  Split per chapter (ZIP)
                </Choice>
              </div>
            </fieldset>
            <StudioSwitch
              checked={exportSrt}
              disabled={locked}
              title={lockTitle}
              describedBy={lockDescribedBy}
              onCheckedChange={setExportSrt}
            >
              Include SRT subtitles
            </StudioSwitch>
            <div className={actionRow}>
              {locked ? (
                <span
                  className={`${primaryAction} opacity-40`}
                  title={lockTitle}
                  aria-describedby={lockDescribedBy}
                >
                  Download export
                </span>
              ) : (
                <a
                  className={primaryAction}
                  href={`/api/jobs/${jobId}/export?format=${exportFormat}&pack=${exportPack}${
                    exportSrt ? "&srt=1" : ""
                  }`}
                >
                  Download export
                </a>
              )}
              {locked ? (
                <span
                  className={`${quietAction} opacity-40`}
                  title={lockTitle}
                  aria-describedby={lockDescribedBy}
                >
                  Download SRT only
                </span>
              ) : (
                <a className={quietAction} href={`/api/jobs/${jobId}/export?format=srt`}>
                  Download SRT only
                </a>
              )}
            </div>
          </div>
        ) : null}

        {studio && tab === "music" ? (
          <div id="studio-panel-music" role="tabpanel" aria-labelledby="studio-tab-music" className="space-y-6">
            <p className="text-sm text-muted-foreground">{TABS[4]![2]}</p>
            {!studio.music.present ? (
              <p className="text-sm text-muted-foreground">
                Upload a background audio track to mix under narration and preview it live.
              </p>
            ) : null}
            <div className="border-t border-foreground/10 pt-4">
              <label
                className={`${primaryAction} cursor-pointer ${locked ? "pointer-events-none opacity-40" : ""}`}
                title={lockTitle}
                aria-describedby={lockDescribedBy}
              >
                {studio.music.present ? "Replace background track" : "Upload background track"}
                <input
                  type="file"
                  accept="audio/*"
                  className="sr-only"
                  disabled={locked}
                  onChange={async (event) => {
                    const file = event.target.files?.[0];
                    if (!file) return;
                    const response = await fetch(`/api/jobs/${jobId}/studio/music`, {
                      method: "POST",
                      credentials: "same-origin",
                      headers: { "content-type": file.type || "application/octet-stream" },
                      body: file,
                    });
                    if (!response.ok) {
                      setError("Could not upload that audio file.");
                      return;
                    }
                    await load(true);
                  }}
                />
              </label>
            </div>
            <StudioSwitch
              checked={studio.music.enabled}
              disabled={locked || !studio.music.present}
              title={lockTitle}
              describedBy={lockDescribedBy}
              onCheckedChange={async (next) => {
                await fetch(`/api/jobs/${jobId}/studio/music`, {
                  method: "POST",
                  credentials: "same-origin",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({ enabled: next }),
                });
                await load(true);
              }}
            >
              Mix under narration
            </StudioSwitch>
            <div className="space-y-2">
              <div className="flex items-baseline justify-between gap-3">
                <span className={groupLabel}>Bed volume</span>
                <span className="tabular-nums text-xs text-muted-foreground">{formatDb(musicVolumeDb)}</span>
              </div>
              <Slider
                aria-label="Bed volume"
                valueText={formatDb(musicVolumeDb)}
                min={-36}
                max={0}
                step={1}
                value={[musicVolumeDb]}
                disabled={locked}
                aria-describedby={lockDescribedBy}
                title={lockTitle}
                onValueChange={(next) => {
                  const value = next[0] ?? 0;
                  setMusicVolumeDb(value);
                  setMusicBedGain(value);
                }}
                onValueCommit={async (next) => {
                  await fetch(`/api/jobs/${jobId}/studio/music`, {
                    method: "POST",
                    credentials: "same-origin",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ volumeDb: next[0] ?? 0 }),
                  });
                  await load(true);
                }}
              />
            </div>
            {studio.music.present ? (
              <div className={actionRow}>
                <button
                  type="button"
                  disabled={locked}
                  title={lockTitle}
                  aria-describedby={lockDescribedBy}
                  className={primaryAction}
                  onClick={async () => {
                    setError(null);
                    if (audition === "music-mix") {
                      stopAudition();
                      return;
                    }
                    pauseMainPlayer(audioRef.current);
                    try {
                      await playMusicMix({
                        narrationUrl: sectionAudioUrl(
                          jobId,
                          sectionIndex,
                          selectedSection?.audioUrl
                        ),
                        bedUrl: `/api/jobs/${jobId}/studio/music/audio`,
                        bedVolumeDb: musicVolumeDb,
                        onEnded: () => setAudition(null),
                      });
                      setAudition("music-mix");
                    } catch {
                      setError("Could not preview that mix");
                      setAudition(null);
                    }
                  }}
                >
                  {audition === "music-mix" ? "Stop preview" : "Preview mix"}
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
