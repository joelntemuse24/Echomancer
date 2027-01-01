import { sentenceSpans } from "../../src/lib/player/read-along";
import { assignPlaybackRate } from "../../src/lib/player/playback-speed";
import { installMediaSessionActions } from "../../src/lib/player/media-session";
import { parts } from "./multipart";
import { request } from "./api";
import { clearCheckpoint, recover, recoveryKey, save, type Clip, type Source } from "./checkpoint";

let writes = Promise.resolve();
function queue(write: () => Promise<void>) {
  writes = writes.then(write).catch(() => { if (active) active.error = "Could not save playback on this device."; });
}
const media = navigator.mediaSession;
let active: Read | undefined;
const publish = (value: object | null) => chrome.runtime.sendMessage({ action: "state", value });

class Read {
  spans;
  index = 0;
  session = "";
  voice = "";
  paused = false;
  error = "";
  audio = new Audio();
  clips = new Map<number, Clip>();
  pending?: AbortController;
  loadingIndex?: number;
  latency = 0;
  failed?: { index: number; reason: string };
  resumeAt = 0;
  key?: CryptoKey;
  persistSource() {
    const snapshot = { ...this.source };
    queue(async () => {
      this.key ??= await recoveryKey(await chrome.runtime.sendMessage({ action: "recoveryKey", create: true }));
      await save(this.key, "source", snapshot);
    });
  }
  checkpoint() {
    const cursor = { index: this.index, session: this.session, voice: this.voice, paused: this.paused,
      error: this.error, time: this.resumeAt || this.audio.currentTime, speed: this.source.speed };
    queue(async () => save(this.key!, "cursor", cursor));
  }
  constructor(public source: Source, key?: CryptoKey) {
    this.key = key;
    if (!key) {
      queue(clearCheckpoint);
      this.persistSource();
    }
    this.spans = sentenceSpans(source.text);
    this.audio.onended = () => this.jump(1);
    this.audio.ontimeupdate = () => this.fill();
    this.audio.onplaying = () => { this.report(); this.fill(); };
    this.audio.onwaiting = () => this.report();
    this.audio.onerror = () => this.fail("Could not play this sentence.");
  }
  report() {
    if (active !== this) return;
    const { title, speed, id, text } = this.source;
    const { start, end } = this.spans[this.index]!;
    media.metadata = new MediaMetadata({ title, artist: this.voice });
    media.playbackState = this.paused ? "paused" : "playing";
    this.checkpoint();
    const state = { title, speed, id, start, end, time: this.resumeAt || this.audio.currentTime, sentence: text.slice(start, end), voice: this.voice,
      paused: this.paused, error: this.error, buffering: this.audio.readyState < HTMLMediaElement.HAVE_FUTURE_DATA };
    queue(async () => { if (active === this) await publish(state); });
  }
  release() {
    this.resumeAt = 0;
    this.audio.pause();
    if (this.audio.src) URL.revokeObjectURL(this.audio.src);
    this.audio.removeAttribute("src");
    this.audio.load();
  }
  async stop(replacing = false) {
    active = undefined;
    this.pending?.abort();
    this.release();
    this.clips.clear();
    media.metadata = null;
    media.playbackState = "none";
    queue(clearCheckpoint);
    if (!replacing) queue(async () => { await publish(null); });
    if (this.session) await request(`sessions/${encodeURIComponent(this.session)}`, "DELETE").catch(() => {});
  }
  fail(reason: string) {
    this.error = reason;
    this.pause();
  }
  pause() {
    this.paused = true;
    this.audio.pause();
    this.report();
  }
  play() {
    if (active !== this) return;
    if (this.error && this.audio.error) {
      this.release();
      this.clips.delete(this.index);
    }
    this.error = "";
    this.paused = false;
    const clip = this.clips.get(this.index);
    if (clip) {
      if (!this.audio.src) this.audio.src = URL.createObjectURL(clip.blob);
      if (this.resumeAt) {
        this.audio.currentTime = this.resumeAt;
        this.resumeAt = 0;
      }
      assignPlaybackRate(this.audio, this.source.speed);
      void this.audio.play().catch(error => {
        if (error.name !== "AbortError") this.fail("Could not play. Try again.");
      });
    }
    this.report();
    this.fill();
  }
  jump(delta: number) {
    const next = Math.max(0, this.index + delta);
    if (!this.spans[next]) return void this.stop();
    if (this.session && this.loadingIndex !== next && !this.clips.has(next)) {
      this.pending?.abort();
      this.pending = undefined;
    }
    this.release();
    this.index = next;
    this.play();
  }
  fill() {
    if (this.paused || this.pending || this !== active) return;
    // The cursor is also the queued destination. Even after eviction or retry,
    // create the session with sentence zero before seeking to that cursor.
    let i = this.session ? this.index : 0;
    let ahead = -this.audio.currentTime;
    while (this.clips.has(i)) ahead += this.clips.get(i++)!.seconds;
    if (!this.spans[i]) return;
    if (this.failed?.index === i) {
      if (i === this.index) {
        const { reason } = this.failed;
        this.failed = undefined;
        this.fail(reason);
      }
      return;
    }
    // Keep one successor ready. Extend the queue only if its remaining play
    // time falls below measured round-trip synthesis time at this rate.
    if (i > this.index + 1 && ahead / this.source.speed > this.latency) return;
    this.loadingIndex = i;
    const controller = this.pending = new AbortController();
    void this.load(i, controller.signal).catch(error => {
      if (controller.signal.aborted) return;
      if (!this.session || i === this.index || error.message === "Connect to Sonalit") this.fail(error.message);
      else this.failed = { index: i, reason: error.message };
    }).finally(() => {
      if (controller !== this.pending) return;
      this.pending = undefined;
      this.fill();
    });
  }
  async load(i: number, signal: AbortSignal) {
    const { start, end } = this.spans[i]!;
    const text = this.source.text.slice(start, end);
    const began = performance.now();
    const opening = !this.session;
    const response = this.session
      ? await request(`sessions/${encodeURIComponent(this.session)}/seek`, "POST", { sentenceIndex: i, start, text }, signal)
      : await request("sessions", "POST", { idempotencyKey: this.source.key, text }, signal);
    let meta;
    for await (const { json, bytes } of parts(response)) {
      signal.throwIfAborted();
      if (json) {
        const event = JSON.parse(new TextDecoder().decode(bytes));
        if (event.type === "session") {
          this.session = event.sessionId;
          this.voice = event.voice;
          this.checkpoint();
          if (opening && i !== this.index) return;
        } else if (event.type === "audio" && event.sentenceIndex === i) meta = event;
        else if (event.type === "completed" && this.clips.has(i) && this.session) return;
        else throw Error(event.type === "quota_reached" ? "Monthly hours exhausted" : event.error || "Could not read this sentence.");
      } else {
        if (!meta || !this.session) throw Error("Missing sentence details");
        this.latency = (performance.now() - began) / 1000;
        this.clips.set(i, { blob: new Blob([bytes], { type: meta.mimeType }), seconds: meta.durationSeconds });
        const clip = this.clips.get(i)!;
        queue(async () => save(this.key!, String(i), clip));
        if (i === this.index && !this.paused) this.play();
      }
    }
  }
}

