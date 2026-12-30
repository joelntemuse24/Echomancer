import { expect, test, type Page } from "@playwright/test";
import { LIVE_SECTION_SECONDS, startLiveGeneratingServer } from "./live-generating-server";

async function bookTime(page: Page): Promise<{ t: number; paused: boolean }> {
  return page.evaluate((sectionSeconds) => {
    const audio = document.querySelector("audio");
    const src = audio?.currentSrc || audio?.getAttribute("src") || "";
    const local = audio && Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    const section = src.match(/sections\/(\d+)\.mp3/);
    const t = section ? Number(section[1]) * sectionSeconds + local : local;
    return { t, paused: audio ? audio.paused : true };
  }, LIVE_SECTION_SECONDS);
}

function parseClock(text: string): number {
  const parts = text.trim().split(":").map((part) => Number(part));
  if (parts.some((part) => !Number.isFinite(part))) return 0;
  if (parts.length === 3) return parts[0]! * 3600 + parts[1]! * 60 + parts[2]!;
  if (parts.length === 2) return parts[0]! * 60 + parts[1]!;
  return 0;
}

async function displayedClock(page: Page): Promise<number> {
  const text = await page.getByTestId("play-clock").first().innerText();
  return parseClock(text);
}

async function elementSrc(page: Page): Promise<string> {
  return page.evaluate(() => {
    const audio = document.querySelector("audio");
    return audio?.currentSrc || audio?.getAttribute("src") || "";
  });
}

/**
 * The clock moves for `ms` and does not jump back to the start. When
 * `holdSection` is set, a job poll that opens a Media Source fails even
 * if that source then seeks inside its own buffer. The next section file
 * is the part ending, not a reattach.
 */
async function playsOn(page: Page, ms: number, from: number, holdSection = false) {
  let previous = from;
  let advanced = from;
  const started = Date.now();
  while (Date.now() - started < ms) {
    await page.waitForTimeout(500);
    let row = await bookTime(page);
    if (row.paused) {
      await page.waitForTimeout(800);
      row = await bookTime(page);
    }
    expect(row.paused, `paused at ${row.t.toFixed(2)}`).toBe(false);
    expect(row.t + 1, `playhead rewound from ${previous.toFixed(2)} to ${row.t.toFixed(2)}`).toBeGreaterThanOrEqual(
      previous
    );
    if (holdSection) {
      const src = await elementSrc(page);
      expect(src, "live source reattached").not.toMatch(/^blob:/);
      expect(src, "left the section file").toContain("/sections/");
    }
    if (row.t > advanced) advanced = row.t;
    previous = row.t;
  }
  expect(advanced).toBeGreaterThan(from + ms / 1000 - 8);
}

async function scrubTo(page: Page, fraction: number) {
  const slider = page.locator("[data-slot=slider]");
  await expect.poll(async () => (await slider.boundingBox())?.width ?? 0).toBeGreaterThan(200);
  const box = await slider.boundingBox();
  if (!box) throw new Error("seek bar has no box");
  // The clock re-renders on every timeupdate, so a stability check never
  // settles while audio is playing. A forced click does not wait for it.
  await slider.click({
    force: true,
    position: { x: Math.max(2, box.width * fraction), y: Math.max(2, box.height / 2) },
  });
}

/**
 * Desktop Chrome reports MediaSource audio/mpeg and a non-empty HLS
 * canPlayType. A generating book publishes live.m3u8 as a page path. The
 * player used to resolve each segment against that path, the URL constructor
 * threw, and every job poll reloaded the section at 0:00 and paused.
 */
