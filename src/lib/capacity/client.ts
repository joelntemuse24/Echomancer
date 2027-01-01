/**
 * Browser side of a shared warm. The request carries no provider secret.
 * Navigation does not wait on it.
 */

import { peekViewerIdentity } from "@/components/viewer-identity";
import { readStockVoicePick } from "@/lib/stock-voice-pick";
import { isKokoroCpuVoiceId, kokoroWarmVoiceId } from "@/lib/tts/kokoro-voice-ids";
import { omnivoiceWarmShouldStop } from "@/lib/tts/omnivoice-warm-tab";

/**
 * What a picker selection may warm on the shared CPU apps.
 *
 * Kokoro narrators warm their CPU app. A clone does not use this path.
 * A saved clone warms OmniVoice through `requestOmniVoicePrewarm`, which
 * never runs for Drew.
 */
export function capacityWarmForVoiceSelect(
  voiceId: string
): { voiceId: string; reason: "voice" } | null {
  if (!voiceId || voiceId.startsWith("clone:")) return null;
  if (!isKokoroCpuVoiceId(voiceId)) return null;
  return { voiceId, reason: "voice" };
}

/**
 * One browser warm. A page open is `visit` (60s, signed-in only). Selecting
 * a clone, uploading, or Make is `action` and lengthens that to the full
 * hold. A second visit or a second action does not POST. Hiding or closing
 * this tab releases only this tab, and the armed flags reset so a tab that
 * comes back can warm again. A stock id, including Drew, does not leave the
 * browser.
 */
export type OmniVoiceWarmHold = "visit" | "action";

let visitArmed = false;
let actionArmed = false;
let warmTail: Promise<void> = Promise.resolve();
let tabWatch: (() => void) | null = null;
let tabId = "";
let tabSeq = 0;
let lastVoiceId: string | null = null;
let lastHold: OmniVoiceWarmHold = "visit";

export function resetOmniVoicePrewarmClientForTests(): void {
  visitArmed = false;
  actionArmed = false;
  warmTail = Promise.resolve();
  tabWatch?.();
  tabWatch = null;
  tabId = "";
  lastVoiceId = null;
  lastHold = "visit";
}

/** One id for this document. A reload is a new tab. */
function warmTabId(): string {
  if (tabId) return tabId;
  const randomUUID = globalThis.crypto?.randomUUID?.bind(globalThis.crypto);
  tabSeq += 1;
  tabId = randomUUID ? randomUUID() : `tab-${tabSeq}`;
  return tabId;
}

function releaseWarmTab(): void {
  visitArmed = false;
  actionArmed = false;
  void fetch("/api/capacity/omnivoice-warm", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ release: true, tabId: warmTabId() }),
    keepalive: true,
  }).catch(() => {});
}

function postWarm(body: Record<string, unknown>): void {
  const run = warmTail.then(() =>
    fetch("/api/capacity/omnivoice-warm", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...body, tabId: warmTabId() }),
      keepalive: true,
    })
  );
  warmTail = run.then(
    () => undefined,
    () => undefined
  );
}

function watchOmniVoiceWarmTab(): void {
  if (tabWatch || typeof document === "undefined") return;
  const stop = (event: Event) => {
    if (
      omnivoiceWarmShouldStop({
        type: event.type,
        visibilityState: document.visibilityState,
      })
    ) {
      releaseWarmTab();
      return;
    }
    if (event.type === "visibilitychange" && document.visibilityState === "visible" && lastVoiceId) {
      requestOmniVoicePrewarm(lastVoiceId, lastHold);
    }
  };
  document.addEventListener("visibilitychange", stop);
  window.addEventListener("pagehide", stop);
  tabWatch = () => {
    document.removeEventListener("visibilitychange", stop);
    window.removeEventListener("pagehide", stop);
  };
}

/** Page open. A signed-out browser with only a saved pick does not POST. */
export function requestOmniVoicePageWarm(voiceId: string, signedIn: boolean): void {
  if (!signedIn) return;
  requestOmniVoicePrewarm(voiceId, "visit");
}

export function requestOmniVoicePrewarm(
  voiceId: string,
  hold: OmniVoiceWarmHold = "action"
): void {
  if (!voiceId.startsWith("clone:")) return;
  lastKokoroVoiceId = null;
  if (kokoroVisitArmed || kokoroActionArmed) releaseKokoroWarmTab();
  lastVoiceId = voiceId;
  lastHold = hold;
  if (hold === "visit") {
    if (visitArmed || actionArmed) return;
    visitArmed = true;
  } else if (actionArmed) {
    return;
  } else {
    actionArmed = true;
  }
  watchOmniVoiceWarmTab();
  postWarm({ voiceId, hold });
}

/** Explicit picker selection only. Independent of the GPU warm and Create. */
export function requestSelectedCloneReference(voiceId: string): void {
  if (!voiceId.startsWith("clone:")) return;
  void fetch("/api/capacity/omnivoice-warm", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ voiceId, prepareReference: true }),
    keepalive: true,
  }).catch(() => {});
}

