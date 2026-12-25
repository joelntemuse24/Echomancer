/**
 * YouTube URL parsing and clip-range rules.
 * Client-safe: no Node imports. The picker and the worker share these.
 */

import { YOUTUBE_COPY } from "@/lib/youtube/messages";

export const MIN_CLIP_SEC = 10;
export const MAX_CLIP_SEC = 40;
export const DEFAULT_CLIP_SEC = 20;

const VIDEO_ID = /^[a-zA-Z0-9_-]{11}$/;

export function isYoutubeVideoId(value: unknown): value is string {
  return typeof value === "string" && VIDEO_ID.test(value);
}

export function canonicalYoutubeUrl(videoId: string, startSec?: number): string {
  const base = `https://www.youtube.com/watch?v=${videoId}`;
  return startSec != null && Number.isFinite(startSec) && startSec > 0
    ? `${base}&t=${Math.floor(startSec)}s`
    : base;
}

/** Whole seconds, m:ss, or h:mm:ss for editable clip boundaries. */
export function parseClipTime(input: string): number | null {
  const text = input.trim();
  if (!/^\d+(?::\d{1,2}){0,2}$/.test(text)) return null;
  const parts = text.split(":").map(Number);
  if (parts.slice(1).some((part) => part >= 60)) return null;
  const seconds = parts.reduce((total, part) => total * 60 + part, 0);
  return Number.isSafeInteger(seconds) ? seconds : null;
}

/** Accept YouTube seconds, h/m/s tokens, and clock-style timestamps. */
export function parseYoutubeStartSec(input: string): number | null {
  if (!parseYoutubeVideoId(input)) return null;
  let url: URL;
  try {
    url = new URL(input.includes("://") ? input : `https://${input}`);
  } catch {
    return null;
  }
  const hash = new URLSearchParams(url.hash.slice(1));
  const value = url.searchParams.get("t") ?? url.searchParams.get("start") ?? hash.get("t") ?? url.hash.slice(1);
  if (!value) return null;
  const clock = parseClipTime(value);
  if (clock != null) return clock;
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i.exec(value);
  if (!match || !match.slice(1).some(Boolean)) return null;
  const seconds = Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0);
  return Number.isSafeInteger(seconds) ? seconds : null;
}

export function youtubeThumbnailUrl(videoId: string): string {
  return `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;
}

/** Pull an 11-character video id out of a link, short URL, or bare id. */
export function parseYoutubeVideoId(input: string): string | null {
  const text = input.trim();
  if (!text) return null;
  if (VIDEO_ID.test(text)) return text;

  let url: URL;
  try {
    url = new URL(text.includes("://") ? text : `https://${text}`);
  } catch {
    return null;
  }

  const host = url.hostname.toLowerCase().replace(/^www\./, "").replace(/^m\./, "");
  if (host === "youtu.be") {
    const id = url.pathname.split("/").filter(Boolean)[0];
    return isYoutubeVideoId(id) ? id : null;
  }

  const youtubeHost =
    host === "youtube.com" ||
    host === "youtube-nocookie.com" ||
    host === "music.youtube.com";
  if (!youtubeHost) return null;

  const fromQuery = url.searchParams.get("v");
  if (isYoutubeVideoId(fromQuery)) return fromQuery;

  const parts = url.pathname.split("/").filter(Boolean);
  const markers = new Set(["embed", "shorts", "live", "v"]);
  for (let i = 0; i < parts.length - 1; i++) {
    const id = parts[i + 1];
    if (markers.has(parts[i]!) && isYoutubeVideoId(id)) return id;
  }
  return null;
}

/** YouTube `contentDetails.duration` (ISO 8601), in seconds. */
export function parseIso8601Duration(iso: string): number | null {
  const match = /^PT(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?$/.exec(
    iso.trim()
  );
  if (!match) return null;
  if (match[1] == null && match[2] == null && match[3] == null) return null;
  const hours = Number(match[1] || 0);
  const minutes = Number(match[2] || 0);
  const seconds = Number(match[3] || 0);
  if (![hours, minutes, seconds].every((n) => Number.isFinite(n))) return null;
  const total = hours * 3600 + minutes * 60 + seconds;
  return total >= 0 ? total : null;
}

export function roundClipSec(value: number): number {
  return Math.round(value * 10) / 10;
}

export function formatClock(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const secs = whole % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");
  if (hours > 0) return `${hours}:${mm}:${ss}`;
  return `${minutes}:${ss}`;
}

/**
 * A short window past a typical intro. Twenty seconds is enough to clone.
 * Short videos start at the beginning.
 */
export function defaultSpeechRange(
  durationSec: number
): { startSec: number; endSec: number } | null {
  if (!Number.isFinite(durationSec) || durationSec < MIN_CLIP_SEC) return null;
  const length = Math.min(DEFAULT_CLIP_SEC, durationSec);
  let start = 0;
  if (durationSec >= 180) start = 45;
  else if (durationSec >= 60) start = 12;
  if (start + length > durationSec) start = Math.max(0, durationSec - length);
  return {
    startSec: roundClipSec(start),
    endSec: roundClipSec(start + length),
  };
}

export function validateClipRange(
  startSec: number,
  endSec: number,
  durationSec?: number
):
  | { ok: true; startSec: number; endSec: number }
  | { ok: false; message: string } {
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec)) {
    return { ok: false, message: YOUTUBE_COPY.rangeInvalid };
  }
  const start = roundClipSec(startSec);
  const end = roundClipSec(endSec);
  if (start < 0 || end <= start) {
    return { ok: false, message: YOUTUBE_COPY.badOrder };
  }
  const length = roundClipSec(end - start);
  if (length < MIN_CLIP_SEC || length > MAX_CLIP_SEC) {
    return { ok: false, message: YOUTUBE_COPY.rangeInvalid };
  }
  if (
    durationSec != null &&
    Number.isFinite(durationSec) &&
    end > durationSec + 0.25
  ) {
    return { ok: false, message: YOUTUBE_COPY.pastEnd };
  }
  return { ok: true, startSec: start, endSec: end };
}

