import { expect, test } from "@playwright/test";
import { buildSync } from "esbuild";
import type * as Pdf from "../extension/src/pdf";

declare const reader: typeof Pdf;
const bundle = buildSync({
  entryPoints: ["extension/src/pdf.ts"], bundle: true, write: false, globalName: "reader",
}).outputFiles[0]!.text;
const worker = buildSync({
  entryPoints: ["extension/src/pdf-worker.ts"], bundle: true, write: false, format: "esm",
}).outputFiles[0]!.text;

test.beforeEach(async ({ page }) => {
  await page.route("**/*", route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/pdf-worker.js") return route.fulfill({ contentType: "text/javascript", body: worker });
    if (path === "/text.pdf" || path === "/scan.pdf") return route.fulfill({ path: `extension/fixtures${path}` });
    return route.fulfill({ contentType: "text/html", body: "<body>Login</body>" });
  });
  await page.goto("https://fixture.invalid/");
  await page.addScriptTag({ content: bundle });
});

test("lazy credentialed fetch, one readable page at a time", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const calls: unknown[] = [];
    const fetchPdf = window.fetch;
    window.fetch = (url, init) => {
      calls.push([String(url), init?.credentials]);
      return fetchPdf(url, init);
    };
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, transfer) {
      calls.push(message.next ? "next" : "start");
      post.call(this, message, transfer);
    };
    const pages = reader.extractPdf(location.origin + "/text.pdf#page=99");
    const before = calls.length;
    const first = await pages.next();
    const firstCalls = calls.slice();
    const last = await pages.next();
    return { before, firstCalls, first, last, done: (await pages.next()).done };
  });
  expect(result.before).toBe(0);
  expect(result.firstCalls).toEqual([["https://fixture.invalid/text.pdf", "include"], "start"]);
  expect(result.first.value).toEqual({ page: 1, totalPages: 3, text: "We crossed the international border." });
  expect(result.last.value).toEqual({ page: 3, totalPages: 3, text: "Then we went home." });
  expect(result.done).toBe(true);
});

test("honors viewer page and explicit override, allows early stop", async ({ page }) => {
  expect(await page.evaluate(async () => {
    const url = location.origin + "/text.pdf#page=3&zoom=90";
    const starts = [];
    for (const currentPage of [undefined, 1]) {
      for await (const part of reader.extractPdf(url, { currentPage })) {
        starts.push(part.page);
        break;
      }
    }
    return starts;
  })).toEqual([3, 1]);
});

test("safe errors for scans, denied files, login pages and cancellation", async ({ page }) => {
  const requests: string[] = [];
  page.on("request", req => requests.push(req.url()));
  const errors = await page.evaluate(async () => {
    const errors = [];
    for (const url of [location.origin + "/scan.pdf", "file:///secret.pdf", location.origin + "/secret", "chrome://settings", "cancel"]) {
      try {
        await reader.extractPdf(url, { hasFileAccess: async () => false, signal: url === "cancel" ? AbortSignal.abort() : undefined }).next();
      } catch (e) {
        errors.push(e instanceof reader.PdfError ? e.code : (e as Error).name);
      }
    }
    return errors;
  });
  expect(errors).toEqual(["unreadable", "file", "fetch", "fetch", "AbortError"]);
  expect(requests.every(url => url.startsWith("https://fixture.invalid/"))).toBe(true);
});
