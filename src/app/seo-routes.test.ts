import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("llms.txt", () => {
  it("names the canonical host and the public pages", () => {
    const text = readFileSync(
      path.join(process.cwd(), "public/llms.txt"),
      "utf8"
    );
    expect(text).toContain("https://sonalit.io");
    expect(text).toContain("https://sonalit.io/pricing");
    expect(text).toContain("https://sonalit.io/terms");
    expect(text).toContain("https://sonalit.io/refund");
    expect(text).toContain("https://sonalit.io/contact");
    expect(text).toContain("https://sonalit.io/pdf-to-audiobook");
    for (const path of [
      "/epub-to-audiobook",
      "/kindle-to-audiobook",
      "/docx-to-audiobook",
      "/text-to-audiobook",
      "/listen-to-pdfs",
      "/read-along-audiobook",
      "/clone-your-voice-audiobook",
    ]) {
      expect(text).toContain(`https://sonalit.io${path}`);
    }
    expect(text).not.toMatch(/https:\/\/(www\.)?echomancer\.xyz\/(pdf|epub|kindle|pricing)/);
  });
});
