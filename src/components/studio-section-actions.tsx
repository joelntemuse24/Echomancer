"use client";

import { useState } from "react";

interface TakeRow {
  id: string;
  voice: string | null;
  speed: number | null;
  createdAt: number;
  selected: boolean;
  audioUrl: string;
  downloadUrl: string;
}

export function StudioSectionActions({
  jobId,
  index,
}: {
  jobId: string;
  index: number;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [takes, setTakes] = useState<TakeRow[] | null>(null);
  const [previewId, setPreviewId] = useState<string | null>(null);

  const loadTakes = async () => {
    const response = await fetch(`/api/jobs/${jobId}/sections/${index}/takes`);
    if (!response.ok) throw new Error("Could not load takes");
    const body = (await response.json()) as { takes: TakeRow[] };
    setTakes(body.takes);
  };

  return (
    <div className="mt-2 flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground">
      <button
        type="button"
        disabled={busy}
        className="tap hover:text-foreground disabled:opacity-40"
        onClick={async () => {
          setBusy(true);
          setError(null);
          try {
            const response = await fetch(
              `/api/jobs/${jobId}/sections/${index}/regenerate`,
              { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }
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
      <button
        type="button"
        className="tap hover:text-foreground"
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
      {error ? <span role="alert">{error}</span> : null}
      {open && takes ? (
        <ul className="basis-full space-y-1 pt-1">
          {takes.length === 0 ? <li>No earlier takes yet.</li> : null}
          {takes.map((take) => (
            <li key={take.id} className="flex flex-wrap items-center gap-2">
              <span>
                {take.selected ? "Active" : "Take"} · {take.voice ?? "book voice"}
                {take.speed != null ? ` · ${take.speed.toFixed(2)}×` : ""}
              </span>
              <button
                type="button"
                className="tap hover:text-foreground"
                onClick={() => setPreviewId(take.id)}
              >
                Play
              </button>
              <a className="tap hover:text-foreground" href={take.downloadUrl}>
                Download
              </a>
              {!take.selected ? (
                <button
                  type="button"
                  className="tap hover:text-foreground"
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
              ) : null}
              {previewId === take.id ? (
                <audio className="h-8" controls src={take.audioUrl} />
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