test("a generating book plays for a minute while job polls arrive", async ({ page }) => {
  test.setTimeout(90_000);
  const server = await startLiveGeneratingServer();
  try {
    await page.goto(server.url);
    await page.getByRole("button", { name: "Play", exact: true }).click({ force: true });
    let previous = 0;
    let heard = false;
    const started = Date.now();
    while (Date.now() - started < 62_000) {
      await page.waitForTimeout(500);
      const row = await page.evaluate(() => {
        const audio = document.querySelector("audio");
        return {
          t: audio && Number.isFinite(audio.currentTime) ? audio.currentTime : 0,
          paused: audio ? audio.paused : true,
        };
      });
      if (!heard) {
        if (!row.paused && row.t > 0.2) {
          heard = true;
          previous = row.t;
        }
        continue;
      }
      expect(row.paused, `paused at ${row.t.toFixed(2)}`).toBe(false);
      expect(row.t + 0.5, `playhead rewound from ${previous.toFixed(2)} to ${row.t.toFixed(2)}`).toBeGreaterThanOrEqual(
        previous
      );
      previous = row.t;
    }
    expect(heard).toBe(true);
    expect(previous).toBeGreaterThan(55);
  } finally {
    await server.close();
  }
});

test("a parts tap past the appended audio plays on, and the job poll keeps moving", async ({ page }) => {
  test.setTimeout(90_000);
  const server = await startLiveGeneratingServer({ initialReady: 12, total: 12, growMs: 0 });
  try {
    let polls = 0;
    page.on("response", (response) => {
      if (response.ok() && /\/api\/jobs\/[^/]+$/.test(new URL(response.url()).pathname)) polls++;
    });
    await page.goto(server.url);
    await page.getByRole("button", { name: "Play", exact: true }).click({ force: true });
    await expect.poll(() => bookTime(page).then((row) => row.t)).toBeGreaterThan(0.4);
    const before = polls;
    await page.getByRole("button", { name: "Parts" }).click({ force: true });
    await page.getByTestId("player-part-8").click({ force: true });
    await expect.poll(() => bookTime(page).then((row) => row.t)).toBeGreaterThan(100);
    const landed = await bookTime(page);
    const held = await elementSrc(page);
    expect(held.startsWith("blob:")).toBe(true);
    await playsOn(page, 30_000, landed.t);
    expect(polls).toBeGreaterThan(before);
  } finally {
    await server.close();
  }
});

test("a published Parts tap past the buffer stays on the live source", async ({ page }) => {
  test.setTimeout(90_000);
  const server = await startLiveGeneratingServer({ initialReady: 12, total: 12, growMs: 0 });
  try {
    await page.goto(server.url);
    await page.getByRole("button", { name: "Play", exact: true }).click({ force: true });
    await expect.poll(() => bookTime(page).then((row) => row.t)).toBeGreaterThan(0.4);
    const before = await elementSrc(page);
    expect(before.startsWith("blob:")).toBe(true);
    await page.getByRole("button", { name: "Parts" }).click({ force: true });
    await page.getByTestId("player-part-4").click({ force: true });
    await expect.poll(() => bookTime(page).then((row) => row.t)).toBeGreaterThan(55);
    const landed = await bookTime(page);
    expect(landed.t).toBeLessThan(90);
    const held = await elementSrc(page);
    expect(held).toBe(before);
    await playsOn(page, 30_000, landed.t);
  } finally {
    await server.close();
  }
});

test("a scrub past the appended audio plays on", async ({ page }) => {
  test.setTimeout(90_000);
  const server = await startLiveGeneratingServer({ initialReady: 12, total: 12, growMs: 0 });
  try {
    await page.goto(server.url);
    await page.getByRole("button", { name: "Play", exact: true }).click({ force: true });
    await expect.poll(() => bookTime(page).then((row) => row.t)).toBeGreaterThan(0.4);
    await scrubTo(page, 0.62);
    await expect.poll(() => bookTime(page).then((row) => row.t), { timeout: 10_000 }).toBeGreaterThan(90);
    const landed = await bookTime(page);
    const held = await elementSrc(page);
    expect(held.startsWith("blob:")).toBe(true);
    await playsOn(page, 30_000, landed.t);
  } finally {
    await server.close();
  }
});