installMediaSessionActions({
  metadata: null,
  setActionHandler: (action, handler) => media.setActionHandler(action,
    handler ? ({ seekOffset, seekTime }) => handler({ action, seekOffset, seekTime }) : null),
}, {
  play: () => active?.play(), pause: () => active?.pause(), previous: () => active?.jump(-1), next: () => active?.jump(1),
  seekBy: delta => active?.jump(Math.sign(delta)), seekTo: seconds => { if (active) active.audio.currentTime = seconds; },
}, { chapterSkip: true, skipSeconds: 10 });
media.setActionHandler("stop", () => void active?.stop());

async function restore() {
  const raw = await chrome.runtime.sendMessage({ action: "recoveryKey" });
  if (!raw) return;
  const key = await recoveryKey(raw);
  const saved = await recover(key);
  if (!saved) return;
  const { source, cursor, clips } = saved;
  const read = active = new Read({ ...source, speed: cursor.speed }, key);
  read.index = cursor.index;
  read.voice = cursor.voice;
  read.session = cursor.session;
  read.paused = cursor.paused;
  read.resumeAt = cursor.time;
  read.error = cursor.error;
  read.clips = clips;
}

async function dispatch(message: Source & { command: string }) {
  const { command } = message;
  if (!active) {
    try { await restore(); }
    catch {
      await clearCheckpoint();
      await publish(null);
      if (command !== "read" && command !== "stop") return;
    }
  }
  if (command === "read") {
    void active?.stop(true);
    active = new Read(message);
    active.play();
  } else if (command === "stop") {
    if (active) void active.stop();
    else {
      queue(clearCheckpoint);
      queue(async () => { await publish(null); });
    }
    await writes;
  } else if (active) {
    if (command === "toggle") {
      if (active.paused) active.play();
      else active.pause();
    }
    if (command === "retry") active.play();
    if (command === "previous") active.jump(-1);
    if (command === "next") active.jump(1);
    if (command === "speed") {
      active.source.speed = message.speed;
      assignPlaybackRate(active.audio, message.speed);
      active.report();
      active.fill();
    }
  }
}

let commands = Promise.resolve();
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || sender.tab || message?.target !== "audio") return;
  commands = commands.then(() => dispatch(message)).then(() => reply(true), () => reply(false));
  return true;
});
