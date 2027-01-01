import { connect, ready, token } from "./auth";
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
runtime.onInstalled.addListener(({ reason }) => {
  chrome.contextMenus.removeAll(() => chrome.contextMenus.create({ id: "read", title: "Read with Sonalit", contexts: ["selection"] }));
  if (reason === "install") void runtime.openOptionsPage();
});
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === "read" && tab?.id !== undefined) void send(tab.id, { capture: "selection" });
});
async function readPdf(tab: chrome.tabs.Tab) {
  if (!tab.url || !/^(https?|file):/.test(tab.url)) return false;
  const fileAccess = !tab.url.startsWith("file:") || await chrome.extension.isAllowedFileSchemeAccess();
  const { speed = 1 } = await local.get<{ speed?: number }>("speed");
  return player("pdf", { url: tab.url, fileAccess, key: crypto.randomUUID(), id: crypto.randomUUID(), title: "PDF", speed });
}

chrome.commands.onCommand.addListener((name, tab) => {
  if (name !== "read" || tab?.id === undefined) return;
  if (tab.url && /\.pdf(?:[?#]|$)/i.test(tab.url)) void readPdf(tab);
  else void send(tab.id, { capture: "page" });
});

async function handle(message: Record<string, unknown>, sender: chrome.runtime.MessageSender) {
  await ready;
  const { action, value } = message;
  const popup = sender.url === runtime.getURL("popup.html");
  const audio = sender.url === audioUrl;
  if (popup && action === "pdf") {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || tab.id !== message.tabId) return false;
    return readPdf(tab);
  }
  if (popup && action === "speed" && typeof value === "number" && PLAYBACK_SPEED_PRESETS.includes(value)) {
    await local.set({ speed: value });
    return player("speed", { speed: value });
  }
  if (popup && typeof action === "string" && ["previous", "next", "toggle", "stop", "retry"].includes(action)) {
    return player(action);
  }
  if (action === "token" && (audio || popup)) return token(typeof message.rejected === "string" ? message.rejected : undefined);
  if (audio && action === "state") {
    await session.set({ state: value });
    return broadcast({ state: value });
  }
  if (popup && action === "connect") {
    await connect();
    return true;
  }
  if (popup && action === "disconnect") {
    await player("stop");
    const access = await token();
    if (access) {
      const reply = await fetch("https://sonalit.io/api/reader/connection", {
        method: "DELETE", headers: { Authorization: `Bearer ${access}` }, credentials: "omit", redirect: "error",
      });
      if (!reply.ok && reply.status !== 401) throw Error();
    }
    await local.remove("credentials");
    return true;
  }
  if (popup && action === "restore") {
    await local.remove(["disabled", "hidden"]);
    return broadcast({ reload: true });
  }
  const tab = sender.tab?.id;
  if (tab === undefined || sender.frameId !== 0 || !sender.url || !/^https?:/.test(sender.url)) return;
  const host = new URL(sender.url).hostname;
  const { hidden = [], disabled, position, speed = 1 } = await local.get<{ hidden?: string[]; disabled?: boolean; position?: object; speed?: number }>(["hidden", "disabled", "position", "speed"]);
  if (action === "init") return { hidden: disabled || hidden.includes(host) || /(^|\.)sonalit\.io$/.test(host), position,
    state: (await session.get("state")).state };
  if (action === "position" && typeof value === "number" && value >= 0 && value <= 1 && typeof message.left === "boolean") {
    return local.set({ position: { y: value, left: message.left } });
  }
  if (action === "hide" || action === "disable") {
    await local.set<{ hidden: string[]; disabled: boolean }>(action === "hide" ? { hidden: [...new Set([...hidden, host])] } : { disabled: true });
    return broadcast({ reload: true });
  }
  if (action === "read" && typeof value === "string" && value.trim() && typeof message.id === "string" && typeof message.title === "string") {
    return player("read", { text: value, id: message.id, key: crypto.randomUUID(), title: message.title, speed });
  }
  if (action === "speed" && typeof value === "number" && PLAYBACK_SPEED_PRESETS.includes(value)) {
    await local.set({ speed: value });
    return player("speed", { speed: value });
  }
  if (typeof action === "string" && ["previous", "next", "toggle", "stop", "retry"].includes(action)) return player(action);
  if (action === "options") return runtime.openOptionsPage();
}

runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== runtime.id || !message || message.target || typeof message.action !== "string") return;
  void handle(message, sender).then(reply, () => reply(null));
  return true;
});
