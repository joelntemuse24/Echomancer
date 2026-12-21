"use client";

import { useEffect, useState } from "react";
import { usePlayback } from "@/components/playback-provider";
import {
  pauseMainPlayer,
  playStudioUrl,
  stopStudioAudition,
} from "@/lib/studio/audition";

interface TakeRow {
  id: string;
  voice: string | null;
  speed: number | null;
  createdAt: number;
  selected: boolean;
  audioUrl: string;
  downloadUrl: string;
}

const actionClass =
  "inline-flex min-h-11 items-center text-xs text-muted-foreground transition-colors hover:text-foreground disabled:opacity-40";

export function StudioSectionActions({
  jobId,
  index,
  quiet = false,
  active = false,
}: {
  jobId: string;
  index: number;
  /** Transcript rows hide the actions until hover, focus, or the active section. */
  quiet?: boolean;
  active?: boolean;
}) {
  const { audioRef } = usePlayback();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [takes, setTakes] = useState<TakeRow[] | null>(null);
  const [playingId, setPlayingId] = useState<string | null>(null);
  const revealed = !quiet || active || open;

  useEffect(() => {
    return () => {
      stopStudioAudition();
    };
  }, []);

  const loadTakes = async () => {
    const response = await fetch(`/api/jobs/${jobId}/sections/${index}/takes`, {
      credentials: "same-origin",
    });
    if (!response.ok) throw new Error("Could not load takes");
    const body = (await response.json()) as { takes: TakeRow[] };
    setTakes(body.takes);
  };

  const stopTake = () => {
    stopStudioAudition();
    setPlayingId(null);
  };

  return (
    <div
      className={`mt-1 flex flex-wrap items-center text-xs text-muted-foreground transition-opacity ${
        revealed
          ? "opacity-100"
          : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-within:opacity-100"
      }`}
    >
      <button
        type="button"
        disabled={busy}
        className={actionClass}
        onClick={async () => {
          setBusy(true);
          setError(null);
          try {
            const response = await fetch(
              `/api/jobs/${jobId}/sections/${index}/regenerate`,
              {
                method: "POST",
                credentials: "same-origin",
                headers: { "content-type": "application/json" },
                body: "{}",
              }
            );
            if (response.status === 402) {
              setError("Studio is part of Premium.");
              return;
            }
            if (!response.ok) throw new Error("Could not regenerate");
          } catch (err) {
            setError(err instanceof Error ? err.message : "Could not regenerate");
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? "Regenerating…" : "Regenerate"}
      </button>
      <span aria-hidden="true" className="px-2 text-muted-foreground/50">
        ·
      </span>
      <button
        type="button"
        className={actionClass}
        onClick={async () => {
          setOpen((value) => !value);
          setError(null);
          try {
            await loadTakes();
          } catch (err) {
            setError(err instanceof Error ? err.message : "Could not load takes");
          }
        }}
      >
        {open ? "Hide takes" : "Take history"}
      </button>
      {error ? (
        <span role="alert" className="basis-full text-xs">
          {error}
        </span>
      ) : null}
      {open && takes ? (
        <ul className="basis-full space-y-1 pt-1">
          {takes.length === 0 ? <li className="min-h-11 content-center">No earlier takes yet.</li> : null}
          {takes.map((take) => (
            <li key={take.id} className="flex flex-wrap items-center text-xs text-muted-foreground">
              <span className="inline-flex min-h-11 items-center">
                {take.selected ? "Active" : "Take"} · {take.voice ?? "book voice"}
                {take.speed != null ? ` · ${take.speed.toFixed(2)}×` : ""}
              </span>
              <span aria-hidden="true" className="px-2 text-muted-foreground/50">
                ·
              </span>
              <button
                type="button"
                className={actionClass}
                onClick={async () => {
                  if (playingId === take.id) {
                    stopTake();
                    return;
                  }
                  pauseMainPlayer(audioRef.current);
                  try {
                    await playStudioUrl(take.audioUrl, {
                      onEnded: () => setPlayingId(null),
                    });
                    setPlayingId(take.id);
                  } catch {
                    setError("Could not play that take");
                    setPlayingId(null);
                  }
                }}
              >
                {playingId === take.id ? "Stop" : "Play"}
              </button>
              <span aria-hidden="true" className="px-2 text-muted-foreground/50">
                ·
              </span>
              <a className={actionClass} href={take.downloadUrl}>
                Download
              </a>
              {!take.selected ? (
                <>
                  <span aria-hidden="true" className="px-2 text-muted-foreground/50">
                    ·
                  </span>
                  <button
                    type="button"
                    className={actionClass}
                    onClick={async () => {
                      const response = await fetch(
                        `/api/jobs/${jobId}/sections/${index}/takes/${take.id}`,
                        { method: "POST" }
                      );
                      if (!response.ok) {
                        setError("Could not select that take");
                        return;
                      }
                      await loadTakes();
                    }}
                  >
                    Use this take
                  </button>
                </>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
