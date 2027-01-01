import { readerPieceSpans } from "../../src/lib/reader/pieces";
import { sentenceSpans } from "../../src/lib/player/sentence-spans";
import { assignPlaybackRate } from "../../src/lib/player/playback-speed";
import { installMediaSessionActions } from "../../src/lib/player/media-session";
import { parts } from "./multipart";
import { request } from "./api";
import { extractPdf, PdfError } from "./pdf";
import { clearCheckpoint, recover, recoveryKey, save, type Clip, type Source } from "./checkpoint";

let writes = Promise.resolve();
function queue(write: () => Promise<void>) {
  writes = writes.then(write).catch(() => { if (active) active.error = "Could not save playback on this device."; });
}
const media = navigator.mediaSession;
let active: Read | undefined;
let documentRead: AbortController | undefined;
const publish = (value: object | null) => chrome.runtime.sendMessage({ action: "state", value });

class Read {
  spans;
  sentenceStarts: Set<number>;
  index = 0;
  fragment = 0;
  get current() { return this.clips.get(this.index)?.[this.fragment]; }
  session = "";
  voice = "";
  paused = false;
  error = "";
  audio = new Audio();
  clips = new Map<number, Clip[]>();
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
    const cursor = { index: this.index, fragment: this.fragment, session: this.session, voice: this.voice, paused: this.paused,
      error: this.error, time: this.resumeAt || this.audio.currentTime, speed: this.source.speed };
    queue(async () => save(this.key!, "cursor", cursor));
  }
  constructor(public source: Source, key?: CryptoKey) {
    this.key = key;
    if (!key) {
      queue(clearCheckpoint);
      this.persistSource();
    }
    this.spans = readerPieceSpans(source.text);
    this.sentenceStarts = new Set(sentenceSpans(source.text).map(span => span.start));
    this.audio.onended = () => this.jump(1, true);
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
    const span = this.spans[this.index]!;
    const start = this.current?.start ?? span.start;
    const end = this.current?.end ?? this.current?.quotaEnd ?? span.end;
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
    documentRead?.abort();
    void this.pages?.return(undefined);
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
    if (this.advanceOnPage && !this.gettingPage && !this.afterFirstPlay) {
      this.paused = false;
      this.error = "";
      this.jump(1);
      return;
    }
    if (this.error && this.audio.error) {
      this.release();
      this.clips.get(this.index)?.splice(this.fragment);
    }
    this.error = "";
    this.paused = false;
    const clip = this.current;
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
  async appendPage() {
    if (!this.pages || this.gettingPage || active !== this || this.afterFirstPlay) return;
    this.gettingPage = true;
    try {
      const page = await this.pages.next();
      if (active !== this) return;
      if (page.done) this.pages = undefined;
      else {
        this.lastPage = page.value.page;
        if (this.source.pdf) this.source.pdf = this.lastPage < page.value.totalPages
          ? { ...this.source.pdf, page: this.lastPage } : undefined;
        const offset = this.source.text.length + 2;
        this.source.text += "\n\n" + page.value.text;
        this.persistSource();
        for (const span of sentenceSpans(page.value.text)) this.sentenceStarts.add(span.start + offset);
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

  jump(delta: number, natural = false) {
    if (this !== active) return;
    if (natural && this.current?.more) {
      this.release();
      this.fragment++;
      if (this.paused) this.report();
      else this.play();
      return;
    }
    let next = this.index;
    if (natural) next++;
    else if (delta > 0) {
      next++;
      while (this.spans[next] && !this.sentenceStarts.has(this.spans[next]!.start)) next++;
    } else if (delta < 0) {
      while (next > 0 && !this.sentenceStarts.has(this.spans[next]!.start)) next--;
      if (next > 0) next--;
      while (next > 0 && !this.sentenceStarts.has(this.spans[next]!.start)) next--;
    }
    if (delta > 0 && this.clips.get(this.index)?.at(-1)?.quotaEnd !== undefined) return this.fail("Monthly hours exhausted");
    this.advanceOnPage = false;
    if (!this.spans[next] && this.pages) {
      this.advanceOnPage = true;
      void this.appendPage();
      return;
    }
    if (!this.spans[next]) return void this.stop();
    // Keep the request at the first gap after the destination. A cached
    // prefix alone is not enough: its missing suffix takes priority.
    if (this.session && !natural && this.pending && !this.canReachPending(next)) {
      this.pending?.abort();
      this.pending = undefined;
    }
    this.release();
    this.index = next;
    this.fragment = 0;
    this.play();
  }
  canReachPending(next: number) {
    if (this.loadingIndex === undefined || next > this.loadingIndex) return false;
    for (let i = next; i < this.loadingIndex; i++) {
      const last = this.clips.get(i)?.at(-1);
      if (!last || last.more || last.quotaEnd !== undefined) return false;
    }
    return true;
  }
  fill() {
    if (this.paused || this.pending || this !== active) return;
    // The cursor is also the queued destination. Even after eviction or retry,
    // create the session with sentence zero before seeking to that cursor.
    let i = this.session ? this.index : 0;
    let ahead = -this.audio.currentTime;
    while (this.clips.has(i)) {
      const group = this.clips.get(i)!;
      if (group.at(-1)?.quotaEnd !== undefined) return;
      if (!group.length || group.at(-1)?.more) break;
      for (let j = i === this.index ? this.fragment : 0; j < group.length; j++) ahead += group[j]!.seconds;
      i++;
    }
    if (!this.spans[i]) {
      if (!this.afterFirstPlay && this.clips.has(this.index)) void this.appendPage();
      return;
    }
    if (this.failed?.index === i) {
      if (i === this.index && !this.current) {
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
      // Let already delivered fragments finish before offering retry at the gap.
      if (!this.session || (i === this.index && !this.current) || error.message === "Connect to Sonalit") this.fail(error.message);
      else this.failed = { index: i, reason: error.message };
    }).finally(() => {
      if (controller !== this.pending) return;
      this.pending = undefined;
      this.fill();
    });
  }
  // A retry can exhaust the allowance exactly at the last cached boundary.
  // Retire the continuation without replaying the prefix or skipping ahead.
  endAtQuota(i: number, group: Clip[]) {
    const last = group.at(-1);
    if (!last?.more || last.end === undefined) return;
    const final = { ...last, more: false, resumeToken: undefined, quotaEnd: last.end };
    const ordinal = group.length - 1;
    group[ordinal] = final;
    queue(async () => save(this.key!, `${i}:${ordinal}`, final));
    if (this.index === i && this.fragment > ordinal) {
      this.fragment = ordinal;
      this.fail("Monthly hours exhausted");
    }
  }
  async load(i: number, signal: AbortSignal) {
    const { start, end } = this.spans[i]!;
    const text = this.source.text.slice(start, end);
    const began = performance.now();
    const group = this.clips.get(i) ?? [];
    const last = group.at(-1);
    const resume = this.session && last?.more && last.resumeToken && last.end !== undefined
      ? { resumeOffset: last.end - start, resumeToken: last.resumeToken } : undefined;
    const opening = !this.session;
    const response = this.session
      ? await request(`sessions/${encodeURIComponent(this.session)}/seek`, "POST", { sentenceIndex: i, start, text, ...resume }, signal)
      : await request("sessions", "POST", { idempotencyKey: this.source.key, start, text }, signal);
    let meta;
    let fragment = resume ? group.length : 0;
    let expected = start + (resume?.resumeOffset ?? 0);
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
        else if (event.type === "completed" && fragment && !group.at(-1)?.more && this.session) return;
        else if (event.type === "quota_reached" && fragment && fragment === group.length) {
          this.endAtQuota(i, group);
          return;
        }
        else throw Error(event.type === "quota_reached" ? "Monthly hours exhausted" : event.error || "Could not read this sentence.");
      } else {
        if (!meta || !this.session) throw Error("Missing sentence details");
        this.latency = (performance.now() - began) / 1000;
        const from = meta.start;
        const to = meta.end;
        const more = meta.more === true;
        if (!Number.isInteger(from) || !Number.isInteger(to) || from !== expected || to > end || to <= from || (more && to === end)) {
          throw Error("Invalid sentence offsets");
        }
        expected = to;
        const resumeToken = more && typeof meta.resumeToken === "string" ? meta.resumeToken : undefined;
        // Older checkpoints lack a proof: verify and skip the replayed ranges.
        const saved = group[fragment];
        if (saved) {
          if (saved.start !== from || saved.end !== to || !saved.more || (!more && fragment !== group.length - 1)) {
            throw Error("Sentence changed during retry");
          }
          if (!more) this.endAtQuota(i, group);
          else if (resumeToken && saved.resumeToken !== resumeToken) {
            const updated = { ...saved, resumeToken };
            const ordinal = fragment;
            group[ordinal] = updated;
            queue(async () => save(this.key!, `${i}:${ordinal}`, updated));
          }
          fragment++;
          meta = undefined;
          continue;
        }
        if (fragment && !group[fragment - 1]?.more) throw Error("Unexpected sentence fragment");
        const clip: Clip = { blob: new Blob([bytes], { type: meta.mimeType }), seconds: meta.durationSeconds,
          start: from, end: to, more, resumeToken, quotaEnd: !more && to < end ? to : undefined };
        const ordinal = fragment++;
        meta = undefined;
        group.push(clip);
        this.clips.set(i, group);
        queue(async () => save(this.key!, `${i}:${ordinal}`, clip));
        if (i === this.index && ordinal === this.fragment && !this.paused) this.play();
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

async function startPdf(message: Source & { url: string; fileAccess: boolean; binding: string }) {
  documentRead?.abort();
  void active?.stop(true);
  queue(clearCheckpoint);
  queue(async () => { await publish(null); });
  const controller = documentRead = new AbortController();
  const pages = extractPdf(message.url, { signal: controller.signal, hasFileAccess: async () => message.fileAccess });
  const { title, key, id, speed } = message;
  try {
    const first = await pages.next();
    if (controller.signal.aborted || first.done) return;
    const pdf = first.value.page < first.value.totalPages
      ? { url: message.url, fileAccess: message.fileAccess, page: first.value.page } : undefined;
    const read = active = new Read({ title, key, id, speed, text: first.value.text, pdf });
    read.pages = pages;
    read.lastPage = first.value.page;
    read.reopen = currentPage => extractPdf(message.url, {
      currentPage, signal: controller.signal, hasFileAccess: async () => message.fileAccess,
    });
    read.afterFirstPlay = () => void read.appendPage();
    read.play();
  } catch (error) {
    queue(async () => {
      if (!controller.signal.aborted) await publish({ id, title, pdfBinding: message.binding, paused: true, speed, sentence: "", voice: "",
        error: error instanceof PdfError ? error.message : "Could not read the PDF." });
    });
  }
}

async function restore() {
  const raw = await chrome.runtime.sendMessage({ action: "recoveryKey" });
  if (!raw) return;
  const key = await recoveryKey(raw);
  const saved = await recover(key);
  if (!saved) return;
  const { source, cursor, clips } = saved;
  const read = active = new Read({ ...source, speed: cursor.speed }, key);
  read.index = cursor.index;
  read.fragment = cursor.fragment ?? 0;
  read.voice = cursor.voice;
  read.session = cursor.session;
  read.paused = cursor.paused;
  read.resumeAt = cursor.time;
  read.error = cursor.error;
  read.clips = clips;
  const group = clips.get(read.index);
  if (group && group.at(-1)?.quotaEnd !== undefined && read.fragment >= group.length) {
    read.fragment = group.length - 1;
    read.error = "Monthly hours exhausted";
    read.paused = true;
    read.resumeAt = 0;
  }
  const pdf = source.pdf;
  if (pdf) {
    const controller = documentRead = new AbortController();
    read.lastPage = pdf.page;
    read.reopen = currentPage => extractPdf(pdf.url, {
      currentPage, signal: controller.signal, hasFileAccess: async () => pdf.fileAccess,
    });
    read.pages = read.reopen(pdf.page + 1);
  }
}

async function dispatch(message: Source & { command: string; url?: string; fileAccess?: boolean; binding?: string; retryId?: string }) {
  const { command } = message;
  if (!active) {
    try { await restore(); }
    catch {
      await clearCheckpoint();
      await publish(null);
      if (command !== "read" && command !== "pdf" && command !== "stop") return;
    }
  }
  if (command === "pdf" && message.url && message.binding) {
    if (message.retryId) {
      await writes;
      if (active || !await chrome.runtime.sendMessage({ action: "confirmRetry", id: message.retryId })) return;
    }
    void startPdf({ ...message, url: message.url, binding: message.binding, fileAccess: !!message.fileAccess });
  } else if (command === "read") {
    documentRead?.abort();
    void active?.stop(true);
    active = new Read(message);
    active.play();
  } else if (command === "stop") {
    documentRead?.abort();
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
    if (command === "retry" && active.source.id === message.id) active.play();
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
