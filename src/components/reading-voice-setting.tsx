"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { readingVoiceSelection, useReadingVoice } from "@/hooks/use-reading-voice";
import { loadScreen, SCREEN_VOICES } from "@/lib/nav/screen-cache";
import { voicesForMainList } from "@/lib/voice-path";

type Voice = { id: string; provider?: string; friendlyName?: string; displayName: string };

export function ReadingVoiceSetting() {
  const reading = useReadingVoice();
  const [voices, setVoices] = useState<Voice[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void loadScreen<{ voices: Voice[] }>(SCREEN_VOICES, "/api/tts/voices")
      .then((catalog) => {
        if (!cancelled) setVoices(voicesForMainList(catalog.voices));
      })
      .catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, []);

  const selected = readingVoiceSelection(reading, voices?.map((voice) => voice.id) ?? []);
  const unavailable = voices && reading.ready && !selected && !reading.error;
  return (
    <section className="space-y-3 text-sm">
      <label className="block text-muted-foreground" htmlFor="reading-voice">Default reading voice</label>
      <select
        id="reading-voice"
        className="min-h-11 w-full rounded-md border border-border bg-background px-3 text-foreground"
        value={selected ?? ""}
        disabled={!voices?.length || !reading.ready}
        onChange={(event) => reading.select(event.currentTarget.value)}
      >
        {!selected && <option value="" disabled>{failed || reading.error || unavailable ? "Choose a voice" : "Loading..."}</option>}
        {voices?.map((voice) => (
          <option key={voice.id} value={voice.id}>{voice.friendlyName || voice.displayName}</option>
        ))}
      </select>
      {reading.saving && <p role="status">Saving...</p>}
      {reading.error && <p role="alert">{reading.error}{" "}<button className="underline" type="button" onClick={reading.retry}>Try again</button></p>}
      {failed && <p role="alert">Couldn&apos;t load voices.</p>}
      {unavailable && <p role="alert">Your reading voice is unavailable. Choose another voice.</p>}
      <Link href="/dashboard/voice" className="inline-block underline underline-offset-4">Voice settings</Link>
    </section>
  );
}
