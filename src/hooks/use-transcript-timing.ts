"use client";

import { useEffect, useState } from "react";
import type { TranscriptAudioTiming } from "@/lib/player/read-along";

type TimingCache = Record<string, TranscriptAudioTiming | null>;

export function transcriptTimingKey(jobId: string, index: number, path: string, duration?: number | null) {
  return JSON.stringify([jobId, index, path, duration]);
}

function parseTiming(value: TranscriptAudioTiming | null): TranscriptAudioTiming | null {
  if (!value || !Number.isFinite(value.durationSeconds) || !(value.durationSeconds > 0) ||
      !Array.isArray(value.cues) || !value.cues.length) return null;
  let lastStart = -1;
  let lastSeconds = -1;
  for (const cue of value.cues) {
    if (!cue || !Number.isSafeInteger(cue.start) || cue.start <= lastStart ||
        !Number.isFinite(cue.seconds) || cue.seconds <= lastSeconds ||
        cue.seconds < 0 || cue.seconds >= value.durationSeconds) return null;
    lastStart = cue.start;
    lastSeconds = cue.seconds;
  }
  return value;
}

/** Load only the playing section and one ahead, and stop polling when closed. */
export function useTranscriptTiming(
  jobId: string,
  index: number | null,
  key: string | null,
  nextIndex: number | null,
  nextKey: string | null,
): TimingCache {
  const [cache, setCache] = useState<TimingCache>({});
  const current = key ? cache[key] : undefined;
  const next = nextKey ? cache[nextKey] : undefined;
  const waitingForCurrent = key != null && current === undefined;
  const fetchIndex = waitingForCurrent ? index : nextIndex;
  const fetchKey = waitingForCurrent ? key : next === undefined ? nextKey : null;

  useEffect(() => {
    if (fetchIndex == null || fetchKey == null) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    const read = async () => {
      let timing: TranscriptAudioTiming | null = null;
      try {
        const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/transcript/timing?section=${fetchIndex}`, {
          cache: "no-store",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]),
        });
        if (response.status === 200) timing = parseTiming(await response.json());
        else if ([202, 429, 503].includes(response.status)) {
          if (++attempts < 12 && !controller.signal.aborted) {
            timer = setTimeout(() => void read(), Math.min(10_000, attempts * 2_000));
          }
          // Keep estimates for this visit, but let a reopened transcript retry.
          return;
        }
      } catch {
        if (controller.signal.aborted) return;
        if (++attempts < 12) {
          timer = setTimeout(() => void read(), Math.min(10_000, attempts * 2_000));
        }
        return;
      }
      if (!controller.signal.aborted) setCache((previous) => {
        const entries = Object.entries(previous);
        // Bound session memory even when the reader leaves the panel open all day.
        if (entries.length >= 128) entries.shift();
        return { ...Object.fromEntries(entries), [fetchKey]: timing };
      });
    };
    void read();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [jobId, fetchIndex, fetchKey]);

  return cache;
}
