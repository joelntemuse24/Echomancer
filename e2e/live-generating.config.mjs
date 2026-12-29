import { defineConfig } from "@playwright/test";

export default defineConfig({
  testMatch: "live-generating.spec.ts",
  use: { channel: process.env.PLAYWRIGHT_CHANNEL || "chromium" },
});