/**
 * Stock Kokoro page-open warm. A clone id does not leave this function.
 * Fire-and-forget: Create and the picker never wait on it.
 */
export type KokoroWarmHold = "visit" | "action";

let kokoroVisitArmed = false;
let kokoroActionArmed = false;
let kokoroWarmTail: Promise<void> = Promise.resolve();
let kokoroTabWatch: (() => void) | null = null;
let kokoroTabId = "";
let kokoroTabSeq = 0;
let lastKokoroVoiceId: string | null = null;
let lastKokoroHold: KokoroWarmHold = "visit";

export function resetKokoroPrewarmClientForTests(): void {
  kokoroVisitArmed = false;
  kokoroActionArmed = false;
  kokoroWarmTail = Promise.resolve();
  kokoroTabWatch?.();
  kokoroTabWatch = null;
  kokoroTabId = "";
  lastKokoroVoiceId = null;
  lastKokoroHold = "visit";
}

function kokoroWarmTabId(): string {
  if (kokoroTabId) return kokoroTabId;
  const randomUUID = globalThis.crypto?.randomUUID?.bind(globalThis.crypto);
  kokoroTabSeq += 1;
  kokoroTabId = randomUUID ? randomUUID() : `tab-${kokoroTabSeq}`;
  return kokoroTabId;
}

function releaseKokoroWarmTab(): void {
  kokoroVisitArmed = false;
  kokoroActionArmed = false;
  void fetch("/api/capacity/kokoro-warm", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ release: true, tabId: kokoroWarmTabId() }),
    keepalive: true,
  }).catch(() => {});
}

function postKokoroWarm(body: Record<string, unknown>): void {
  const run = kokoroWarmTail.then(() =>
    fetch("/api/capacity/kokoro-warm", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...body, tabId: kokoroWarmTabId() }),
      keepalive: true,
    })
  );
  kokoroWarmTail = run.then(
    () => undefined,
    () => undefined
  );
}

function watchKokoroWarmTab(): void {
  if (kokoroTabWatch || typeof document === "undefined") return;
  const stop = (event: Event) => {
    if (
      omnivoiceWarmShouldStop({
        type: event.type,
        visibilityState: document.visibilityState,
      })
    ) {
      releaseKokoroWarmTab();
      return;
    }
    if (
      event.type === "visibilitychange" &&
      document.visibilityState === "visible" &&
      lastKokoroVoiceId
    ) {
      const pick = readStockVoicePick(undefined, peekViewerIdentity()?.key);
      const activeId = pick ? kokoroWarmVoiceId(pick.catalogVoiceId) : lastKokoroVoiceId;
      if (!activeId) {
        lastKokoroVoiceId = null;
        return;
      }
      requestKokoroPrewarm(activeId, lastKokoroHold);
    }
  };
  document.addEventListener("visibilitychange", stop);
  window.addEventListener("pagehide", stop);
  kokoroTabWatch = () => {
    document.removeEventListener("visibilitychange", stop);
    window.removeEventListener("pagehide", stop);
  };
}

/** Page open. Missing pick is Drew, the app default. A clone does not POST. */
export function requestKokoroPageWarm(voiceId?: string | null): void {
  requestKokoroPrewarm(voiceId ?? "", "visit");
}

export function requestKokoroPrewarm(
  voiceId: string,
  hold: KokoroWarmHold = "action"
): void {
  const id = kokoroWarmVoiceId(voiceId);
  if (!id) {
    lastKokoroVoiceId = null;
    if (kokoroVisitArmed || kokoroActionArmed) releaseKokoroWarmTab();
    return;
  }
  lastKokoroVoiceId = id;
  lastKokoroHold = hold;
  if (hold === "visit") {
    if (kokoroVisitArmed || kokoroActionArmed) return;
    kokoroVisitArmed = true;
  } else if (kokoroActionArmed) {
    return;
  } else {
    kokoroActionArmed = true;
  }
  watchKokoroWarmTab();
  postKokoroWarm({ voiceId: id, hold });
}

export function requestCapacityWarm(input: {
  voiceId?: string | null;
  reason: "create" | "voice";
}): void {
  void fetch("/api/capacity/warm", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      voiceId: input.voiceId ?? null,
      reason: input.reason,
    }),
    keepalive: true,
  }).catch(() => {});
}

/**
 * Warm CPU, and Kokoro when that is the saved voice. A saved clone still
 * posts this create warm: the server answers with CPU only, and the clone
 * GPU starts on the first synthesis after the book is submitted.
 * Navigation does not wait on it.
 */
export function prepareNewAudiobook(): void {
  const pick = readStockVoicePick(undefined, peekViewerIdentity()?.key);
  requestCapacityWarm({
    voiceId: pick?.catalogVoiceId ?? null,
    reason: "create",
  });
  requestKokoroPrewarm(pick?.catalogVoiceId ?? "", "action");
}
