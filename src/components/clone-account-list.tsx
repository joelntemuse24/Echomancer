"use client";

import { Loader2, Pencil, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { userFriendlyError } from "@/lib/errors-ui";
import { SCREEN_VOICES, invalidateScreen } from "@/lib/nav/screen-cache";
import { updateCloneVoice } from "@/lib/upload-client";
import { VOICE_PATH } from "@/lib/ux-copy";

type CloneRow = {
  id: string;
  displayName?: string;
  friendlyName?: string;
};

function cloneName(row: CloneRow): string {
  return row.friendlyName || row.displayName || "Voice";
}

/** Rename and delete for the signed-in account. Same routes as the voice list. */
export function CloneAccountList({ onChange }: { onChange?: () => void }) {
  const [clones, setClones] = useState<CloneRow[] | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const renameCancelRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch("/api/tts/clones");
        const data = (await res.json().catch(() => ({}))) as { clones?: CloneRow[] };
        if (!cancelled) setClones(res.ok && Array.isArray(data.clones) ? data.clones : []);
      } catch {
        if (!cancelled) setClones([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  if (!clones || clones.length === 0) return null;

  const saveRename = async (row: CloneRow) => {
    if (renameCancelRef.current) {
      renameCancelRef.current = false;
      setRenamingId(null);
      return;
    }
    const next = renameDraft.replace(/\s+/g, " ").trim();
    setRenamingId(null);
    if (!next || next === cloneName(row)) return;
    try {
      const updated = await updateCloneVoice(row.id, { title: next });
      const name = updated.displayName || next;
      setClones((prev) =>
        (prev ?? []).map((item) =>
          item.id === row.id ? { ...item, displayName: name, friendlyName: name } : item
        )
      );
      invalidateScreen(SCREEN_VOICES);
      onChange?.();
    } catch (err) {
      toast.error(
        userFriendlyError(err instanceof Error ? err.message : "Couldn't rename. Try again.")
      );
    }
  };

  const deleteClone = async (row: CloneRow) => {
    const name = cloneName(row);
    if (!window.confirm(`Delete ${name}? Books already made with it stay.`)) return;
    setDeletingId(row.id);
    try {
      const res = await fetch(`/api/tts/clones/${encodeURIComponent(row.id)}`, {
        method: "DELETE",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || "Couldn't delete that clone. Try again.");
      }
      toast.success("Clone removed.");
      setClones((prev) => (prev ?? []).filter((item) => item.id !== row.id));
      invalidateScreen(SCREEN_VOICES);
      onChange?.();
    } catch (err) {
      toast.error(
        userFriendlyError(
          err instanceof Error ? err.message : "Couldn't delete that clone. Try again."
        )
      );
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <section aria-label={VOICE_PATH.yourVoices} className="space-y-3">
      <h2 className="font-serif text-2xl font-light tracking-tight">{VOICE_PATH.yourVoices}</h2>
      <ul>
        {clones.map((row) => {
          const name = cloneName(row);
          return (
            <li key={row.id} className="flex items-center gap-1 py-2">
              {renamingId === row.id ? (
                <input
                  autoFocus
                  value={renameDraft}
                  maxLength={80}
                  aria-label="Voice name"
                  onChange={(event) => setRenameDraft(event.target.value)}
                  onFocus={(event) => event.currentTarget.select()}
                  onBlur={() => void saveRename(row)}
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
                  className="min-w-0 flex-1 bg-transparent font-serif text-lg"
                />
              ) : (
                <span className="min-w-0 flex-1 break-words font-serif text-lg font-light">{name}</span>
              )}
              {renamingId !== row.id ? (
                <button
                  type="button"
                  aria-label={`Rename ${name}`}
                  onClick={() => {
                    renameCancelRef.current = false;
                    setRenameDraft(name);
                    setRenamingId(row.id);
                  }}
                  className="inline-flex h-11 w-11 shrink-0 items-center justify-center text-muted-foreground hover:text-foreground"
                >
                  <Pencil aria-hidden="true" className="h-3.5 w-3.5" />
                </button>
              ) : null}
              <button
                type="button"
                disabled={deletingId === row.id}
                onClick={() => void deleteClone(row)}
                className="inline-flex h-11 w-11 shrink-0 items-center justify-center text-muted-foreground hover:text-foreground disabled:opacity-30"
                aria-label={`Delete ${name}`}
              >
                {deletingId === row.id ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Trash2 className="h-3.5 w-3.5" />
                )}
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
