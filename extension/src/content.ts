import { extractHtml, type Passage } from "./extract-html";
import { READER_NAME } from "../../src/lib/reader/name";
import { PLAYBACK_SPEED_PRESETS, formatPlaybackSpeed } from "../../src/lib/player/playback-speed";
declare const SONALIT_ICON: string;

type State = { id: string; title: string; voice: string; sentence: string; speed: number;
  start: number; end: number; paused: boolean; buffering: boolean; error: string };
const send = (action: string, value?: unknown, extra = {}) => chrome.runtime.sendMessage({ action, value, ...extra });
const host = document.createElement("div");
host.style.cssText = "all:initial!important;position:fixed!important;z-index:2147483647!important";
const root = host.attachShadow({ mode: "closed" });
root.innerHTML = `<style>
section {color-scheme:light dark;color:CanvasText;background:Canvas;font:14px/1.45 system-ui;box-shadow:0 3px 25px #0003;
 border-radius:18px;overflow:auto;max-height:95vh;max-width:95vw;border:1px solid #9995}
button, select {background:#89858a20;border:none;border-radius:12px;padding:8px;cursor:pointer;color:inherit;font:inherit}
button:hover,select:hover {background:#9995} :focus-visible {outline:3px solid #d89916;outline-offset:-3px}
#dock {padding:0;display:flex;align-items:center;touch-action:none} img {width:40px;height:40px;border-radius:14px}
header {display:flex;align-items:center;justify-content:space-between} article {padding:10px;width:284px;overflow-wrap:anywhere}
#sentence {max-height:7em;overflow:auto} a {color:inherit} #toggle {background:#ffd875;color:#141314}
</style><section><header><button id="dock"><img draggable="false" alt=""></button><button aria-label="Hide options" id="menu">⋮</button></header>
<article id="hide" hidden><button id="site">Hide on this site</button> <button id="all">Turn off everywhere</button></article>
<article id="panel" hidden><strong></strong><div id="voice"></div><p id="sentence"></p><p role="status"></p>
<div id="controls"><button id="prev" aria-label="Previous sentence">◀</button> <button id="toggle"></button> <button id="next" aria-label="Next sentence">▶</button> <select aria-label="Speed"></select></div>
<button id="follow" hidden>Follow sentence</button> <button id="connect" hidden>Connect to Sonalit</button>
<a hidden target="_blank" rel="noreferrer"></a> <button id="stop">Stop</button></article></section>`;
const el = (selector: string) => root.querySelector<HTMLElement>(selector)!;
root.querySelector("img")!.src = SONALIT_ICON;
const speed = root.querySelector("select")!;
for (const rate of PLAYBACK_SPEED_PRESETS) speed.add(new Option(formatPlaybackSpeed(rate), String(rate)));
const dock = el("#dock");
const panel = el("#panel");
let state: State | null = null;
let passage: Passage | undefined;
let sourceId = "";
let playback: string | null = null;
let revision = 0;
let foreground = true;
function refresh(id: string | null) {
  playback = id;
  const current = ++revision;
  if (!id) return render(null);
  const expanded = !panel.hidden;
  const placeholder = { id, title: "", sentence: "", voice: "", error: "", start: 0, end: 0, speed: 1, paused: false, buffering: true };
  if (hidden || !foreground || document.hidden || (!expanded && sourceId !== id)) {
    if (hidden) panel.hidden = true;
    render(placeholder);
    return;
  }
  void send("details", undefined, { id, expanded }).then(details => {
    if (revision === current && !document.hidden && !hidden) render(details ?? placeholder);
  });
}
document.addEventListener("visibilitychange", () => refresh(playback));
let hidden = true;
let following = true;
let position = { y: 0.5, left: false };
function place() {
  const space = Math.max(0, innerHeight - host.offsetHeight);
  host.style.setProperty("top", `${space * position.y}px`, "important");
  host.style.setProperty("left", position.left ? "0" : "auto", "important");
  host.style.setProperty("right", position.left ? "auto" : "0", "important");
}
new ResizeObserver(place).observe(host);
window.addEventListener("resize", place);
function follow() {
  if (!state || !passage || !following) return;
  const range = passage.ranges(state.start, state.end)[0];
  if (!range) return;
  const rect = range.getBoundingClientRect();
  if (rect.top < 0 || rect.bottom > innerHeight) window.scrollBy(0, rect.top - innerHeight / 2);
}
function detach() {
  if (passage) { following = false; el("#follow").hidden = false; }
}
window.addEventListener("wheel", detach, { passive: true });
window.addEventListener("touchmove", detach, { passive: true });
window.addEventListener("keydown", e => { if (["PageDown", "PageUp", "Home", "End", "ArrowDown", "ArrowUp", " "].includes(e.key)) detach(); });
function render(next: State | null, notice = "") {
  if (sourceId && sourceId !== next?.id) {
    passage?.dispose();
    passage = undefined;
    sourceId = "";
  }
  state = next;
  if (!state && !notice) panel.hidden = true;
  if (!hidden) {
    if (!host.isConnected) document.documentElement.append(host);
    place();
  } else host.remove();
  dock.setAttribute("aria-label", state ? (panel.hidden ? "Open player" : "Collapse player") : `Read with ${READER_NAME}`);
  el("strong").textContent = state?.title || READER_NAME;
  el("#voice").textContent = state?.voice || "";
  el("#sentence").textContent = state?.sentence || "";
  const error = state?.error || notice;
  el("[role=status]").textContent = error || (state?.buffering && !state.paused ? "Buffering…" : "");
  el("#controls").hidden = !state;
  el("#toggle").textContent = error ? "Retry" : state?.paused ? "Play" : "Pause";
  el("#connect").hidden = error !== "Connect to Sonalit";
  const link = root.querySelector("a")!;
  link.hidden = !error || !state;
  const quota = error === "Monthly hours exhausted";
  link.href = `https://sonalit.io/${quota ? "pricing" : "dashboard/voice"}`;
  link.textContent = quota ? "Plans" : "Voice settings";
  speed.value = String(state?.speed ?? 1);
  el("#follow").hidden = following || !passage;
  if (state && passage && passage.highlight(state.start, state.end)) follow();
}
async function capture(selectionOnly = false) {
  const next = extractHtml(document);
  panel.hidden = hidden;
  if (!next || (selectionOnly && next.mode !== "selection")) {
    next?.dispose();
    if (!hidden) render(state, "Select some readable text and try again.");
    return false;
  }
  passage?.dispose();
  if (hidden) next.dispose();
  passage = hidden ? undefined : next;
  following = true;
  sourceId = crypto.getRandomValues(new Uint8Array(16)).reduce((s,b) => s+b.toString(16).padStart(2,"0"), "");
  playback = sourceId;
  revision++;
  const title = next.mode === "selection" ? "Selected text" : document.title;
  if (!hidden) render({ id: sourceId, title, voice: "", sentence: "", start: 0, end: 0, paused: false, speed: 1, buffering: true, error: "" });
  const ok = await send("read", next.text, { title, id: sourceId });
  if (!ok && !hidden) render(null, "Could not start. Try again.");
  return !!ok;
}
let drag: { x: number; y: number; moved: boolean } | undefined;
dock.onpointerdown = e => {
  if (!e.isTrusted || e.button !== 0) return;
  e.preventDefault();
  dock.setPointerCapture(e.pointerId);
  drag = { x: e.clientX, y: e.clientY, moved: false };
};
dock.onpointermove = e => {
  if (!drag || !e.isTrusted) return;
  if (!drag.moved && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 5) return;
  drag.moved = true;
  position = { left: e.clientX < innerWidth / 2, y: e.clientY / innerHeight };
  place();
};
dock.onpointercancel = () => { drag = undefined; };
dock.onpointerup = e => {
  if (!drag || !e.isTrusted) return;
  if (drag.moved) void send("position", position.y, { left: position.left });
  else activate();
  drag = undefined;
};
function activate() {
  if (!state) capture();
  else { panel.hidden = !panel.hidden; refresh(state.id); }
}
function click(selector: string, fn: () => void) {
  el(selector).onclick = event => { if (event.isTrusted) fn(); };
}
dock.onclick = e => { if (e.isTrusted && !e.detail) activate(); };
click("#menu", () => { el("#hide").hidden = !el("#hide").hidden; });
click("#site", () => { el("#hide").hidden = true; void send("hide"); });
click("#all", () => { el("#hide").hidden = true; void send("disable"); });
click("#prev", () => void send("previous"));
click("#next", () => void send("next"));
click("#toggle", () => void send(state?.error ? "retry" : "toggle", undefined, { id: state?.id }));
click("#connect", () => void send("options"));
click("#stop", () => { refresh(null); void send("stop"); });
click("#follow", () => { following = true; el("#follow").hidden = true; follow(); });
speed.onchange = () => void send("speed", Number(speed.value));
async function init() {
  const prefs = await send("init");
  hidden = prefs.hidden;
  if (hidden) {
    panel.hidden = true;
    passage?.dispose();
    passage = undefined;
  }
  position = prefs.position ?? position;
  refresh(prefs.playback);
}
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return;
  if (typeof message.foreground === "boolean") {
    foreground = message.foreground;
    refresh(playback);
  }
  if (message.probe) return reply({ pdf: document.contentType === "application/pdf", hidden });
  if (message.capture) {
    void capture(message.capture === "selection").then(reply, () => reply(false));
    return true;
  }
  if ("playback" in message) refresh(message.playback);
  if (message.reload) void init();
  reply(true);
});
void init();
