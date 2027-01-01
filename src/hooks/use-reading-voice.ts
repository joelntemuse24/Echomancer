"use client";

import { useEffect, useSyncExternalStore } from "react";
import { peekViewerIdentity, useViewerSnapshot, type ViewerSnapshot } from "@/components/viewer-identity";
import {
  pendingVoiceImport,
  readStockVoicePick,
  setPendingVoiceImport,
  writeStockVoicePick,
} from "@/lib/stock-voice-pick";
import { DREW_CATALOG_VOICE_ID } from "@/lib/tts/drew-voice";
import { coercePlainCatalogVoiceId } from "@/lib/tts/standard-voice";

const endpoint = "/api/account/reading-voice";
const listeners = new Set<() => void>();
const empty = { catalogVoiceId: null as string | null, ready: false, saving: false, error: "" };
let state = empty;
let viewer: ViewerSnapshot | null = null;
let account: string | null = null;
let revision = 0;
let writes = Promise.resolve();

function publish(next: typeof empty) {
  state = next;
  for (const notify of listeners) notify();
}

function retryPendingImport() {
  const snapshot = peekViewerIdentity();
  if (snapshot?.signedIn && state.error && pendingVoiceImport(snapshot.key)) {
    void refresh(snapshot);
  }
}

function subscribe(notify: () => void) {
  if (!listeners.size) window.addEventListener("online", retryPendingImport);
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
    if (!listeners.size) window.removeEventListener("online", retryPendingImport);
  };
}

// Match /api/viewer's opaque session key before trusting a GET: the cookie
// can change between those requests, even before the auth channel fires.
async function preference(response: Response, key: string) {
  if (!response.ok) throw new Error(String(response.status));
  const { userId, catalogVoiceId } = await response.json();
  if (typeof userId !== "string" ||
      !(catalogVoiceId === null || (typeof catalogVoiceId === "string" && catalogVoiceId.trim()))) {
    throw new Error("Invalid preference");
  }
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(userId));
  const hash = Array.from(new Uint8Array(digest, 0, 8), (n) => n.toString(16).padStart(2, "0")).join("");
  if (hash !== key) throw new Error("Account changed");
  return { userId: userId as string, catalogVoiceId: catalogVoiceId as string | null };
}

function remember(key: string, catalogVoiceId: string) {
  writeStockVoicePick({ catalogVoiceId, delivery: "standard" }, undefined, key);
}

function current(key: string, mine: number) {
  return revision === mine && peekViewerIdentity()?.key === key;
}

function put(userId: string, catalogVoiceId: string, onlyIfUnset = false) {
  return fetch(endpoint, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ userId, catalogVoiceId, onlyIfUnset }),
    keepalive: true,
  });
}

async function refresh(snapshot: ViewerSnapshot | null) {
  const changed = viewer?.key !== snapshot?.key;
  if (!changed && state.saving) {
    viewer = snapshot;
    return;
  }
  viewer = snapshot;
  const mine = ++revision;
  account = null;
  publish(empty);
  if (!snapshot) return;
  const { key } = snapshot;
  const legacy = readStockVoicePick();
  if (!snapshot.signedIn) {
    const pick = readStockVoicePick(undefined, key) ?? legacy;
    publish({ ...empty, ready: true, catalogVoiceId: pick?.catalogVoiceId ?? null });
    return;
  }
  try {
    let result = await preference(await fetch(endpoint, { cache: "no-store" }), key);
    if (!current(key, mine)) return;
    account = result.userId;
    if (!result.catalogVoiceId) {
      let pending = pendingVoiceImport(key);
      if (!pending && legacy && readStockVoicePick()?.catalogVoiceId === legacy.catalogVoiceId) {
        pending = legacy.catalogVoiceId;
        setPendingVoiceImport(key, pending);
        remember(key, pending);
      }
      if (pending) {
        publish({ ...empty, saving: true });
        const response = await put(result.userId, pending, true);
        if (!current(key, mine)) return;
        // Only invalid selections and missing clones are definitive. A
        // changed session, offline request or server error can be retried.
        if (response.status === 400 || response.status === 404) {
          setPendingVoiceImport(key, null);
          remember(key, pending);
        }
        result = await preference(response, key);
        if (!current(key, mine)) return;
        if (!result.catalogVoiceId) throw new Error("Import not confirmed");
      }
    }
    if (result.catalogVoiceId) {
      setPendingVoiceImport(key, null);
      remember(key, result.catalogVoiceId);
    } else if (readStockVoicePick(undefined, key)?.catalogVoiceId.startsWith("clone:")) {
      // A rejected legacy clone was claimed, but never became an account
      // preference. Don't silently choose Drew next time this tab gets focus.
      publish({ ...empty, ready: true, error: "Your saved clone is unavailable. Choose another voice." });
      return;
    }
    publish({ ...empty, ready: true, catalogVoiceId: result.catalogVoiceId });
  } catch {
    if (!current(key, mine)) return;
    publish({
      ...empty,
      ready: !!account,
      error: account ? "Couldn't import your reading voice. Choose a voice." : "Couldn't load your reading voice.",
    });
  }
}

function select(snapshot: ViewerSnapshot | null, id: string) {
  if (!snapshot || snapshot.key !== peekViewerIdentity()?.key || !state.ready) return;
  const { key, signedIn } = snapshot;
  if (key !== viewer?.key) return;
  const userId = signedIn ? account : null;
  if (signedIn && !userId) return;
  const mine = ++revision;
  if (signedIn) setPendingVoiceImport(key, null);
  remember(key, id);
  publish({ ...empty, ready: true, catalogVoiceId: id, saving: signedIn });
  if (!userId) return;
  // Serialize writes across route changes. A slower first PUT must not
  // commit after the second, or repaint the first selection.
  writes = writes.then(async () => {
    if (!current(key, mine)) return;
    try {
      const result = await preference(await put(userId, id), key);
      if (!current(key, mine)) return;
      if (result.catalogVoiceId) remember(key, result.catalogVoiceId);
      publish({ ...empty, ready: true, catalogVoiceId: result.catalogVoiceId });
    } catch {
      if (!current(key, mine)) return;
      publish({
        ...empty,
        ready: true,
        error: "Couldn't save your reading voice. Choose a voice or try again.",
      });
    }
  });
}

export function useReadingVoice() {
  const snapshot = useViewerSnapshot();
  const value = useSyncExternalStore(subscribe, () => state, () => empty);
  useEffect(() => {
    if (snapshot === peekViewerIdentity() && snapshot !== viewer) void refresh(snapshot);
  }, [snapshot]);
  const visible = snapshot && snapshot.key === viewer?.key ? value : empty;
  return {
    ...visible,
    select: (id: string) => select(snapshot, id),
    retry: () => void refresh(peekViewerIdentity()),
  };
}

/** Only a genuinely unset preference takes the catalog default. */
export function readingVoiceSelection(voice: typeof empty, availableIds: string[]) {
  if (!voice.ready || voice.error) return null;
  const id = voice.catalogVoiceId ?? DREW_CATALOG_VOICE_ID;
  const mapped = id.startsWith("clone:") ? id : coercePlainCatalogVoiceId(id, {
    heart: availableIds.includes("heart"), arthur: availableIds.includes("arthur"),
  });
  return availableIds.includes(mapped) ? mapped : null;
}
