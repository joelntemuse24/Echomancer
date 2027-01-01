import { test, expect, type Page } from "@playwright/test";
import { buildSync } from "esbuild";
import { readFileSync } from "node:fs";
import type * as Reader from "../extension/src/extract-html";

declare const reader: typeof Reader;
const bundle = buildSync({
  entryPoints: ["extension/src/extract-html.ts"], bundle: true, write: false,
  format: "iife", globalName: "reader",
}).outputFiles[0]!.text;

async function fixture(page: Page, name: string) {
  await page.route("**/*", route => route.fulfill({
    contentType: "text/html", body: readFileSync(`extension/fixtures/${name}.html`),
  }));
  await page.goto("https://fixture.invalid/");
  await page.addScriptTag({ content: bundle });
}

test("news: title once, no chrome, repeated sentences keep their own ranges", async ({ page }) => {
  await fixture(page, "news");
  const result = await page.evaluate(() => {
    const before = document.body.innerHTML;
    const read = reader.extractHtml(document)!;
    const start = read.text.lastIndexOf("Welcome home.");
    const ranges = read.ranges(start, start + 13);
    const marked = read.highlight(start, start + 13);
    const last = ranges[0]?.startContainer.parentElement === document.querySelector("article p:last-child");
    const count = CSS.highlights.size;
    read.dispose();
    return { mode: read.mode, text: read.text, last, count, marked, unchanged: before === document.body.innerHTML,
      restored: !CSS.highlights.size && !document.adoptedStyleSheets.length };
  });
  expect(result).toMatchObject({ mode: "article", last: true, count: 1, marked: true, unchanged: true, restored: true });
  expect(result.text).toMatch(/^Ferry returns to the bay\n\nThe ferry is back\..*north pier.*\n\nPeople waiting.*\n\nWelcome home\.\n\nWelcome home\.$/);
  expect(result.text).not.toMatch(/Draft|Buy a boat|By Sam/);
});

test("blog: exact partial selection across paragraphs and inline markup", async ({ page }) => {
  await fixture(page, "blog");
  const result = await page.evaluate(() => {
    const [first, second] = document.querySelectorAll("p");
    getSelection()!.setBaseAndExtent(first!.firstChild!, 6, second!.firstChild!, 8);
    const read = reader.extractHtml(document)!;
    const index = read.text.indexOf("Tomorrow");
    return [read.mode, read.text, read.ranges(index, index + 8)[0]?.toString()];
  });
  expect(result).toEqual(["selection", "I planted beans.\n\nTomorrow", "Tomorrow"]);
});

test("one word inside an accessible frame, even with an opaque sibling", async ({ page }) => {
  await fixture(page, "blog");
  await page.evaluate(() => document.body.insertAdjacentHTML("beforeend",
    '<iframe sandbox srcdoc="opaque"></iframe><iframe srcdoc="<p>Just one word</p>"></iframe>'));
  await page.frameLocator("iframe").last().locator("p").waitFor();
  expect(await page.evaluate(() => {
    const child = document.querySelectorAll("iframe")[1]!.contentDocument!;
    child.defaultView!.focus();
    const node = child.querySelector("p")!.firstChild!;
    child.getSelection()!.setBaseAndExtent(node, 5, node, 8);
    const read = reader.extractHtml(document)!;
    const shown = read.highlight(0, 3);
    history.pushState({}, "", "/next");
    return [read.text, shown, read.highlight(0, 3), child.defaultView!.CSS.highlights.size];
  })).toEqual(["one", true, false, 0]);
});

test("member page: only rendered content and never a password selection", async ({ page }) => {
  await fixture(page, "member");
  expect(await page.evaluate(() => reader.extractHtml(document)?.text)).toBe("Members only\n\nMinutes from our meeting.");
  await page.locator("input").selectText();
  expect(await page.evaluate(() => reader.extractHtml(document))).toBeNull();
});

test("short main fallback, stale text and no readable content", async ({ page }) => {
  await fixture(page, "fallback");
  expect(await page.evaluate(async () => {
    const read = reader.extractHtml(document)!;
    const shown = read.highlight(0, read.text.length);
    document.body.innerHTML = "<nav>Next page</nav>";
    await Promise.resolve();
    return [read.mode, read.text, shown, CSS.highlights.size, reader.extractHtml(document)];
  })).toEqual(["fallback", "Look at the stars tonight.", true, 0, null]);
});

test("import is inert, and a same-document URL change retires the mapping", async ({ page }) => {
  await fixture(page, "blog");
  expect(await page.evaluate(() => {
    const before = [CSS.highlights.size, document.adoptedStyleSheets.length];
    const read = reader.extractHtml(document)!;
    const shown = read.highlight(0, 6);
    history.replaceState({}, "", "/new-blog");
    return [before, shown, CSS.highlights.size, read.ranges(0, 6).length, read.text];
  })).toEqual([[0, 0], true, 0, 0, "Garden notes\n\nToday I planted beans.\n\nTomorrow I will water them."]);
});

test("closed details only expose the first summary, open details keep direct text", async ({ page }) => {
  await fixture(page, "disclosures");
  const text = await page.evaluate(() => reader.extractHtml(document)?.text);
  expect(text).toBe("Visitor information.\n\nOpening hours\n\nDirections\n\nTake the train.");
});

for (const state of ["inactive", "hidden ancestor"]) {
  test(`ignore a retained selection when frame state is ${state}`, async ({ page }) => {
    await fixture(page, "frames");
    expect(await page.evaluate(state => {
      const frame = document.querySelector("iframe")!;
      const child = frame.contentDocument!;
      frame.contentWindow!.focus();
      child.getSelection()!.selectAllChildren(child.querySelector("p")!);
      if (state === "inactive") document.querySelector("main")!.focus();
      else document.querySelector("section")!.style.opacity = "0";
      return [document.activeElement === frame, child.getSelection()!.toString(), reader.extractHtml(document)?.text];
    }, state)).toEqual([state !== "inactive", "Previous issue.", "Current issue."]);
  });
}
