"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useViewerSnapshot } from "@/components/viewer-identity";
import { readingVoiceSelection, useReadingVoice } from "@/hooks/use-reading-voice";
import { ANDROID_COMPANION_ID, COMPANION_CODE_TTL_MS, companionPlatform } from "@/lib/auth/companion-client";
import { READER_NAME } from "@/lib/reader/name";
import { voicesForMainList } from "@/lib/voice-path";

type Voice = { id: string; provider?: string; displayName: string; friendlyName?: string };
type Props = {
  request: { userId: string; clientId: string; redirectUri: string; challenge: string; state: string };
  viewerKey: string;
  needsConfirmation: boolean;
};
const action = "min-h-11 w-full bg-secondary px-5 py-2.5 transition-colors hover:bg-accent disabled:opacity-50";

export function CompanionConsent({ request, viewerKey, needsConfirmation }: Props) {
  const viewer = useViewerSnapshot();
  const reading = useReadingVoice();
  const [voices, setVoices] = useState<Voice[] | null>(null);
  const [choice, setChoice] = useState("");
  const [confirmed, setConfirmed] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [androidCallback, setAndroidCallback] = useState<{ href: string | null; expiresAt: number } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/tts/voices", { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (!controller.signal.aborted) setVoices(voicesForMainList<Voice>(data.voices));
      })
      .catch(() => { if (!controller.signal.aborted) setVoices([]); });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!androidCallback?.href) return;
    const timer = window.setTimeout(() => {
      setAndroidCallback((current) => current === androidCallback ? { ...current, href: null } : current);
    }, Math.max(0, androidCallback.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [androidCallback]);

  async function approve() {
    // Start before issuance so network delay cannot extend the link's lifetime.
    const expiresAt = Date.now() + COMPANION_CODE_TTL_MS;
    setPending(true);
    setError("");
    try {
      const response = await fetch("/api/auth/companion/approve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request),
      });
      const result = await response.json();
      if (!response.ok) {
        setError(result.error || "Could not connect. Try again.");
        setPending(false);
        return;
      }
      const callback = new URL(result.redirectUrl);
      const code = callback.searchParams.get("code");
      const expected = new URL(request.redirectUri);
      expected.searchParams.set("code", code ?? "");
      expected.searchParams.set("state", request.state);
      if (!code || callback.href !== expected.href) throw new Error();
      if (request.clientId === ANDROID_COMPANION_ID) {
        // Browsers can suppress App Links reached by asynchronous navigation.
        setAndroidCallback({ href: Date.now() < expiresAt ? callback.href : null, expiresAt });
        setPending(false);
        return;
      }
      window.location.replace(callback.href);
    } catch {
      setPending(false);
      setError("Could not connect. Try again.");
    }
  }

  const cancel = new URL(request.redirectUri);
  cancel.searchParams.set("error", "access_denied");
  cancel.searchParams.set("state", request.state);
  const cancelLink = <a href={cancel.href} className="underline underline-offset-4">Cancel</a>;
  if (viewer && (!viewer.signedIn || viewer.key !== viewerKey)) {
    return <p role="alert">Account changed. Reload to try again. {cancelLink}</p>;
  }
  const selected = readingVoiceSelection(reading, voices?.map((voice) => voice.id) ?? []);
  const voice = voices?.find((item) => item.id === selected);
  const confirm = !reading.catalogVoiceId || (needsConfirmation && confirmed !== reading.catalogVoiceId);
  const loading = !voices || !viewer || !reading.ready;
  const unavailable = !voices?.length || (reading.catalogVoiceId && !voice);
  return (
    <>
      <p>{READER_NAME} for {companionPlatform(request.clientId)} can see your reading voice and remaining hours,
        start and control read-aloud sessions, and disconnect itself.</p>
      {viewer?.signedIn && <p className="break-words text-muted-foreground">Signed in as {viewer.email || viewer.name}</p>}
      {reading.error ? (
        <p role="alert">{reading.error} <button className="underline" onClick={reading.retry}>Try again</button></p>
      ) : reading.saving || loading ? (
        <p role="status">{reading.saving ? "Saving voice..." : "Loading reading voice..."}</p>
      ) : unavailable ? (
        <p role="alert">Your reading voice is unavailable.</p>
      ) : confirm ? (
        <div className="space-y-3">
          <label htmlFor="voice">Default reading voice</label>
          <select id="voice" className="min-h-11 w-full rounded-md border border-border bg-background px-3"
            value={choice || selected || ""} onChange={(event) => setChoice(event.currentTarget.value)}>
            <option value="" disabled>Choose a voice</option>
            {voices.map((item) => <option key={item.id} value={item.id}>{item.friendlyName || item.displayName}</option>)}
          </select>
          <button type="button" className={action} disabled={!choice && !selected} onClick={() => {
            const id = choice || selected;
            if (!id) return;
            if (id !== reading.catalogVoiceId) reading.select(id);
            setConfirmed(id);
          }}>Confirm voice</button>
        </div>
      ) : androidCallback ? (
        <div className="space-y-3">
          {androidCallback.href ? (
            <p><a href={androidCallback.href} className="underline underline-offset-4" onClick={(event) => {
              // A background tab may not have run the expiry timer yet.
              if (Date.now() < androidCallback.expiresAt) return;
              event.preventDefault();
              setAndroidCallback({ ...androidCallback, href: null });
            }}>Return to the Sonalit Android app</a>{" to finish connecting."}</p>
          ) : (
            <>
              <p role="status">This return link expired. Get a new link or start again from the Android app.</p>
              <button type="button" className={action} disabled={pending} onClick={approve}>
                {pending ? "Getting a new link..." : "Get a new return link"}
              </button>
            </>
          )}
          {error && <p role="alert">{error}</p>}
        </div>
      ) : (
        <div className="space-y-4">
          <p>Reading voice: {voice?.friendlyName || voice?.displayName}</p>
          <button type="button" className={action} disabled={pending} onClick={approve}>
            {pending ? "Connecting..." : "Connect"}
          </button>
          {error && <p role="alert">{error}</p>}
        </div>
      )}
      <div className="flex justify-between underline underline-offset-4">
        <Link href="/dashboard/voice">Voice settings</Link>
        {(!pending || androidCallback) && cancelLink}
      </div>
    </>
  );
}
