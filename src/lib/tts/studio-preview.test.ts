import { describe, expect, it } from "vitest";
import { AppError } from "@/lib/errors";
import {
  clipPreviewText,
  STUDIO_PREVIEW_MAX_CHARS,
  synthesizeStudioPreview,
} from "@/lib/tts/studio-preview";

describe("clipPreviewText", () => {
  it("keeps a short phrase and cuts a long section to about two sentences", () => {
    expect(clipPreviewText("Hello there.")).toBe("Hello there.");
    const long = `${"Word ".repeat(80)}End.`;
    const clipped = clipPreviewText(long);
    expect(clipped.length).toBeLessThanOrEqual(STUDIO_PREVIEW_MAX_CHARS);
    expect(clipped.length).toBeGreaterThan(8);
  });
});

describe("synthesizeStudioPreview", () => {
  it("throws AppError for empty text and an unavailable voice", async () => {
    await expect(
      synthesizeStudioPreview({ userId: "user_test", voiceId: "drew", text: "   " })
    ).rejects.toMatchObject({ name: "AppError", statusCode: 400 });

    await expect(
      synthesizeStudioPreview({
        userId: "user_test",
        voiceId: "not-a-voice",
        text: "Hello there.",
      })
    ).rejects.toBeInstanceOf(AppError);
    await expect(
      synthesizeStudioPreview({
        userId: "user_test",
        voiceId: "not-a-voice",
        text: "Hello there.",
      })
    ).rejects.toMatchObject({ statusCode: 422 });
  });
});
