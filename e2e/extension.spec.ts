import { chromium, expect as assertion, test } from "@playwright/test";
import { createServer } from "node:http";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const expect = assertion.configure({ timeout: 30000 });

function wav(seconds = 20) {
  const samples = 8000 * seconds;
  const bytes = Buffer.alloc(44 + 2 * samples);
  bytes.write("RIFF");
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8000, 24);
  bytes.writeUInt32LE(16000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) bytes.writeInt16LE(Math.sin(i / 4) * 1000, 44 + 2 * i);
  return bytes;
}

test("unpacked reader: explicit capture, cache, navigation, stop and site preferences", async () => {
  test.setTimeout(180000);
  const sent: string[] = [];
  let failPdf = true;
  const pdfRequests: string[] = [];
  const offsets: number[] = [];
  let dropFirst = true;
  let releaseTail!: () => void;
  const tailGate = new Promise<void>(resolve => { releaseTail = resolve; });
  const resumed: object[] = [];
  const interrupted = new Set<string>();
  let opening: Promise<void> | undefined;
  let releaseAhead!: () => void;
  const aheadGate = new Promise<void>(resolve => { releaseAhead = resolve; });
  let aheadAborted = false;
  let skippedAborted = false;
  const server = createServer(async (req, res) => {
    if (req.headers["sec-fetch-dest"] === "empty" && !req.url?.startsWith("/api/")) pdfRequests.push(req.url!);
    if (req.url === "/document" && req.headers["sec-fetch-dest"] === "empty" && failPdf) {
      failPdf = false;
      return res.writeHead(503).end();
    }
    if (req.url === "/text.pdf" || req.url === "/document") {
      res.setHeader("Content-Type", "application/pdf");
      return res.end(readFileSync("extension/fixtures/text.pdf"));
    }
    if (!req.url?.startsWith("/api/")) {
      res.setHeader("Content-Type", "text/html");
      return res.end("<title>Fixture</title><main><p>Only. Next sentence.</p></main>");
    }
    if (req.url === "/api/auth/companion/token") {
      let data = "";
      for await (const chunk of req) data += chunk;
      if (JSON.parse(data).refreshToken !== "fixture-refresh" || req.headers.cookie) return res.writeHead(401).end();
      return res.end(JSON.stringify({ accessToken: "mock", refreshToken: "rotated", expiresIn: 900 }));
    }
    if (req.headers.authorization !== "Bearer mock" || req.headers.cookie) return res.writeHead(401).end();
    if (req.url === "/api/reader/me") return res.end(JSON.stringify({ voice: "Arthur", remainingHours: 3 }));
    if (req.url === "/api/reader/connection") return req.socket.destroy();
    if (req.method === "DELETE") { sent.push("stop"); return res.end(); }
    let body = "";
    for await (const data of req) body += data;
    if (req.headers["x-reader-delivery"] !== "prefix") return res.writeHead(400).end();
    const input = JSON.parse(body);
    const { text, sentenceIndex = 0, start } = input;
    sent.push(text);
    if (sentenceIndex === 0) await opening;
    if (text === "Held lookahead.") {
      res.on("close", () => { if (!res.writableEnded) aheadAborted = true; });
      await aheadGate;
    }
    if (text === "Obsolete lookahead.") {
      res.on("close", () => { skippedAborted = true; });
      return;
    }
    res.setHeader("Content-Type", 'multipart/mixed; boundary="mock"');
    function part(value: object) {
      const binary = Buffer.isBuffer(value);
      const bytes = binary ? value : Buffer.from(JSON.stringify(value));
      res.write(`--mock\r\nContent-Type: ${binary ? "audio/wav" : "application/json"}\r\nContent-Length: ${bytes.length}\r\n\r\n`);
      res.write(bytes);
      res.write("\r\n");
    }
    part({ type: "session", sessionId: "fixture", voice: "Arthur" });
    if (text.startsWith("Beginning")) {
      offsets.push(start);
      if (dropFirst) {
        dropFirst = false;
        return res.end();
      }
    }
    if (["Early tail.", "Retry tail.", "Proof tail.", "Spent tail.", "Older tail.", "Gapxx tail."].includes(text)) {
      const legacy = text === "Retry tail." || text === "Older tail.";
      const prefix = { type: "audio", sentenceIndex, start, end: start + 5, mimeType: "audio/wav", durationSeconds: 2 };
      const retry = interrupted.has(text);
      if (retry) {
        resumed.push({ url: req.url, ...input });
        if (legacy ? input.resumeToken || input.resumeOffset : input.resumeToken !== "mock-proof" || input.resumeOffset !== 5) {
          return res.end();
        }
      }
      if (!retry || legacy) {
        const more = !(retry && text === "Older tail.");
        part({ ...prefix, more, resumeToken: legacy ? undefined : "mock-proof" });
        part(wav(2));
      }
      if (text === "Early tail.") await tailGate;
      else if (!retry) {
        interrupted.add(text);
        return res.end();
      }
      if (text === "Spent tail." || text === "Older tail.") {
        part({ type: "quota_reached" });
        return res.end("--mock--\r\n");
      }
      part({ ...prefix, start: prefix.end + (text === "Gapxx tail." ? 1 : 0), end: start + text.length, more: false, durationSeconds: 12 });
      part(wav(12));
      part({ type: "completed" });
      return res.end("--mock--\r\n");
    }
    const natural = text === "Limit sample.";
    const partial = natural || text === "Quota sample.";
    part({ type: "audio", sentenceIndex, start, end: start + (partial ? 5 : text.length), mimeType: "audio/wav", durationSeconds: natural ? 1 : 20 });
    part(wav(natural ? 1 : 20));
    part({ type: partial ? "quota_reached" : "completed" });
    res.end("--mock--\r\n");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error();
  const origin = `http://127.0.0.1:${address.port}`;
  const dir = mkdtempSync(join(tmpdir(), "sonalit-"));
  cpSync("extension/dist", dir, { recursive: true });
  // Inspect the test copy only. Production uses a closed root and fixed HTTPS origin.
  for (const entry of ["audio", "worker", "content", "popup"]) {
    const path = join(dir, entry + ".js");
    const clock = entry === "audio" ? `const NativeAudio = Audio;
      const played = [];
      window.Audio = class extends NativeAudio { constructor() {
        super(); globalThis.player = this;
        this.addEventListener("playing", () => played.push(this.duration));
      } };
      const setAction = navigator.mediaSession.setActionHandler.bind(navigator.mediaSession);
      const actions = {};
      navigator.mediaSession.setActionHandler = (name, fn) => { actions[name] = fn; setAction(name, fn); };
      chrome.runtime.onMessage.addListener((message, sender, reply) => {
        if (message.media) { actions[message.media]({}); reply(true); }
        if (message.played) reply(played);
        if (message.clock) reply(globalThis.player?.currentTime ?? 0);
      });` : "";
    writeFileSync(path, clock + readFileSync(path, "utf8").replaceAll("https://sonalit.io", origin).replace('mode: "closed"', 'mode: "open"'));
  }
  const context = await chromium.launchPersistentContext("", {
    channel: process.env.PLAYWRIGHT_CHANNEL ?? "chromium", headless: true,
    args: [`--load-extension=${dir}`, `--disable-extensions-except=${dir}`] });
  try {
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    const optionsUrl = worker.url().replace("worker.js", "popup.html");
    await expect.poll(() => context.pages().some(tab => tab.url() === optionsUrl)).toBe(true);
    await worker.evaluate(() => chrome.storage.local.set({ credentials: { refreshToken: "fixture-refresh", expiry: 0 } }));
    const other = await context.newPage();
    await other.goto(origin + "/other");
    const page = await context.newPage();
    page.on("pageerror", error => console.warn(error.message));
    await page.goto(origin);
    const dock = page.locator("#dock");
    await expect(dock).toBeVisible({ timeout: test.info().timeout });
    await page.bringToFront();
    await expect.poll(() => worker.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.url)).toBe(origin + "/");
    expect(sent).toEqual([]);
    await page.evaluate(() => window.getSelection()!.selectAllChildren(document.querySelector("p")!));
    await dock.click();
    await expect.poll(() => sent).toEqual(["Only.", "Next sentence."]);
    await page.bringToFront();
    await expect(page.locator("#voice")).toHaveText("Arthur");
    await expect(page.locator("[role=status]")).toBeEmpty();
    expect(await page.evaluate(() => document.querySelector("main")!.innerHTML)).toBe("<p>Only. Next sentence.</p>");
    const clock = () => worker.evaluate(() => chrome.runtime.sendMessage({ clock: true }));
    await expect.poll(clock).toBeGreaterThan(1);
    await page.locator("#toggle").click();
    await expect(page.locator("#toggle")).toHaveText("Play");
    const getCursor = () => worker.evaluate(async () => (await chrome.storage.session.get("state")).state as { time: number; paused: boolean });
    const paused = await getCursor();
    expect(paused.paused).toBe(true);
    expect(paused.time).toBeGreaterThan(0);
    await expect(other.locator("#sentence")).toBeEmpty();
    await expect(other.locator("strong")).not.toHaveText("Selected text");
    await other.bringToFront();
    await expect(page.locator("#sentence")).toBeEmpty();
    await expect(other.locator("#sentence")).toBeEmpty();
    await other.locator("#dock").click();
    await expect(other.locator("#sentence")).toHaveText("Only.");
    await page.bringToFront();
    await expect(other.locator("#sentence")).toBeEmpty();
    await expect(page.locator("#sentence")).toHaveText("Only.");
    await worker.evaluate(() => chrome.offscreen.closeDocument());
    await page.locator("#toggle").click();
    await expect(page.locator("#toggle")).toHaveText("Pause");
    await expect(page.locator("[role=status]")).toBeEmpty();
    expect(await clock()).toBeGreaterThanOrEqual(paused.time - 0.01);
    await page.locator("select").selectOption("2");
    await page.locator("#next").click();
    await expect(page.locator("#sentence")).toHaveText("Next sentence.");
    await page.locator("#prev").click();
    await expect(page.locator("#sentence")).toHaveText("Only.");
    await page.goto(origin + "/next");
    await expect(page.locator("#sentence")).toBeEmpty();
    await dock.click();
    await expect(page.locator("#sentence")).toHaveText("Only.");
    await page.locator("#stop").click();
    await expect.poll(() => sent).toEqual(["Only.", "Next sentence.", "stop"]);
    await dock.dragTo(page.locator("main p"), { targetPosition: { x: 20, y: 5 } });
    await expect.poll(async () => (await dock.boundingBox())?.x).toBeLessThan(10);
    await page.locator("#menu").click();
    await page.locator("#site").click();
    await expect(dock).toHaveCount(0);
    await page.reload();
    await expect.poll(() => worker.evaluate(async () => (await chrome.storage.local.get("hidden")).hidden)).toEqual(["127.0.0.1"]);
    const popup = await context.newPage();
    await popup.goto(optionsUrl);
    await page.bringToFront();
    await popup.reload();
    await expect(popup.locator("#status")).toContainText("Arthur");
    let release!: () => void;
    opening = new Promise(resolve => { release = resolve; });
    const before = sent.length;
    await popup.locator("#read").click();
    await expect(popup.locator("#sentence")).toHaveText("Fixture");
    await expect.poll(() => sent.slice(before)).toEqual(["Fixture"]);
    await popup.locator('[data-command="next"]').click();
    await expect(popup.locator("#sentence")).toHaveText("Only.");
    await worker.evaluate(() => chrome.runtime.sendMessage({ media: "nexttrack" }));
    await expect(popup.locator("#sentence")).toHaveText("Next sentence.");
    await popup.locator('[data-command="toggle"]').click();
    await expect(popup.locator('[data-command="toggle"]')).toHaveText("Play");
    release();
    await popup.reload();
    await expect(popup.locator('[data-command="toggle"]')).toHaveText("Play");
    await popup.locator('[data-command="toggle"]').click();
    await expect.poll(() => sent.slice(before)).toEqual(["Fixture", "Next sentence."]);
    await expect.poll(clock).toBeGreaterThan(0);
    await expect(popup.locator("#now")).toContainText("Arthur");
    await expect(popup.locator("#sentence")).toHaveText("Next sentence.");
    await popup.locator("#speed").selectOption("1");
    await expect.poll(() => worker.evaluate(async () => (await chrome.storage.local.get("speed")).speed)).toBe(1);
    await page.bringToFront();
    await expect(dock).toHaveCount(0);
    expect(await page.evaluate(() => CSS.highlights.size)).toBe(0);
    await popup.bringToFront();
    await popup.locator('[data-command="stop"]').click();
    await expect(popup.locator("#player")).toBeHidden();
    await expect.poll(() => sent.filter(item => item === "stop").length).toBe(2);
    const beforePdf = sent.length;
    await popup.locator("#restore").click();
    await expect(dock).toBeVisible();
    await page.bringToFront();
    await page.goto(origin + "/document");
    expect(sent).toHaveLength(beforePdf);
    const waitForPdfTarget = async () => {
      await expect.poll(() => worker.evaluate(async url => {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (tab?.id === undefined || tab.pendingUrl || tab.url !== url) return false;
        const frame = await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 });
        return !!frame?.documentId && frame.url === url;
      }, `${origin}/document`)).toBe(true);
    };
    await waitForPdfTarget();
    await popup.reload();
    // A real toolbar popup does not activate a browser tab. Keep the PDF
    // tab active when dispatching clicks in this test-only popup page.
    const clickPdfControl = (selector: string) => popup.locator(selector).evaluate((button: HTMLButtonElement) => button.click());
    await expect(popup.locator("#read")).toHaveText("Read PDF with Sonalit");
    await clickPdfControl("#read");
    await expect(popup.locator("#retry")).toBeVisible();
    expect(sent).toHaveLength(beforePdf);
    const refused = async () => {
      await popup.reload();
      await clickPdfControl("#retry");
      await expect(popup.locator("#status")).toContainText("original PDF tab");
      expect(pdfRequests).toEqual(["/document"]);
      expect(sent).toHaveLength(beforePdf);
    };
    await other.bringToFront();
    await refused();
    await other.goto(origin + "/document");
    await refused();
    await page.bringToFront();
    await page.goto(origin + "/text.pdf");
    await refused();
    await page.goto(origin + "/document");
    await refused();
    failPdf = true;
    await waitForPdfTarget();
    await popup.reload();
    await expect(popup.locator("#read")).toHaveText("Read PDF with Sonalit");
    await clickPdfControl("#read");
    await expect.poll(() => pdfRequests.length).toBe(2);
    await expect(popup.locator("#retry")).toBeVisible();
    await clickPdfControl("#retry");
    await expect.poll(() => sent.slice(beforePdf)).toEqual(["We crossed the international border.", "Then we went home."]);
    await expect(popup.locator("#now")).toContainText("Arthur");
    await popup.locator("#speed").selectOption("1");
    await expect(popup.locator("#sentence")).toContainText("We crossed");
    await popup.locator('[data-command="toggle"]').click();
    await expect(popup.locator('[data-command="toggle"]')).toHaveText("Play");
    await worker.evaluate(() => chrome.offscreen.closeDocument());
    await popup.locator('[data-command="next"]').click();
    await expect(popup.locator("#sentence")).toContainText("Then we went home");
    expect(sent).toHaveLength(beforePdf + 2);
    await popup.evaluate(() => chrome.runtime.sendMessage({ action: "stop" }));
    await expect.poll(() => sent.at(-1)).toBe("stop");
    await page.goto(origin);
    const clean = () => worker.evaluate(async () => {
      const { state, recoveryKey } = await chrome.storage.session.get(["state", "recoveryKey"]);
      const db = await new Promise<IDBDatabase>(resolve => {
        const open = indexedDB.open("reader");
        open.onsuccess = () => resolve(open.result);
      });
      const count = await new Promise<number>(resolve => {
        const query = db.transaction("current").objectStore("current").count();
        query.onsuccess = () => resolve(query.result);
      });
      db.close();
      return !state && !recoveryKey && count === 0;
    });
    await expect.poll(clean).toBe(true);
    await page.bringToFront();
    const selectText = async (value: string) => {
      await page.evaluate(text => {
        const p = document.querySelector("main p")!;
        p.setAttribute("style", "white-space: pre-wrap");
        p.textContent = text;
        window.getSelection()!.selectAllChildren(p);
      }, value);
      await dock.click();
    };
    const played = () => worker.evaluate(() => chrome.runtime.sendMessage({ played: true }).catch(() => []) as Promise<number[]>);
    // Sentence 1 is cached and sentence 2 is still being synthesized when
    // we return to sentence 0 and press Next again.
    await selectText("First cached. Second cached. Held lookahead.");
    await expect.poll(() => sent.at(-1)).toBe("Second cached.");
    await page.locator("#next").click();
    await expect.poll(() => sent.at(-1)).toBe("Held lookahead.");
    await page.locator("#prev").click();
    await expect(page.locator("#sentence")).toHaveText("First cached.");
    await page.locator("#next").click();
    await expect(page.locator("#sentence")).toHaveText("Second cached.");
    await page.locator("#next").click();
    await expect(page.locator("#sentence")).toHaveText("Held lookahead.");
    releaseAhead();
    await expect(page.locator("[role=status]")).toBeEmpty();
    expect(aheadAborted).toBe(false);
    expect(sent.filter(text => text === "Held lookahead.")).toHaveLength(1);
    await page.locator("#stop").click();
    await expect.poll(clean).toBe(true);
    await selectText("First skip. Obsolete lookahead. Uncached destination.");
    await expect.poll(() => sent.at(-1)).toBe("Obsolete lookahead.");
    await page.locator("#next").click();
    await expect(page.locator("#sentence")).toHaveText("Obsolete lookahead.");
    await page.locator("#next").click();
    await expect.poll(() => sent.at(-1)).toBe("Uncached destination.");
    await expect.poll(() => skippedAborted).toBe(true);
    await page.locator("#stop").click();
    await expect.poll(clean).toBe(true);
    const prior = (await played()).length;
    await selectText("  Early tail. After split.");
    // The server cannot release the second body until the first WAV is audible.
    await expect.poll(async () => (await played()).slice(prior)).toEqual([2]);
    expect(sent).not.toContain("After split.");
    releaseTail();
    await expect.poll(async () => (await played()).slice(prior)).toEqual([2, 12]);
    await expect(page.locator("#sentence")).toHaveText("tail.");
    await page.locator("#toggle").click();
    await expect(page.locator("#toggle")).toHaveText("Play");
    await worker.evaluate(() => chrome.offscreen.closeDocument());
    await page.locator("#toggle").click();
    await expect.poll(played).toEqual([12]);
    await page.locator("#next").click();
    await expect(page.locator("#sentence")).toHaveText("After split.");
    await page.locator("#prev").click();
    await expect(page.locator("#sentence")).toHaveText("Early");
    expect(sent.filter(t => t === "Early tail.")).toHaveLength(1);
    await page.locator("#stop").click();
    await expect.poll(clean).toBe(true);
    const beforeRetry = (await played()).length;
    await selectText("Retry tail.");
    await expect(page.locator("#toggle")).toHaveText("Retry");
    await page.locator("#toggle").click();
    await expect.poll(async () => (await played()).slice(beforeRetry)).toEqual([2, 12]);
    await expect(page.locator("#sentence")).toHaveText("tail.");
    expect(sent.filter(t => t === "Retry tail.")).toHaveLength(2);
    await page.locator("#stop").click();
    await expect.poll(clean).toBe(true);
    const seek = { url: "/api/reader/sessions/fixture/seek", sentenceIndex: 0 };
    expect(resumed).toEqual([{ ...seek, start: 0, text: "Retry tail." }]);
    await selectText("  Proof tail.");
    await expect(page.locator("#toggle")).toHaveText("Retry");
    await worker.evaluate(() => chrome.offscreen.closeDocument());
    await page.locator("#toggle").click();
    await expect.poll(played).toEqual([12]);
    await expect(page.locator("#sentence")).toHaveText("tail.");
    expect(resumed.at(-1)).toEqual({ ...seek, start: 2, text: "Proof tail.", resumeOffset: 5, resumeToken: "mock-proof" });
    await page.locator("#stop").click();
    await expect.poll(clean).toBe(true);
    for (const text of ["Spent tail.", "Older tail.", "Gapxx tail."]) {
      const count = (await played()).length;
      await selectText(text + " Must not render.");
      await expect(page.locator("#toggle")).toHaveText("Retry");
      await page.locator("#toggle").click();
      const gap = text === "Gapxx tail.";
      await expect(page.locator("[role=status]")).toHaveText(gap ? "Invalid sentence offsets" : "Monthly hours exhausted");
      expect((await played()).slice(count)).toEqual([2]);
      if (!gap) {
        await expect(page.locator("#sentence")).toHaveText(text.slice(0, 5));
        await worker.evaluate(() => chrome.offscreen.closeDocument());
        await page.locator("#next").click();
        await expect(page.locator("[role=status]")).toHaveText("Monthly hours exhausted");
        expect(sent).not.toContain("Must not render.");
      }
      await page.locator("#stop").click();
      await expect.poll(clean).toBe(true);
    }
    await selectText("  Beginning " + "long ".repeat(500) + "end. Final sentence.");
    await expect(page.locator("#toggle")).toHaveText("Retry");
    await page.locator("#toggle").click();
    await expect.poll(() => offsets).toEqual([2, 2]);
    await expect(page.locator("#toggle")).toHaveText("Pause");
    await page.locator("#next").click();
    await expect(page.locator("#sentence")).toHaveText("Final sentence.");
    await page.locator("#prev").click();
    await expect(page.locator("#sentence")).toContainText("Beginning");
    await page.locator("#stop").click();
    await expect.poll(clean).toBe(true);
    await selectText("Quota sample. Must not render.");
    await expect(page.locator("#sentence")).toHaveText("Quota");
    await page.locator("#toggle").click();
    await expect(page.locator("#toggle")).toHaveText("Play");
    await worker.evaluate(() => chrome.offscreen.closeDocument());
    await page.locator("#next").click();
    await expect(page.locator("[role=status]")).toHaveText("Monthly hours exhausted");
    expect(sent).not.toContain("Must not render.");
    await page.locator("#stop").click();
    await expect.poll(clean).toBe(true);
    await selectText("Limit sample. Must not render.");
    await expect(page.locator("#sentence")).toHaveText("Limit");
    await expect(page.locator("[role=status]")).toHaveText("Monthly hours exhausted");
    await expect(popup.locator("#plans")).toBeVisible();
    await expect(popup.locator("#plans")).toHaveAttribute("href", origin + "/pricing");
    expect(sent).not.toContain("Must not render.");
    await page.locator("#stop").click();
    await expect.poll(clean).toBe(true);
    await page.goto(origin);
    await dock.click();
    await expect(page.locator("#voice")).toHaveText("Arthur");
    await expect.poll(() => sent.at(-1)).toBe("Only.");
    await page.locator("#next").click();
    await expect.poll(() => sent.at(-1)).toBe("Next sentence.");
    const firstKey = await worker.evaluate(() => chrome.storage.session.get("recoveryKey"));
    await page.evaluate(() => {
      const range = document.createRange();
      const text = document.querySelector("main p")!.firstChild!;
      range.setStart(text, 0);
      range.setEnd(text, 4);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(range);
    });
    await worker.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      await chrome.tabs.sendMessage(tab.id!, { capture: "selection" });
    });
    await expect(page.locator("#sentence")).toHaveText("Only");
    await expect(page.locator("#voice")).toHaveText("Arthur");
    expect(await worker.evaluate(() => chrome.storage.session.get("recoveryKey"))).not.toEqual(firstKey);
    await worker.evaluate(() => chrome.offscreen.closeDocument());
    await popup.bringToFront();
    await popup.locator("#auth").click();
    await expect(popup.locator("#status")).toContainText("Remote revocation was not confirmed");
    expect(await worker.evaluate(() => chrome.storage.local.get("credentials"))).toEqual({});
    await expect.poll(clean).toBe(true);
    await worker.evaluate(() => chrome.storage.local.set({ credentials: { accessToken: "mock", refreshToken: "invalid", expiry: Date.now() + 60000 } }));
    await popup.reload();
    await expect(popup.locator("#status")).toContainText("Arthur");
    await worker.evaluate(() => chrome.storage.local.set({ credentials: { refreshToken: "invalid", expiry: 0 } }));
    await popup.locator("#auth").click();
    await expect(popup.locator("#status")).toContainText("Remote revocation was not confirmed");
    expect(await worker.evaluate(() => chrome.storage.local.get("credentials"))).toEqual({});
  } finally {
    releaseTail();
    releaseAhead();
    await context.close();
    server.close();
    rmSync(dir, { force: true, recursive: true });
  }
});
