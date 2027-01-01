import { READER_NAME } from "../../src/lib/reader/name";
import { request } from "./api";

document.body.innerHTML = `<style>
:root { color-scheme: light dark } body { margin: 24px auto; padding: 0 20px; width: 300px; font: 15px/1.5 system-ui }
button { padding: 10px; border: 0; border-radius: 12px; font: inherit; cursor: pointer; margin: 4px }
#read { background: #ffd875; color: #141314 } a { color: inherit }
</style><h2></h2>
<p>Website access lets the floating tab appear on web pages. Only when you ask to read do we extract your selection or article. We send its text to Sonalit for speech, never the page address. Reading uses your plan hours.</p>
<p id="status" role="status"></p><button id="read">Read with Sonalit</button>
<section id="player" hidden><p id="sentence" role="status"></p>
<button data-command="previous">Previous</button><button data-command="toggle">Pause</button>
<button data-command="next">Next</button><button data-command="stop">Stop</button>
<a target="_blank" href="https://sonalit.io/" hidden id="upload">Upload a PDF on Sonalit</a></section>
<button id="auth">Connect to Sonalit</button><button id="restore">Restore all hidden tabs</button>
<p><a target="_blank" href="https://sonalit.io/dashboard/voice">Change reading voice</a> · <a target="_blank" href="https://sonalit.io/privacy">Privacy</a></p>`;
document.querySelector("h2")!.textContent = READER_NAME;
const info = document.querySelector("#status")!;
const auth = document.querySelector<HTMLButtonElement>("#auth")!;
const read = document.querySelector<HTMLButtonElement>("#read")!;
const send = (action: string) => chrome.runtime.sendMessage({ action });
type Playback = { paused: boolean; error: string; sentence: string; voice: string; title: string };
function show(state?: Playback) {
  document.querySelector<HTMLElement>("#player")!.hidden = !state;
  document.querySelector("#sentence")!.textContent = state?.error || state?.sentence || "";
  document.querySelector<HTMLElement>("#upload")!.hidden = !(state?.error && state.title === "PDF");
  document.querySelector('[data-command="toggle"]')!.textContent = state?.paused ? "Play" : "Pause";
}
chrome.storage.session.onChanged.addListener(changes => {
  if (changes.state) show(changes.state.newValue as Playback);
});
for (const button of document.querySelectorAll<HTMLButtonElement>("[data-command]")) {
  button.onclick = () => void send(button.dataset.command!);
}

async function setup() {
  show((await chrome.storage.session.get("state")).state as Playback);
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const options = tab?.url === location.href;
  const allowed = tab?.id && await chrome.tabs.sendMessage(tab.id, { probe: true }).catch(() => false);
  const pdf = tab?.url && /^(https?|file):/.test(tab.url) && /\.pdf(?:[?#]|$)/i.test(tab.url);
  read.hidden = !allowed && !pdf;
  if (pdf) read.textContent = "Read PDF with Sonalit";
  if (!allowed && !pdf && !options) info.textContent = "Your browser blocks reading here. Open a regular web page.";
  read.onclick = async () => {
    if (pdf) {
      info.textContent = "Opening PDF...";
      const ok = await chrome.runtime.sendMessage({ action: "pdf", tabId: tab.id });
      info.textContent = ok ? "" : "Could not open this PDF. Check file access or upload it on Sonalit.";
      return;
    }
    await chrome.tabs.sendMessage(tab!.id!, { capture: "page" });
    window.close();
  };
  const connected = !!(await chrome.storage.local.get("credentials")).credentials;
  auth.textContent = connected ? "Disconnect" : "Connect to Sonalit";
  auth.onclick = async () => {
    auth.disabled = true;
    if (await send(connected ? "disconnect" : "connect")) location.reload();
    else {
      info.textContent = "Connection could not be changed. Try again.";
      auth.disabled = false;
    }
  };
  if (connected) {
    try {
      const { voice, remainingHours } = await (await request("me")).json();
      info.append(` ${voice} · ${remainingHours === null ? "Unlimited" : remainingHours + " hours left"}`);
    } catch (error) { info.append(` ${(error as Error).message}`); }
  }
}
document.querySelector<HTMLButtonElement>("#restore")!.onclick = async () => {
  await send("restore");
  info.textContent = "Floating tabs restored.";
};
void setup();
