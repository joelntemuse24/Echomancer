import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "../e2e",
  testMatch: ["extension.spec.ts", "browser-extraction.spec.ts", "browser-pdf.spec.ts"],
  use: { channel: process.env.PLAYWRIGHT_CHANNEL ?? "chromium" },
});
