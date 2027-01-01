import { clearCheckpoint } from "./checkpoint";
import { connect, disconnect, ready, token } from "./auth";
import { PLAYBACK_SPEED_PRESETS } from "../../src/lib/player/playback-speed";

const runtime = chrome.runtime;
const local = chrome.storage.local;
const session = chrome.storage.session;
const audioUrl = runtime.getURL("audio.html");
let opening: Promise<void> | undefined;
async function ensureAudio() {
  const contexts = await runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT] });
  if (!contexts.length) await chrome.offscreen.createDocument({
    url: audioUrl, reasons: [chrome.offscreen.Reason.AUDIO_PLAYBACK], justification: "Continue reading across page navigation",
  });
}
async function player(command: string, data = {}) {
  await (opening ??= ensureAudio().finally(() => { opening = undefined; }));
  return runtime.sendMessage({ target: "audio", command, ...data });
}
function send(tab: number, data: object) {
  return chrome.tabs.sendMessage(tab, data, { frameId: 0 }).catch(() => null);
}
async function broadcast(data: object) {
  const tabs = await chrome.tabs.query({});
  await Promise.all(tabs.map(tab => tab.id === undefined ? null : send(tab.id, data)));
}
chrome.tabs.onActivated.addListener(({ windowId, tabId }) => {
  void chrome.tabs.query({ windowId }).then(tabs => {
    for (const tab of tabs) {
      if (tab.id !== undefined) void send(tab.id, { foreground: tab.id === tabId });
    }
  });
});
runtime.onStartup.addListener(() => { void clearCheckpoint(); });
runtime.onInstalled.addListener(({ reason }) => {
  chrome.contextMenus.removeAll(() => chrome.contextMenus.create({ id: "read", title: "Read with Sonalit", contexts: ["selection"] }));
  if (reason === "install") void runtime.openOptionsPage();
});
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === "read" && tab?.id !== undefined) void send(tab.id, { capture: "selection" });
});
async function target(tab: chrome.tabs.Tab) {
  if (tab.id === undefined || !tab.url || !/^(https?|file):/.test(tab.url)) return null;
  const { hostname, pathname } = new URL(tab.url);
  if (["chromewebstore.google.com", "microsoftedge.microsoft.com"].includes(hostname) ||
      (hostname === "chrome.google.com" && pathname.startsWith("/webstore"))) return null;
  const probe = await send(tab.id, { probe: true });
  if (probe && !probe.pdf) return { kind: "page", hidden: probe.hidden };
  if (tab.url.startsWith("file:") && !/\.pdf$/i.test(pathname)) return null;
  return { kind: "pdf", hidden: true };
}

// Keep the address out of session state. A reload changes documentId even at the same URL.
async function readPdf(tab: chrome.tabs.Tab, retry?: { id: string; binding: string }) {
  if (tab.id === undefined || !tab.url || !tab.active || tab.pendingUrl) return false;
  const frame = await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 });
  if (!frame?.documentId || frame.url !== tab.url) return false;
  const identity = JSON.stringify([tab.id, frame.documentId, tab.url]);
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity));
  const binding = btoa(String.fromCharCode(...new Uint8Array(hash)));
  if (retry && binding !== retry.binding) return false;
  const fileAccess = !tab.url.startsWith("file:") || await chrome.extension.isAllowedFileSchemeAccess();
  const { speed = 1 } = await local.get<{ speed?: number }>("speed");
  return player("pdf", { url: tab.url, fileAccess, binding, retryId: retry?.id,
    key: crypto.randomUUID(), id: crypto.randomUUID(), title: "PDF", speed });
}

async function retryRead(id: unknown) {
  const { state } = await session.get<{ state?: { id: string; pdfBinding?: string } }>("state");
  if (!state || state.id !== id) return false;
  if (!state.pdfBinding) return player("retry", { id });
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return !!tab && readPdf(tab, { id: state.id, binding: state.pdfBinding });
}

chrome.commands.onCommand.addListener(async (name, tab) => {
  if (name !== "read" || tab?.id === undefined) return;
  const source = await target(tab);
  if (source?.kind === "pdf") await readPdf(tab);
  else if (source) await send(tab.id, { capture: "page" });
});