test("a reload mid-generation resumes at the saved point and plays for a minute", async ({ page }) => {
  test.setTimeout(210_000);
  const server = await startLiveGeneratingServer({ initialReady: 12, total: 12, growMs: 0 });
  try {
    await page.goto(server.url);
    await page.getByRole("button", { name: "Play", exact: true }).click({ force: true });
    await expect.poll(() => bookTime(page).then((row) => row.t)).toBeGreaterThan(0.4);
    await scrubTo(page, 0.55);
    const savedBook = async () =>
      page.evaluate((sectionSeconds) => {
        const raw = localStorage.getItem("ec-resume:live-book");
        if (!raw) return 0;
        const saved = JSON.parse(raw) as { positionSeconds?: number; sectionIndex?: number | null };
        if (typeof saved.positionSeconds !== "number") return 0;
        if (typeof saved.sectionIndex === "number") {
          return saved.sectionIndex * sectionSeconds + saved.positionSeconds;
        }
        return saved.positionSeconds;
      }, LIVE_SECTION_SECONDS);
    let saved = await savedBook();
    const watch = Date.now();
    while (saved <= 90 && Date.now() - watch < 12_000) {
      await page.waitForTimeout(500);
      saved = await savedBook();
    }
    expect(saved).toBeGreaterThan(90);
    await page.reload();
    await expect
      .poll(() => bookTime(page).then((row) => row.t), { timeout: 20_000 })
      .toBeGreaterThan(saved - 8);
    const resumed = await bookTime(page);
    expect(resumed.t).toBeLessThan(saved + 20);
    if (resumed.paused) await page.getByRole("button", { name: "Play", exact: true }).click({ force: true });
    await playsOn(page, 60_000, (await bookTime(page)).t);
  } finally {
    await server.close();
  }
});

test("a far parts tap shows book time and plays across the next section", async ({ page }) => {
  test.setTimeout(90_000);
  const server = await startLiveGeneratingServer({
    initialReady: 18,
    total: 18,
    growMs: 0,
    gapIndex: 5,
  });
  try {
    await page.goto(server.url);
    await page.getByRole("button", { name: "Play", exact: true }).click({ force: true });
    await expect.poll(() => bookTime(page).then((row) => row.t)).toBeGreaterThan(0.4);
    await page.getByRole("button", { name: "Parts" }).click({ force: true });
    await page.getByTestId("player-part-14").click({ force: true });
    await expect.poll(() => displayedClock(page), { timeout: 10_000 }).toBeGreaterThan(200);
    const shown = await displayedClock(page);
    expect(shown).toBeLessThan(230);
    const total = parseClock(await page.getByTestId("play-duration").first().innerText());
    expect(total).toBeGreaterThan(200);
    const held = await elementSrc(page);
    expect(held).toContain("/sections/0014.mp3");
    let previous = shown;
    let advanced = shown;
    const started = Date.now();
    while (Date.now() - started < 30_000) {
      await page.waitForTimeout(500);
      let row = await bookTime(page);
      if (row.paused) {
        await page.waitForTimeout(800);
        row = await bookTime(page);
      }
      const clock = await displayedClock(page);
      expect(row.paused, `paused at ${clock.toFixed(0)}`).toBe(false);
      expect(clock, "clock fell to the section file").toBeGreaterThan(200);
      expect(clock + 1, `clock rewound from ${previous.toFixed(0)}`).toBeGreaterThanOrEqual(previous);
      expect(Math.abs(clock - row.t), "displayed clock left book time").toBeLessThan(2);
      const src = await elementSrc(page);
      expect(src.startsWith("blob:"), "reattached the live element").toBe(false);
      previous = clock;
      advanced = Math.max(advanced, clock);
    }
    expect(advanced).toBeGreaterThan(225);
  } finally {
    await server.close();
  }
});

