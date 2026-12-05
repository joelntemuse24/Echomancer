"use client";

import { ArrowLeft, Folder, FolderPlus, Headphones } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { onScreenCacheReset } from "@/lib/nav/screen-cache";

type FolderItem = { id: string; name: string };
type FolderData = { folders: FolderItem[]; assignments: { id: string; folder_id: string }[] };
type FolderAction =
  | { action: "create"; name: string }
  | { action: "rename"; id: string; name: string }
  | { action: "remove"; id: string }
  | { action: "move"; id: string | null; jobs: string[] };
const EMPTY: FolderData = { folders: [], assignments: [] };
const URL = "/api/library/folders";
const control = "inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border border-border px-3 text-sm hover:bg-accent disabled:opacity-50";

export function useLibraryFolders() {
  const [data, setData] = useState(EMPTY);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const controller = useRef<AbortController | null>(null);

  async function request(command?: FolderAction) {
    if (controller.current) return false;
    const pending = new AbortController();
    controller.current = pending;
    if (command) setBusy(true);
    setError("");
    try {
      const response = await fetch(URL, {
        signal: pending.signal,
        ...(command ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(command),
        } : {}),
      });
      if (!response.ok) throw new Error(String(response.status));
      const result: FolderData = await response.json();
      if (pending.signal.aborted) return false;
      setData(result);
      setReady(true);
      return true;
    } catch {
      if (!pending.signal.aborted) setError(command ? "Couldn’t save your folder changes. Try again." : "Couldn’t load folders.");
      return false;
    } finally {
      if (controller.current === pending) {
        controller.current = null;
        setBusy(false);
      }
    }
  }

  useEffect(() => {
    void request();
    const unsubscribe = onScreenCacheReset(() => {
      controller.current?.abort();
      controller.current = null;
      setData(EMPTY);
      setReady(false);
      setBusy(false);
      void request();
    });
    return () => {
      unsubscribe();
      controller.current?.abort();
      controller.current = null;
    };
  }, []);

  return { ...data, ready, busy, error, request };
}

export function LibraryFolderHeader({ model, folder, counts, total, onOpen }: {
  model: ReturnType<typeof useLibraryFolders>;
  folder: FolderItem | undefined;
  counts: Map<string, number>;
  total: number;
  onOpen: (id: string | null) => void;
}) {
  const [editor, setEditor] = useState<"create" | "rename" | null>(null);
  const [name, setName] = useState("");
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!name.trim()) return;
    const command = editor === "rename" && folder
      ? { action: "rename" as const, id: folder.id, name }
      : { action: "create" as const, name };
    if (await model.request(command)) setEditor(null);
  };
  const start = (mode: "create" | "rename") => {
    setName(mode === "rename" ? folder?.name ?? "" : "");
    setEditor(mode);
  };
  return (
    <header className="space-y-5">
      {folder ? (
        <button type="button" className="inline-flex min-h-11 items-center gap-2 text-sm text-muted-foreground hover:text-foreground" onClick={() => { setEditor(null); onOpen(null); }}>
          <ArrowLeft aria-hidden="true" className="size-4" /> Library
        </button>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-border pb-5">
        <div className="min-w-0">
          <h1 className="wrap-anywhere font-serif text-4xl font-light tracking-tight sm:text-5xl">{folder?.name ?? "Library"}</h1>
          <p className="mt-2 text-sm text-muted-foreground">{total} {total === 1 ? "title" : "titles"}</p>
        </div>
        {model.ready ? <div className="flex flex-wrap gap-2">
          {folder ? <>
            <button type="button" className={control} disabled={model.busy} onClick={() => start("rename")}>Rename folder</button>
            <button type="button" className={control} disabled={model.busy} onClick={async () => {
              if (!confirm("Delete this folder? Its titles will return to the Library.")) return;
              if (await model.request({ action: "remove", id: folder.id })) onOpen(null);
            }}>Delete folder</button>
          </> : <button type="button" className={control} disabled={model.busy} onClick={() => start("create")}>
            <FolderPlus aria-hidden="true" className="size-3.5 text-muted-foreground" /> New folder
          </button>}
        </div> : null}
      </div>
      {editor ? (
        <form onSubmit={(event) => void save(event)} className="flex flex-wrap items-end gap-2 rounded-xl border border-border bg-card p-4">
          <label className="min-w-0 flex-1 text-sm">Folder name
            <input autoFocus value={name} onChange={(event) => setName(event.target.value)} maxLength={60} required className="mt-1 block min-h-11 w-full rounded-lg border border-border bg-background px-3" />
          </label>
          <button className={control} disabled={model.busy || !name.trim()}>{editor === "rename" ? "Save" : "Create folder"}</button>
          <button type="button" className={control} onClick={() => setEditor(null)}>Cancel</button>
        </form>
      ) : null}
      {model.error ? <div className="flex items-center gap-3 text-sm"><p role="status">{model.error}</p>{!model.ready ? <button type="button" className={control} onClick={() => void model.request()}>Retry folders</button> : null}</div> : null}
      {!folder && model.folders.length > 0 ? <ul aria-label="Folders" className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        {model.folders.map((item) => {
          const count = counts.get(item.id) ?? 0;
          return <li key={item.id} className="min-w-0">
            <button type="button" onClick={() => { setEditor(null); onOpen(item.id); }} aria-label={`${item.name}, ${count} ${count === 1 ? "title" : "titles"}`} className="flex h-full w-full min-w-0 flex-col gap-3 rounded-xl border border-border bg-card p-4 text-start transition-colors hover:bg-accent">
              <span className="flex min-w-0 items-start gap-2">
                <Folder aria-hidden="true" className="mt-1 size-3.5 shrink-0 text-muted-foreground" />
                <span className="wrap-anywhere font-serif text-lg leading-tight">{item.name}</span>
              </span>
              <span className="text-xs text-muted-foreground">{count} {count === 1 ? "title" : "titles"}</span>
            </button>
          </li>;
        })}
      </ul> : null}
    </header>
  );
}

export function LibraryTitleIcon() {
  return <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-accent text-muted-foreground"><Headphones aria-hidden="true" className="size-4" /></span>;
}

export function FolderMove({ model, currentFolderId, ids, onDone }: {
  model: ReturnType<typeof useLibraryFolders>;
  currentFolderId: string | null;
  ids: string[];
  onDone: () => void;
}) {
  const [target, setTarget] = useState("");
  const options = model.folders.filter((folder) => folder.id !== currentFolderId);
  if (!options.length && !currentFolderId) return null;
  return (
    <form className="flex flex-wrap items-end gap-2" onSubmit={async (event) => {
      event.preventDefault();
      if (target && await model.request({ action: "move", id: target === "library" ? null : target, jobs: ids })) onDone();
    }}>
      <label className="min-w-0 flex-1 text-xs text-muted-foreground">Move to
        <select value={target} onChange={(event) => setTarget(event.target.value)} className="mt-1 block min-h-11 w-full rounded-lg border border-border bg-background px-2 text-sm text-foreground">
          <option value="" disabled>Choose destination</option>
          {currentFolderId ? <option value="library">Library</option> : null}
          {options.map((option) => <option key={option.id} value={option.id}>{option.name}</option>)}
        </select>
      </label>
      <button className={control} disabled={!target || !ids.length || model.busy}>Move</button>
    </form>
  );
}