/**
 * Apply a typed start or end. A parseable time inside the video is kept:
 * when it would invert the window or push the length outside 10–40s, the
 * other edge moves so the current span stays, clamped to the video.
 * Unparseable text, a time past the video, and a video shorter than 10s
 * stay errors.
 */
export function applyClipTimeEdit(input: {
  edge: "start" | "end";
  typedSec: number | null;
  startSec: number;
  endSec: number;
  durationSec: number;
}):
  | { ok: true; startSec: number; endSec: number }
  | { ok: false; message: string } {
  if (!Number.isFinite(input.durationSec) || input.durationSec < MIN_CLIP_SEC) {
    return { ok: false, message: YOUTUBE_COPY.tooShortVideo };
  }
  if (input.typedSec == null || !Number.isFinite(input.typedSec)) {
    return { ok: false, message: YOUTUBE_COPY.rangeInvalid };
  }
  const typed = roundClipSec(input.typedSec);
  if (typed < 0) {
    return { ok: false, message: YOUTUBE_COPY.rangeInvalid };
  }
  if (typed > input.durationSec + 0.25) {
    return { ok: false, message: YOUTUBE_COPY.pastEnd };
  }

  const start = input.edge === "start" ? typed : input.startSec;
  const end = input.edge === "end" ? typed : input.endSec;
  const direct = validateClipRange(start, end, input.durationSec);
  if (direct.ok) return direct;

  const currentLen = roundClipSec(input.endSec - input.startSec);
  const span = Math.min(
    MAX_CLIP_SEC,
    Math.max(
      MIN_CLIP_SEC,
      Number.isFinite(currentLen) && currentLen > 0 ? currentLen : DEFAULT_CLIP_SEC
    ),
    input.durationSec
  );

  let nextStart = input.edge === "start" ? typed : typed - span;
  let nextEnd = input.edge === "start" ? typed + span : typed;
  if (nextStart < 0) {
    nextEnd -= nextStart;
    nextStart = 0;
  }
  if (nextEnd > input.durationSec) {
    nextStart -= nextEnd - input.durationSec;
    nextEnd = input.durationSec;
  }
  if (nextStart < 0) nextStart = 0;
  if (nextEnd - nextStart > MAX_CLIP_SEC) {
    if (input.edge === "start") nextEnd = Math.min(input.durationSec, nextStart + MAX_CLIP_SEC);
    else nextStart = Math.max(0, nextEnd - MAX_CLIP_SEC);
  }
  if (nextEnd - nextStart < MIN_CLIP_SEC) {
    nextEnd = Math.min(input.durationSec, nextStart + MIN_CLIP_SEC);
    nextStart = Math.max(0, nextEnd - MIN_CLIP_SEC);
  }
  return validateClipRange(nextStart, nextEnd, input.durationSec);
}

/**
 * Keep a two-handle drag inside 10–40s and inside the video.
 * `anchor` is the handle the person is moving.
 */
export function clampClipRange(
  startIn: number,
  endIn: number,
  durationSec: number,
  anchor: "start" | "end"
): { startSec: number; endSec: number } | null {
  if (!Number.isFinite(durationSec) || durationSec < MIN_CLIP_SEC) return null;
  const duration = durationSec;
  const maxLen = Math.min(MAX_CLIP_SEC, duration);
  const minLen = MIN_CLIP_SEC;
  let start = Number.isFinite(startIn) ? startIn : 0;
  let end = Number.isFinite(endIn) ? endIn : start + DEFAULT_CLIP_SEC;

  if (end < start) {
    if (anchor === "start") end = start;
    else start = end;
  }
  const length = end - start;
  if (length < minLen) {
    if (anchor === "start") end = start + minLen;
    else start = end - minLen;
  } else if (length > maxLen) {
    if (anchor === "start") end = start + maxLen;
    else start = end - maxLen;
  }

  if (start < 0) {
    end -= start;
    start = 0;
  }
  if (end > duration) {
    const shift = end - duration;
    end = duration;
    start -= shift;
  }
  if (start < 0) start = 0;
  if (end - start > maxLen) {
    if (anchor === "end") start = end - maxLen;
    else end = Math.min(duration, start + maxLen);
  }
  if (end - start < minLen) {
    end = Math.min(duration, start + minLen);
    start = Math.max(0, end - minLen);
  }
  if (end > duration) end = duration;
  if (start < 0) start = 0;
  if (roundClipSec(end - start) < MIN_CLIP_SEC) return null;

  return { startSec: roundClipSec(start), endSec: roundClipSec(end) };
}