test("a far parts tap past a hole reloads that section at the same offset", async ({ page }) => {
  test.setTimeout(90_000);
  const server = await startLiveGeneratingServer({
    initialReady: 18,
    total: 18,
    growMs: 0,
    gapIndex: 5,
  });
  try {
    await page.goto(server.url);
    await page.getByRole("button", { name: "Play", exact: true }).click({ force: true });
    await expect.poll(() => bookTime(page).then((row) => row.t)).toBeGreaterThan(0.4);
    await page.getByRole("button", { name: "Parts" }).click({ force: true });
    await page.getByTestId("player-part-14").click({ force: true });
    await expect.poll(() => elementSrc(page), { timeout: 10_000 }).toContain("/sections/0014.mp3");
    await expect
      .poll(async () => {
        const raw = await page.evaluate(() => localStorage.getItem("ec-resume:live-book"));
        if (!raw) return 0;
        const row = JSON.parse(raw) as { positionSeconds?: number; sectionIndex?: number | null };
        if (row.sectionIndex !== 14) return 0;
        return typeof row.positionSeconds === "number" ? row.positionSeconds : 0;
      }, { timeout: 20_000 })
      .toBeGreaterThan(8);
    const saved = await page.evaluate(() => {
      const raw = localStorage.getItem("ec-resume:live-book");
      return raw
        ? (JSON.parse(raw) as { positionSeconds: number; sectionIndex: number | null })
        : null;
    });
    expect(saved?.sectionIndex).toBe(14);
    expect(saved!.positionSeconds).toBeLessThan(20);
    const offset = saved!.positionSeconds;
    await page.reload();
    await expect.poll(() => elementSrc(page), { timeout: 20_000 }).toContain("/sections/0014.mp3");
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const audio = document.querySelector("audio");
            return audio && Number.isFinite(audio.currentTime) ? audio.currentTime : -1;
          }),
        { timeout: 20_000 }
      )
      .toBeGreaterThan(offset - 3);
    const local = await page.evaluate(() => document.querySelector("audio")?.currentTime ?? 0);
    expect(local).toBeLessThan(offset + 8);
    const clock = await displayedClock(page);
    const book = await bookTime(page);
    expect(Math.abs(clock - book.t)).toBeLessThan(2);
    expect(clock).toBeGreaterThan(200);
  } finally {
    await server.close();
  }
});

test("play at the end of the generated audio stays on that end", async ({ page }) => {
  test.setTimeout(60_000);
  const server = await startLiveGeneratingServer({ initialReady: 4, total: 12, growMs: 0 });
  try {
    await page.goto(server.url);
    await page.getByRole("button", { name: "Play", exact: true }).click({ force: true });
    await expect.poll(() => bookTime(page).then((row) => row.t)).toBeGreaterThan(0.4);
    const edge = await page.evaluate(() => {
      const audio = document.querySelector("audio");
      if (!audio || audio.buffered.length === 0) return 0;
      const end = audio.buffered.end(audio.buffered.length - 1);
      audio.currentTime = Math.max(0, end - 0.05);
      audio.pause();
      return audio.currentTime;
    });
    expect(edge).toBeGreaterThan(20);
    const before = await displayedClock(page);
    await page.getByRole("button", { name: "Play", exact: true }).click({ force: true });
    await page.waitForTimeout(1200);
    const after = await displayedClock(page);
    expect(after).toBeGreaterThanOrEqual(before - 1);
    expect(after).toBeGreaterThan(edge - 2);
  } finally {
    await server.close();
  }
});

test("the section count keeps updating while audio is playing", async ({ page }) => {
  test.setTimeout(60_000);
  const server = await startLiveGeneratingServer({ initialReady: 4, total: 12, growMs: 2000 });
  try {
    await page.goto(server.url);
    await page.getByRole("button", { name: "Play", exact: true }).click({ force: true });
    await expect.poll(() => bookTime(page).then((row) => !row.paused && row.t > 0.3)).toBe(true);
    const first = await page.locator("body").innerText();
    const start = first.match(/(\d+) of 12/);
    expect(start).not.toBeNull();
    await expect
      .poll(async () => {
        const text = await page.locator("body").innerText();
        const next = text.match(/(\d+) of 12/);
        const playing = await bookTime(page);
        return Boolean(next && Number(next[1]) > Number(start![1]) && !playing.paused && playing.t > 1);
      }, { timeout: 20_000 })
      .toBe(true);
  } finally {
    await server.close();
  }
});


