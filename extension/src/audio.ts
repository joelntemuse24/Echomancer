import { readerPieceSpans } from "../../src/lib/reader/pieces";
import { assignPlaybackRate } from "../../src/lib/player/playback-speed";
import { installMediaSessionActions } from "../../src/lib/player/media-session";
import { parts } from "./multipart";
import { request } from "./api";
import { extractPdf, PdfError } from "./pdf";

type Source = { key: string; id: string; text: string; title: string; speed: number };
type Clip = { blob: Blob; seconds: number };
const media = navigator.mediaSession;
let active: Read | undefined;
let documentRead: AbortController | undefined;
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
  pages?: ReturnType<typeof extractPdf>;
  gettingPage = false;
  advanceOnPage = false;
  afterFirstPlay?: () => void;
  reopen?: (page: number) => ReturnType<typeof extractPdf>;
  lastPage = 0;

  constructor(public source: Source) {
    this.spans = readerPieceSpans(source.text);
    this.audio.onended = () => this.jump(1);
    this.audio.ontimeupdate = () => this.fill();
    this.audio.onplaying = () => {
      const started = this.afterFirstPlay;
      this.afterFirstPlay = undefined;
      started?.();
      this.report(); this.fill();
    };
    this.audio.onwaiting = () => this.report();
    this.audio.onerror = () => this.fail("Could not play this sentence.");
  }
  report() {
    if (active !== this) return;
    const { title, speed, id, text } = this.source;
    const { start, end } = this.spans[this.index]!;
    media.metadata = new MediaMetadata({ title, artist: this.voice });
    media.playbackState = this.paused ? "paused" : "playing";
    void publish({ title, speed, id, start, end, sentence: text.slice(start, end), voice: this.voice,
      paused: this.paused, error: this.error, buffering: this.audio.readyState < HTMLMediaElement.HAVE_FUTURE_DATA });
  }
  release() {
    this.audio.pause();
    if (this.audio.src) URL.revokeObjectURL(this.audio.src);
    this.audio.removeAttribute("src");
    this.audio.load();
  }
  async stop(replacing = false) {
    active = undefined;
    documentRead?.abort();
    void this.pages?.return(undefined);
    this.pending?.abort();
    this.release();
    this.clips.clear();
    media.metadata = null;
    media.playbackState = "none";
    if (!replacing) void publish(null);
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
    if (this.advanceOnPage && !this.gettingPage && !this.afterFirstPlay) {
      this.paused = false;
      this.error = "";
      this.jump(1);
      return;
    }
    if (this.error && this.audio.error) {
      this.release();
      this.clips.delete(this.index);
    }
    this.error = "";
    this.paused = false;
    const clip = this.clips.get(this.index);
    if (clip) {
      if (!this.audio.src) this.audio.src = URL.createObjectURL(clip.blob);
      assignPlaybackRate(this.audio, this.source.speed);
      void this.audio.play().catch(error => {
        if (error.name !== "AbortError") this.fail("Could not play. Try again.");
      });
    }
    this.report();
    this.fill();
  }
  async appendPage() {
    if (!this.pages || this.gettingPage || active !== this || this.afterFirstPlay) return;
    this.gettingPage = true;
    try {
      const page = await this.pages.next();
      if (active !== this) return;
      if (page.done) this.pages = undefined;
      else {
        this.lastPage = page.value.page;
        const offset = this.source.text.length + 2;
        this.source.text += "\n\n" + page.value.text;
        for (const span of readerPieceSpans(page.value.text)) {
          this.spans.push({ start: span.start + offset, end: span.end + offset });
        }
      }
    } catch {
      if (active !== this) return;
      this.pages = this.reopen?.(this.lastPage + 1);
      this.fail("Could not read the next PDF page. Try again.");
      return;
    } finally {
      this.gettingPage = false;
    }
    if (this.paused) return;
    if (this.advanceOnPage) this.jump(1);
    else this.fill();
  }

  jump(delta: number) {
    const next = Math.max(0, this.index + delta);
    this.advanceOnPage = false;
    if (!this.spans[next] && this.pages) {
      this.advanceOnPage = true;
      void this.appendPage();
      return;
    }
    if (!this.spans[next]) return void this.stop();
    if (!this.session && next !== 0) return;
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
    let i = this.index;
    let ahead = -this.audio.currentTime;
    while (this.clips.has(i)) ahead += this.clips.get(i++)!.seconds;
    if (!this.spans[i]) {
      if (!this.afterFirstPlay && this.clips.has(this.index)) void this.appendPage();
      return;
    }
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
      if (i === this.index || error.message === "Connect to Sonalit") this.fail(error.message);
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
        } else if (event.type === "audio" && event.sentenceIndex === i) meta = event;
        else if (event.type === "completed" && this.clips.has(i) && this.session) return;
        else throw Error(event.type === "quota_reached" ? "Monthly hours exhausted" : event.error || "Could not read this sentence.");
      } else {
        if (!meta || !this.session) throw Error("Missing sentence details");
        this.latency = (performance.now() - began) / 1000;
        this.clips.set(i, { blob: new Blob([bytes], { type: meta.mimeType }), seconds: meta.durationSeconds });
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

async function startPdf(message: Source & { url: string; fileAccess: boolean }) {
  documentRead?.abort();
  void active?.stop(true);
  const controller = documentRead = new AbortController();
  const pages = extractPdf(message.url, { signal: controller.signal, hasFileAccess: async () => message.fileAccess });
  const { title, key, id, speed } = message;
  try {
    const first = await pages.next();
    if (controller.signal.aborted || first.done) return;
    const read = active = new Read({ title, key, id, speed, text: first.value.text });
    read.pages = pages;
    read.lastPage = first.value.page;
    read.reopen = currentPage => extractPdf(message.url, {
      currentPage, signal: controller.signal, hasFileAccess: async () => message.fileAccess,
    });
    read.afterFirstPlay = () => void read.appendPage();
    read.play();
  } catch (error) {
    if (!controller.signal.aborted) void publish({ id, title, paused: true, speed, sentence: "", voice: "",
      error: error instanceof PdfError ? error.message : "Could not read the PDF." });
  }
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || sender.tab || message?.target !== "audio") return;
  const { command } = message;
  if (command === "pdf") {
    void startPdf(message);
  } else if (command === "read") {
    documentRead?.abort();
    void active?.stop(true);
    active = new Read(message);
    active.play();
  } else if (command === "stop") {
    documentRead?.abort();
    void (active?.stop() ?? publish(null)).then(() => reply(true));
    return true;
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
  reply(true);
});
