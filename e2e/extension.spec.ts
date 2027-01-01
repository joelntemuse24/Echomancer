import { chromium, expect, test } from "@playwright/test";
import { createServer } from "node:http";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

function wav() {
  const samples = 8000 * 5;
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
  test.setTimeout(90000);
  const sent: string[] = [];
  let failPdf = true;
  const server = createServer(async (req, res) => {
    if (req.url === "/text.pdf" && req.headers["sec-fetch-dest"] === "empty" && failPdf) {
      failPdf = false;
      return res.writeHead(503).end();
    }
    if (req.url === "/text.pdf") {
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
    if (req.method === "DELETE") { sent.push("stop"); return res.end(); }
    let body = "";
    for await (const data of req) body += data;
    const { text, sentenceIndex = 0 } = JSON.parse(body);
    sent.push(text);
    res.setHeader("Content-Type", 'multipart/mixed; boundary="mock"');
    function part(value: object) {
      const binary = Buffer.isBuffer(value);
      const bytes = binary ? value : Buffer.from(JSON.stringify(value));
      res.write(`--mock\r\nContent-Type: ${binary ? "audio/wav" : "application/json"}\r\nContent-Length: ${bytes.length}\r\n\r\n`);
      res.write(bytes);
      res.write("\r\n");
    }
    part({ type: "session", sessionId: "fixture", voice: "Arthur" });
    part({ type: "audio", sentenceIndex, mimeType: "audio/wav", durationSeconds: 5 });
    part(wav());
    part({ type: "completed" });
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
    writeFileSync(path, readFileSync(path, "utf8").replaceAll("https://sonalit.io", origin).replace('mode: "closed"', 'mode: "open"'));
  }
  const context = await chromium.launchPersistentContext("", { channel: "chromium", headless: true,
    args: [`--load-extension=${dir}`, `--disable-extensions-except=${dir}`] });
  try {
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    await worker.evaluate(() => chrome.storage.local.set({ credentials: { refreshToken: "fixture-refresh", expiry: 0 } }));
    const page = await context.newPage();
    page.on("pageerror", error => console.warn(error.message));
    await page.goto(origin);
    await page.bringToFront();
    const dock = page.locator("#dock");
    await expect(dock).toBeVisible({ timeout: test.info().timeout });
    expect(sent).toEqual([]);
    await page.evaluate(() => window.getSelection()!.selectAllChildren(document.querySelector("p")!));
    await dock.click();
    await expect(page.locator("#voice")).toHaveText("Arthur");
    await expect.poll(() => sent).toEqual(["Only.", "Next sentence."]);
    await expect(page.locator("[role=status]")).toBeEmpty();
    expect(await page.evaluate(() => document.querySelector("main")!.innerHTML)).toBe("<p>Only. Next sentence.</p>");
    await page.locator("#toggle").click();
    await expect(page.locator("#toggle")).toHaveText("Play");
    await page.locator("select").selectOption("2");
    await page.locator("#next").click();
    await expect(page.locator("#sentence")).toHaveText("Next sentence.");
    await page.locator("#prev").click();
    await expect(page.locator("#sentence")).toHaveText("Only.");
    await page.goto(origin + "/next");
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
    await popup.goto(worker.url().replace("worker.js", "popup.html"));
    await popup.locator("#restore").click();
    await expect(dock).toBeVisible();
    await page.bringToFront();
    await page.goto(origin + "/text.pdf", { waitUntil: "commit" });
    expect(sent).toHaveLength(3);
    await popup.reload();
    await expect(popup.locator("#read")).toHaveText("Read PDF with Sonalit");
    await popup.locator("#read").click();
    await expect(popup.locator("#retry")).toBeVisible();
    expect(sent).toHaveLength(3);
    await popup.locator("#retry").click();
    await expect.poll(() => sent.slice(3)).toEqual(["We crossed the international border.", "Then we went home."]);
    await expect(popup.locator("#now")).toContainText("Arthur");
    await popup.locator("#speed").selectOption("1");
    await expect(popup.locator("#sentence")).toContainText("We crossed");
    await popup.evaluate(() => chrome.runtime.sendMessage({ action: "stop" }));
    await expect.poll(() => sent.at(-1)).toBe("stop");
  } finally {
    await context.close();
    server.close();
    rmSync(dir, { force: true, recursive: true });
  }
});