test("the paused generating total grows with the rendered prefix, then equals the full duration", async ({ page }) => {
  test.setTimeout(90_000);
  const server = await startLiveGeneratingServer({ initialReady: 6, total: 12, growMs: 2000, titledChapters: true });
  try {
    await page.goto(server.url);
    await page.getByRole("button", { name: "Play", exact: true }).click({ force: true });
    await expect.poll(() => elementSrc(page)).toMatch(/^blob:/);
    await expect.poll(() => bookTime(page).then((row) => row.t)).toBeGreaterThan(0.4);
    await page.getByRole("button", { name: "Pause", exact: true }).click({ force: true });
    const firstTotal = parseClock(await page.getByTestId("play-duration").first().innerText());
    expect(firstTotal).toBeGreaterThanOrEqual(90);
    // Paused, the total keeps following job polls as sections render
    // (production sends duration_seconds: null until the file is joined).
    await expect.poll(
      async () => parseClock(await page.getByTestId("play-duration").first().innerText()),
      { timeout: 25_000 }
    ).toBeGreaterThan(firstTotal);
    server.finish();
    await expect.poll(
      async () => parseClock(await page.getByTestId("play-duration").first().innerText()),
      { timeout: 25_000 }
    ).toBe(12 * LIVE_SECTION_SECONDS);
  } finally {
    await server.close();
  }
});

test("the chapter label names the book-time chapter on a section file, paused and after ready", async ({ page }) => {
  test.setTimeout(90_000);
  const server = await startLiveGeneratingServer({
    initialReady: 18,
    total: 18,
    growMs: 0,
    gapIndex: 5,
    titledChapters: true,
  });
  try {
    await page.goto(server.url);
    await page.getByRole("button", { name: "Play", exact: true }).click({ force: true });
    await expect.poll(() => elementSrc(page)).toMatch(/^blob:/);
    await expect.poll(() => bookTime(page).then((row) => row.t)).toBeGreaterThan(0.4);
    // A titled book has no Parts list; the chapter sheet's last chapter
    // seeks past the live prefix onto its section file.
    await page.getByRole("button", { name: /The Investigation · 2 of 3/ }).click({ force: true });
    await page.getByRole("button", { name: /The Resolution/ }).click({ force: true });
    await expect.poll(() => elementSrc(page), { timeout: 10_000 }).toContain("/sections/0017.mp3");
    await expect.poll(async () => (await bookTime(page)).paused, { timeout: 15_000 }).toBe(false);
    await page.getByRole("button", { name: "Pause", exact: true }).click({ force: true });
    await expect.poll(async () => (await displayedClock(page)) > 250).toBe(true);
    await expect
      .poll(async () => (await page.locator("body").innerText()).includes("The Resolution · 3 of 3"))
      .toBe(true);
    server.finish();
    await expect
      .poll(async () => (await page.locator("body").innerText()).includes("The Resolution · 3 of 3"), { timeout: 20_000 })
      .toBe(true);
    expect(await displayedClock(page)).toBeGreaterThan(250);
  } finally {
    await server.close();
  }
});

test("two quick drags while playing keep playing from the last target", async ({ page }) => {
  test.setTimeout(120_000);
  const server = await startLiveGeneratingServer({
    initialReady: 12,
    total: 12,
    growMs: 0,
    sectionDelayMs: 1200,
  });
  try {
    await page.goto(server.url);
    await page.getByRole("button", { name: "Play", exact: true }).click({ force: true });
    await expect.poll(() => bookTime(page).then((row) => row.t)).toBeGreaterThan(0.4);
    await scrubTo(page, 0.85);
    await expect.poll(() => elementSrc(page), { timeout: 10_000 }).toContain("/sections/0010.mp3");
    await page.waitForTimeout(400);
    await scrubTo(page, 0.6);
    await expect
      .poll(async () => {
        const row = await bookTime(page);
        return row.t >= 105 && !row.paused;
      }, { timeout: 15_000 })
      .toBe(true);
    await expect.poll(() => elementSrc(page)).toContain("/sections/0007.mp3");
    await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
    await playsOn(page, 5_000, (await bookTime(page)).t);
    await page.getByRole("button", { name: "Pause", exact: true }).click({ force: true });
    await expect.poll(() => bookTime(page).then((row) => row.paused)).toBe(true);
    await page.waitForTimeout(2500);
    expect(server.positionConflicts()).toBe(0);
  } finally {
    await server.close();
  }
});