async function handle(message: Record<string, unknown>, sender: chrome.runtime.MessageSender) {
  await ready;
  const { action, value } = message;
  const popup = sender.url === runtime.getURL("popup.html");
  const audio = sender.url === audioUrl;
  if (popup && action === "target") {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab && tab.id === message.tabId ? target(tab) : null;
  }
  if (popup && action === "pdf") {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || tab.id !== message.tabId || (await target(tab))?.kind !== "pdf") return false;
    return readPdf(tab);
  }
  if (popup && action === "speed" && typeof value === "number" && PLAYBACK_SPEED_PRESETS.includes(value)) {
    await local.set({ speed: value });
    return player("speed", { speed: value });
  }
  if (popup && action === "retry") return retryRead(message.id);
  if (popup && typeof action === "string" && ["previous", "next", "toggle", "stop"].includes(action)) {
    return player(action);
  }
  if (action === "token" && (audio || popup)) return token(typeof message.rejected === "string" ? message.rejected : undefined);
  if (audio && action === "confirmRetry") {
    const { state } = await session.get<{ state?: { id: string } }>("state");
    return state?.id === message.id;
  }
  if (audio && action === "recoveryKey") {
    if (!message.create) return (await session.get("recoveryKey")).recoveryKey;
    const recoveryKey = Array.from(crypto.getRandomValues(new Uint8Array(32)));
    await session.set({ recoveryKey });
    return recoveryKey;
  }
  if (audio && action === "state") {
    if (value) await session.set({ state: value });
    else await session.remove(["state", "recoveryKey", "sourceDocument"]);
    void broadcast({ playback: (value as { id: string } | null)?.id ?? null });
    return true;
  }
  if (popup && action === "connect") {
    await connect();
    return true;
  }
  if (popup && action === "disconnect") {
    const revoked = disconnect().catch(() => false);
    try {
      await player("stop");
    } finally {
      await chrome.offscreen.closeDocument().catch(() => {});
      await session.remove(["state", "recoveryKey", "sourceDocument"]);
      await clearCheckpoint();
      await broadcast({ playback: null });
    }
    return { revoked: await revoked };
  }
  if (popup && action === "restore") {
    await local.remove(["disabled", "hidden"]);
    return broadcast({ reload: true });
  }
  const tab = sender.tab?.id;
  if (tab === undefined || sender.frameId !== 0 || !sender.url || !/^https?:/.test(sender.url)) return;
  const host = new URL(sender.url).hostname;
  const { hidden = [], disabled, position, speed = 1 } = await local.get<{ hidden?: string[]; disabled?: boolean; position?: object; speed?: number }>(["hidden", "disabled", "position", "speed"]);
  const blocked = disabled || hidden.includes(host) || /(^|\.)sonalit\.io$/.test(host);
  if (action === "init" || action === "details") {
    const { state } = await session.get<{ state?: { id: string } }>("state");
    if (action === "init") return { hidden: blocked, position, playback: state?.id ?? null };
    if (!state || state.id !== message.id || blocked || !sender.tab?.active || sender.tab.discarded) return null;
    const { sourceDocument } = await session.get<{ sourceDocument?: { id: string; document: string } }>("sourceDocument");
    const source = sourceDocument?.id === state.id && sender.documentId === sourceDocument.document;
    if (message.expanded === true || source) return { ...state, pdfBinding: undefined };
    return null;
  }
  if (action === "position" && typeof value === "number" && value >= 0 && value <= 1 && typeof message.left === "boolean") {
    return local.set({ position: { y: value, left: message.left } });
  }
  if (action === "hide" || action === "disable") {
    await local.set<{ hidden: string[]; disabled: boolean }>(action === "hide" ? { hidden: [...new Set([...hidden, host])] } : { disabled: true });
    return broadcast({ reload: true });
  }
  if (action === "read" && typeof value === "string" && value.trim() && typeof message.id === "string" && typeof message.title === "string") {
    await session.set({ sourceDocument: { id: message.id, document: sender.documentId ?? null } });
    return player("read", { text: value, id: message.id, key: crypto.randomUUID(), title: message.title, speed });
  }
  if (action === "speed" && typeof value === "number" && PLAYBACK_SPEED_PRESETS.includes(value)) {
    await local.set({ speed: value });
    return player("speed", { speed: value });
  }
  if (typeof action === "string" && ["previous", "next", "toggle", "stop"].includes(action)) return player(action);
  if (action === "retry") return retryRead(message.id);
  if (action === "options") return runtime.openOptionsPage();
}

runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== runtime.id || !message || message.target || typeof message.action !== "string") return;
  void handle(message, sender).then(reply, () => reply(null));
  return true;
});
