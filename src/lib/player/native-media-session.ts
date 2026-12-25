/**
 * Capacitor WebView cannot publish `navigator.mediaSession` to the Android
 * lock screen. PlaybackProvider mirrors the same metadata, state, and
 * transport actions onto `window.EchomancerNative` when those methods exist.
 *
 * Android `@JavascriptInterface` methods throw `TypeError: Illegal invocation`
 * if they are detached from the bridge object, so every call stays on
 * `window.EchomancerNative`.
 */

import type { EchomancerNativeBridge } from "@/lib/auth/app-sign-in-native";
import {
  mediaSessionPositionState,
  type MediaSessionActionDetails,
  type MediaSessionActionName,
} from "@/lib/player/media-session";

export type NativeMediaPlaybackState = "playing" | "paused" | "none";

export type NativeMediaActionHandler = (
  action: MediaSessionActionName,
  details: MediaSessionActionDetails
) => void;

declare global {
  interface Window {
    __echomancerMediaAction?: (
      action: string,
      detail?: MediaSessionActionDetails
    ) => void;
    __echomancerNativeMediaActive?: boolean;
  }
}

const POSITION_PUSH_MS = 1000;

let lastPositionPushAt = 0;
let lastPositionSecond = -1;
let lastPositionKey = "";
let lastPlaybackState: NativeMediaPlaybackState | null = null;
let lastMetadataKey = "";

function nativeBridge(): EchomancerNativeBridge | null {
  if (typeof window === "undefined") return null;
  return window.EchomancerNative ?? null;
}

/** Resolve a relative artwork path to an absolute https URL, or "" if it cannot. */
export function nativeArtworkUrl(
  artwork: string | null | undefined,
  origin = typeof window !== "undefined" ? window.location.origin : ""
): string {
  const raw = (artwork ?? "").trim();
  if (!raw || !origin) return "";
  try {
    const url = new URL(raw, origin);
    return url.protocol === "https:" ? url.toString() : "";
  } catch {
    return "";
  }
}

export function hasNativeMediaSession(): boolean {
  const bridge = nativeBridge();
  return Boolean(
    bridge &&
      typeof bridge.setMediaMetadata === "function" &&
      typeof bridge.setMediaPlaybackState === "function" &&
      typeof bridge.setMediaPositionState === "function" &&
      typeof bridge.clearMediaSession === "function"
  );
}

export function publishNativeMediaMetadata(fields: {
  title: string;
  artist?: string | null;
  album?: string | null;
  artwork?: string | null;
}): void {
  const bridge = nativeBridge();
  if (!bridge || typeof bridge.setMediaMetadata !== "function") return;
  const title = (fields.title ?? "").trim() || "Audiobook";
  const artist = (fields.artist ?? "").trim();
  const album = (fields.album ?? "").trim();
  const artwork = nativeArtworkUrl(fields.artwork);
  const key = `${title}|${artist}|${album}|${artwork}`;
  if (key === lastMetadataKey) {
    window.__echomancerNativeMediaActive = true;
    return;
  }
  lastMetadataKey = key;
  try {
    bridge.setMediaMetadata(title, artist, album, artwork);
    window.__echomancerNativeMediaActive = true;
  } catch {
    // Older APKs ignore unknown methods; a throw must not stop playback.
  }
}

export function publishNativeMediaPlaybackState(
  state: NativeMediaPlaybackState
): void {
  const bridge = nativeBridge();
  if (!bridge || typeof bridge.setMediaPlaybackState !== "function") return;
  if (state === lastPlaybackState && state !== "none") return;
  lastPlaybackState = state;
  try {
    bridge.setMediaPlaybackState(state);
    window.__echomancerNativeMediaActive = state !== "none";
  } catch {
    /* ignore a missing native method */
  }
}

export function shouldPushNativePosition(input: {
  duration: number;
  position: number;
  playbackRate: number;
  now?: number;
  force?: boolean;
}): boolean {
  const state = mediaSessionPositionState(input);
  if (!state) return false;
  const now = input.now ?? Date.now();
  const second = Math.floor(state.position);
  const key = `${state.duration}|${state.playbackRate}|${state.position}`;
  if (input.force) return true;
  if (!lastPositionKey) return true;
  if (key === lastPositionKey) return false;
  const [prevDuration, prevRate] = lastPositionKey.split("|");
  if (prevDuration !== String(state.duration) || prevRate !== String(state.playbackRate)) {
    return true;
  }
  if (second !== lastPositionSecond) return true;
  return now - lastPositionPushAt >= POSITION_PUSH_MS;
}

export function publishNativeMediaPositionState(input: {
  duration: number;
  position: number;
  playbackRate: number;
  now?: number;
  force?: boolean;
}): void {
  const bridge = nativeBridge();
  if (!bridge || typeof bridge.setMediaPositionState !== "function") return;
  const state = mediaSessionPositionState(input);
  if (!state) return;
  if (!shouldPushNativePosition(input)) return;
  const now = input.now ?? Date.now();
  lastPositionPushAt = now;
  lastPositionSecond = Math.floor(state.position);
  lastPositionKey = `${state.duration}|${state.playbackRate}|${state.position}`;
  try {
    bridge.setMediaPositionState(state.duration, state.position, state.playbackRate);
  } catch {
    /* ignore a missing native method */
  }
}

export function clearNativeMediaSession(): void {
  lastPositionPushAt = 0;
  lastPositionSecond = -1;
  lastPositionKey = "";
  lastPlaybackState = null;
  lastMetadataKey = "";
  if (typeof window !== "undefined") {
    window.__echomancerNativeMediaActive = false;
  }
  const bridge = nativeBridge();
  if (!bridge || typeof bridge.clearMediaSession !== "function") return;
  try {
    bridge.clearMediaSession();
  } catch {
    /* ignore a missing native method */
  }
}

const NATIVE_ACTIONS: ReadonlySet<string> = new Set([
  "play",
  "pause",
  "seekbackward",
  "seekforward",
  "seekto",
  "previoustrack",
  "nexttrack",
]);

export function installNativeMediaActions(
  handler: NativeMediaActionHandler
): () => void {
  if (typeof window === "undefined") return () => {};
  window.__echomancerMediaAction = (action, detail) => {
    if (!NATIVE_ACTIONS.has(action)) return;
    handler(action as MediaSessionActionName, detail ?? {});
  };
  if (hasNativeMediaSession()) {
    window.__echomancerNativeMediaActive = true;
  }
  return () => {
    if (window.__echomancerMediaAction) {
      delete window.__echomancerMediaAction;
    }
    window.__echomancerNativeMediaActive = false;
  };
}

/** Test-only: reset throttle memory between cases. */
export function resetNativeMediaSessionForTests(): void {
  lastPositionPushAt = 0;
  lastPositionSecond = -1;
  lastPositionKey = "";
  lastPlaybackState = null;
  lastMetadataKey = "";
}