test("two quick drags while paused stay paused at the last target", async ({ page }) => {
  test.setTimeout(120_000);
  const server = await startLiveGeneratingServer({
    initialReady: 12,
    total: 12,
    growMs: 0,
    sectionDelayMs: 1200,
  });
  try {
    await page.goto(server.url);
    await expect(page.getByRole("button", { name: "Play", exact: true })).toBeVisible();
    await scrubTo(page, 0.85);
    await expect.poll(() => elementSrc(page), { timeout: 10_000 }).toContain("/sections/0010.mp3");
    await page.waitForTimeout(400);
    await scrubTo(page, 0.65);
    await expect.poll(() => elementSrc(page), { timeout: 10_000 }).toContain("/sections/0007.mp3");
    await expect
      .poll(async () => {
        const row = await bookTime(page);
        return row.t >= 105 && row.paused;
      }, { timeout: 15_000 })
      .toBe(true);
    await page.waitForTimeout(2000);
    expect((await bookTime(page)).paused).toBe(true);
    await expect(page.getByRole("button", { name: "Play", exact: true })).toBeVisible();
  } finally {
    await server.close();
  }
});

test("Play pressed while a seek's file is loading starts with no retry notice", async ({ page }) => {
  test.setTimeout(90_000);
  const server = await startLiveGeneratingServer({
    initialReady: 18,
    total: 18,
    growMs: 0,
    gapIndex: 5,
    sectionDelayMs: 1200,
  });
  try {
    await page.goto(server.url);
    await page.getByRole("button", { name: "Play", exact: true }).click({ force: true });
    await expect.poll(() => bookTime(page).then((row) => row.t)).toBeGreaterThan(0.4);
    await page.getByRole("button", { name: "Parts" }).click({ force: true });
    await page.getByTestId("player-part-14").click({ force: true });
    await expect.poll(() => elementSrc(page), { timeout: 10_000 }).toContain("/sections/0014.mp3");
    await expect.poll(async () => !(await bookTime(page)).paused, { timeout: 20_000 }).toBe(true);
    await page.getByRole("button", { name: "Pause", exact: true }).click({ force: true });
    await expect.poll(() => bookTime(page).then((row) => row.paused)).toBe(true);
    await scrubTo(page, 0.95);
    await expect.poll(() => elementSrc(page), { timeout: 10_000 }).toContain("/sections/0017.mp3");
    await page.getByRole("button", { name: "Play", exact: true }).click({ force: true });
    await expect
      .poll(async () => {
        const row = await bookTime(page);
        return row.t >= 254 && !row.paused;
      }, { timeout: 15_000 })
      .toBe(true);
    expect(await page.locator("body").innerText()).not.toContain("Tap play again.");
    await page.getByRole("button", { name: "Pause", exact: true }).click({ force: true });
    await expect.poll(() => bookTime(page).then((row) => row.paused), { timeout: 10_000 }).toBe(true);
  } finally {
    // Close the page first: a paused mid-load media request would otherwise
    // hold the fixture server's connections (and its close) open.
    await page.close().catch(() => undefined);
    await server.close();
  }
});

