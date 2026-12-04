import { createHmac } from "node:crypto";
import { expect, test } from "@playwright/test";

const hinted = "Ada";
const secret = process.env.SESSION_SECRET || "test-session-secret";

function b64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function sessionToken(): string {
  const userId = `user_${"ab".repeat(16)}`;
  const issuedAt = Math.floor(Date.now() / 1000);
  const payload = `v1.${userId}.${issuedAt}`;
  const signature = b64url(createHmac("sha256", secret).update(payload).digest());
  return `${payload}.${signature}`;
}

const routes = [
  "/",
  "/dashboard/queue",
  "/dashboard/voice",
  "/dashboard/player/aaaaaaaa-0000-4000-8000-000000000001",
];

test.beforeEach(async ({ context, page }) => {
  const base = test.info().project.use.baseURL || "http://127.0.0.1:4173";
  await context.addCookies([
    { name: "ec_session", value: sessionToken(), url: base },
    { name: "ec_signed_in", value: "1", url: base },
    { name: "ec_name", value: hinted, url: base },
  ]);
  await page.route("**/api/viewer", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        signedIn: true,
        googleEnabled: true,
        emailEnabled: false,
        name: hinted,
        email: null,
        image: null,
        markup: false,
        key: "bbbbbbbbbbbbbbbb",
      }),
    });
  });
  await page.route("**/api/**", async (route) => {
    if (route.request().url().includes("/api/viewer")) return route.fallback();
    await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
  });
});

for (const path of routes) {
  test(`header name stays ${hinted} on ${path} until the viewer returns`, async ({ page }) => {
    await page.addInitScript(() => {
      const win = window as Window & { __viewerDone?: boolean };
      win.__viewerDone = false;
      const orig = window.fetch.bind(window);
      window.fetch = ((...args: Parameters<typeof fetch>) => {
        const pending = orig(...args);
        const target = String(args[0] instanceof Request ? args[0].url : args[0]);
        if (target.includes("/api/viewer")) {
          void pending.finally(() => {
            win.__viewerDone = true;
          });
        }
        return pending;
      }) as typeof fetch;
    });
    const warnings: string[] = [];
    page.on("console", (msg) => {
      const text = msg.text();
      if (/hydration|did not match/i.test(text)) warnings.push(text);
    });
    await page.goto(path, { waitUntil: "commit" });
    const samples: { t: number; visible: string; slot: boolean; viewer: boolean }[] = [];
    const started = Date.now();
    while (Date.now() - started < 3000) {
      const sample = await page.evaluate(() => {
        const slot = document.querySelector(".auth-slot");
        const shown = (el: Element | null) => {
          if (!el || el.getClientRects().length === 0) return "";
          return (el.textContent || "").replace(/\s+/g, " ").trim();
        };
        const button = shown(slot?.querySelector("button") ?? null);
        const hint = shown(slot?.querySelector(".auth-hint-name") ?? null);
        const fallback = shown(slot?.querySelector(".auth-hint-fallback") ?? null);
        return {
          visible: [button, hint, fallback].filter(Boolean).join(" "),
          slot: Boolean(slot),
          viewer: Boolean((window as Window & { __viewerDone?: boolean }).__viewerDone),
        };
      });
      samples.push({ t: Date.now() - started, ...sample });
      await page.waitForTimeout(50);
    }
    const before = samples.filter((sample) => sample.slot && !sample.viewer);
    expect(before.length).toBeGreaterThan(5);
    for (const sample of before) {
      expect(sample.visible, `t=${sample.t}`).toBe(hinted);
    }
    expect(warnings).toEqual([]);
  });
}
