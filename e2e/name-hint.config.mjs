import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  testMatch: "name-hint-flicker.spec.ts",
  timeout: 30_000,
  use: {
    baseURL: process.env.TRACE_BASE || "http://127.0.0.1:4173",
    channel: process.env.PLAYWRIGHT_CHANNEL || "chrome",
  },
});