test("two quick drags on a generating book keep clock, slider and element in sync", async ({ page }) => {
  test.setTimeout(240_000);
  const server = await startLiveGeneratingServer({
    initialReady: 10,
    total: 36,
    growMs: 700,
    sectionDelayMs: 300,
    sliceBytes: 32768,
  });
  try {
    await page.goto(server.url);
    await page.getByRole("button", { name: "Play", exact: true }).click({ force: true });
    await expect.poll(() => elementSrc(page), { timeout: 20_000 }).toMatch(/^blob:/);
    await expect.poll(
      async () => parseClock(await page.getByTestId("play-duration").first().innerText()),
      { timeout: 30_000 }
    ).toBeGreaterThanOrEqual(330);
    const total = parseClock(await page.getByTestId("play-duration").first().innerText());
    await scrubTo(page, 235 / total);
    await page.waitForTimeout(800);
    const total2 = parseClock(await page.getByTestId("play-duration").first().innerText());
    await scrubTo(page, 328 / total2);
    // The second target must actually play, with the displayed clock
    // tracking the element's book time instead of freezing at the target.
    await expect
      .poll(async () => {
        const row = await bookTime(page);
        return row.t >= 328 && !row.paused;
      }, { timeout: 20_000 })
      .toBe(true);
    const start = await bookTime(page);
    const startedClock = await displayedClock(page);
    await expect
      .poll(async () => {
        const row = await bookTime(page);
        const clock = await displayedClock(page);
        return !row.paused && row.t >= start.t + 4 && Math.abs(clock - row.t) <= 2;
      }, { timeout: 20_000 })
      .toBe(true);
    expect(startedClock).toBeGreaterThanOrEqual(326);
    await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
  } finally {
    await page.close().catch(() => undefined);
    await server.close();
  }
});

test("chapter taps work while ready but the download is still preparing", async ({ page }) => {
  test.setTimeout(180_000);
  const server = await startLiveGeneratingServer({
    initialReady: 18,
    total: 18,
    growMs: 0,
    titledChapters: true,
  });
  try {
    await page.goto(server.url);
    await page.getByRole("button", { name: "Play", exact: true }).click({ force: true });
    await expect.poll(() => elementSrc(page), { timeout: 20_000 }).toMatch(/^blob:/);
    await scrubTo(page, 200 / 270);
    await expect.poll(async () => (await bookTime(page)).t, { timeout: 15_000 }).toBeGreaterThan(190);
    await expect.poll(async () => !(await bookTime(page)).paused, { timeout: 15_000 }).toBe(true);

    server.beginPreparing();
    await expect.poll(
      async () => page.getByText(/Preparing download/).isVisible().catch(() => false),
      { timeout: 20_000 }
    ).toBe(true);

    const tapChapter = async (title: RegExp) => {
      // A row tap may leave the sheet open; only reopen when its row is
      // not already visible (the opener toggles).
      const row = page.getByRole("button", { name: new RegExp(`Chapter \\d+ of 3, ${title.source}`) }).first();
      if (!(await row.isVisible().catch(() => false))) {
        await page.getByRole("button", { name: /Opening ·|The Investigation ·|The Resolution ·/ }).first().click({ force: true });
      }
      await row.click({ force: true });
    };
    await tapChapter(/The Investigation/);
    await expect
      .poll(async () => {
        const row = await bookTime(page);
        return row.t >= 55 && row.t < 90 && !row.paused;
      }, { timeout: 15_000 })
      .toBe(true);
    expect(Math.abs((await displayedClock(page)) - (await bookTime(page)).t)).toBeLessThanOrEqual(2);

    await tapChapter(/The Resolution/);
    await expect
      .poll(async () => {
        const row = await bookTime(page);
        return row.t >= 250 && !row.paused;
      }, { timeout: 15_000 })
      .toBe(true);

    server.finish();
    await page.waitForTimeout(3000);
    const after = await bookTime(page);
    expect(after.t).toBeGreaterThanOrEqual(250);
    expect(after.paused).toBe(false);
  } finally {
    await page.close().catch(() => undefined);
    await server.close();
  }
});

