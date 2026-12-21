import { afterEach, describe, expect, it, vi } from "vitest";
import { AppError } from "@/lib/errors";
import {
  clipPreviewText,
  STUDIO_PREVIEW_MAX_CHARS,
  synthesizeStudioPreview,
} from "@/lib/tts/studio-preview";
import { drewTtsProvider } from "@/lib/tts/providers/drew";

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

  it("auditions Drew without treating a provider failure as an opaque error", async () => {
    process.env.DREW_ENABLED = "1";
    process.env.DREW_URL = "https://example.modal.run";
    process.env.DREW_TOKEN = "token";
    const spy = vi.spyOn(drewTtsProvider, "synthesize").mockResolvedValue({
      audio: Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(400, 7)]),
      contentType: "audio/wav",
    });
    const result = await synthesizeStudioPreview({
      userId: "user_test",
      voiceId: "drew",
      text: "The harbor was quiet.",
    });
    expect(result.audio.length).toBe(404);
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ audition: true }));

    spy.mockRejectedValueOnce(
      new Error("Drew endpoint runtime was onnx, not torch. The audio was not stored.")
    );
    await expect(
      synthesizeStudioPreview({
        userId: "user_test",
        voiceId: "drew",
        text: "The harbor was quiet.",
      })
    ).rejects.toMatchObject({
      name: "AppError",
      code: "STUDIO_PREVIEW_FAILED",
      statusCode: 502,
      message: "Could not preview that clip.",
    });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});