for (const mobile of [false, true]) {
  test.describe(mobile ? "titled chapters on mobile" : "titled chapters on desktop", () => {
    test.use(mobile ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width: 1280, height: 850 } });

    test("plays rendered chapters and keeps the shell in sync across finalization", async ({ page }) => {
      const server = await startLiveGeneratingServer({ initialReady: 7, total: 10, growMs: 0, titledChapters: true });
      try {
        await page.goto(server.url);
        const click = async (name: RegExp) => {
          const button = page.getByRole("button", { name }).first();
          if (mobile) await button.tap({ force: true });
          else await button.click({ force: true });
        };
        await click(/^Play$/);
        await expect.poll(() => elementSrc(page)).toMatch(/^blob:/);
        await click(/^Pause$/);
        await click(/^Opening ·|^Chapters/);
        const resolution = page.getByRole("button", { name: /The Resolution/ });
        await expect(resolution).toBeDisabled();
        await click(/The Investigation/);
        await expect.poll(async () => {
          const { t, paused } = await bookTime(page);
          return !paused && t >= 59 && t < 63;
        }).toBe(true);
        await click(/^Pause$/);
        await page.getByRole("button", { name: "Open fixture queue" }).click();
        const mini = page.getByTestId("mini-player");
        await expect(mini).toBeVisible();
        await mini.getByRole("button", { name: "Back 10 seconds" }).click();
        await expect.poll(async () => Math.abs((await bookTime(page)).t - 50)).toBeLessThan(3);
        await page.getByRole("button", { name: "Return to fixture player" }).click();
        server.finish();
        if (!(await resolution.isVisible())) await click(/^(Opening|The Investigation|Chapters)/);
        await expect(resolution).toBeEnabled({ timeout: 20_000 });
        await click(/The Resolution/);
        await expect.poll(async () => (await bookTime(page)).t).toBeGreaterThan(133);
        await click(/^Pause$/);
        const stopped = await bookTime(page);
        await page.reload();
        await expect.poll(async () => Math.abs((await bookTime(page)).t - stopped.t)).toBeLessThan(3);
      } finally {
        await server.close();
      }
    });
  });
}

test.describe("touch live seeking", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("a paused touch scrub and early Play land beyond the appended audio at 1.65×", async ({ page }) => {
    const server = await startLiveGeneratingServer({ initialReady: 8, total: 10, growMs: 0 });
    try {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(server.url);
      await expect.poll(async () => errors[0] ?? (await page.getByRole("heading", { name: "Holmes" }).isVisible() ? "ready" : "loading")).toBe("ready");
      await page.getByRole("button", { name: "Choose speed" }).tap();
      await page.getByRole("option", { name: "1.65×" }).tap();
      await page.getByRole("button", { name: "Play", exact: true }).tap();
      await expect.poll(() => bookTime(page).then(({ t }) => t)).toBeGreaterThan(1);
      await page.getByRole("button", { name: "Pause", exact: true }).tap();
      expect(await elementSrc(page)).toContain("blob:");
      const before = await bookTime(page);
      const slider = page.locator("[data-slot=slider]").first();
      const box = await slider.boundingBox();
      if (!box) throw new Error("seek bar has no box");
      let release!: () => void;
      let requested = false;
      const hold = new Promise<void>((resolve) => { release = resolve; });
      await page.route("**/live/0003.mp3", async (route) => {
        requested = true;
        await hold;
        await route.continue();
      });
      try {
        const client = await page.context().newCDPSession(page);
        const point = (fraction: number) => ({ x: box.x + box.width * fraction, y: box.y + box.height / 2 });
        await client.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point(0.02)] });
        await client.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [point(0.52)] });
        await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await expect.poll(() => requested).toBe(true);
        await expect.poll(() => displayedClock(page)).toBeGreaterThan(55);
        await page.getByRole("button", { name: "Play", exact: true }).click();
        await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
        expect(await bookTime(page)).toEqual(before);
      } finally {
        release();
      }
      await expect.poll(async () => {
        const { t, paused } = await bookTime(page);
        return t > 60 && !paused;
      }).toBe(true);
      expect(await page.locator("audio").evaluate((audio) => audio.playbackRate)).toBe(1.65);
      expect(await elementSrc(page)).toContain("blob:");
      await page.getByRole("button", { name: "Pause", exact: true }).click();
      await expect.poll(() => bookTime(page).then(({ paused }) => paused)).toBe(true);
      await page.getByTestId("precise-seek-toggle").click();
      await page.locator('[aria-label="Precise seek"] [role="slider"]').press("ArrowLeft");
      await expect.poll(() => bookTime(page).then(({ paused }) => paused)).toBe(true);
      const landed = await bookTime(page);
      await page.reload();
      await expect.poll(() => bookTime(page).then(({ t }) => Math.abs(t - landed.t))).toBeLessThan(2);
    } finally {
      await server.close();
    }
  });
});
