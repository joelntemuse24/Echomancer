/**
 * A stored George book is not spoken again. A finished take is marked
 * ready. An unfinished one stops without substituting another voice.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  UPLOAD_ID_A,
  USER_A,
  createFakeProvider,
  jobRow,
  resetDatabase,
  seedJob,
  seedUpload,
} from "@/test/harness";

const COMPLETE_ID = "dddddddd-0000-4000-8000-000000000001";
const UNFINISHED_ID = "dddddddd-0000-4000-8000-000000000002";

const STOPPED =
  "This narrator is no longer available. Audio already saved for this book is unchanged.";

async function seedGeorgeBook(opts: {
  id: string;
  complete: boolean;
}): Promise<{ readyPath: string; segments: unknown }> {
  const pdfPath = await seedUpload({
    id: UPLOAD_ID_A,
    userId: USER_A,
    text: "A stored George sentence that must not be spoken again.",
  });
  const readyPath = `audiobooks/${opts.id}/sections/0000.mp3`;
  const segments = opts.complete
    ? [
        { index: 0, status: "ready", path: readyPath },
        {
          index: 1,
          status: "ready",
          path: `audiobooks/${opts.id}/sections/0001.mp3`,
        },
      ]
    : [
        { index: 0, status: "ready", path: readyPath },
        { index: 1, status: "pending", path: "" },
      ];
  await seedJob({
    id: opts.id,
    userId: USER_A,
    pdfStoragePath: pdfPath,
    status: "queued",
    ttsProvider: "george",
    providerVoiceId: "bm_george",
    catalogVoiceId: "george",
    model: "kokoro/bm_george",
    segments,
    totalSections: 2,
  });
  return { readyPath, segments };
}

beforeEach(async () => {
  vi.restoreAllMocks();
  await resetDatabase();
});

describe("stored George take-home parking", () => {
  it("marks a complete stored George book ready without synthesizing", async () => {
    const { readyPath } = await seedGeorgeBook({
      id: COMPLETE_ID,
      complete: true,
    });
    const providers = await import("@/lib/tts/providers");
    const fake = createFakeProvider();
    vi.spyOn(providers, "resolveStockAdapter").mockReturnValue(fake);

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(COMPLETE_ID, { sectionsPerTick: 2 });

    const row = await jobRow(COMPLETE_ID);
    expect(row?.status).toBe("ready");
    expect(row?.error_message ?? null).toBeNull();
    expect(row?.tts_provider).toBe("george");
    expect(row?.provider_voice_id).toBe("bm_george");
    expect(row?.catalog_voice_id).toBe("george");
    const stored = JSON.parse(String(row?.segments_json)) as Array<{
      index: number;
      status: string;
      path?: string;
    }>;
    expect(stored[0]?.path).toBe(readyPath);
    expect(stored.every((segment) => segment.status === "ready")).toBe(true);
    expect(fake.calls).toHaveLength(0);
  });

  it("fails an unfinished stored George book without substituting another voice", async () => {
    const { readyPath } = await seedGeorgeBook({
      id: UNFINISHED_ID,
      complete: false,
    });
    const providers = await import("@/lib/tts/providers");
    const fake = createFakeProvider();
    vi.spyOn(providers, "resolveStockAdapter").mockReturnValue(fake);

    const { processTakehomeTick } = await import("@/lib/tts/process-job");
    await processTakehomeTick(UNFINISHED_ID, { sectionsPerTick: 2 });

    const row = await jobRow(UNFINISHED_ID);
    expect(row?.status).toBe("failed");
    expect(String(row?.error_message)).toBe(STOPPED);
    expect(row?.tts_provider).toBe("george");
    expect(row?.provider_voice_id).toBe("bm_george");
    expect(row?.catalog_voice_id).toBe("george");
    const stored = JSON.parse(String(row?.segments_json)) as Array<{
      index: number;
      status: string;
      path?: string;
    }>;
    expect(stored[0]?.path).toBe(readyPath);
    expect(stored[0]?.status).toBe("ready");
    expect(stored[1]?.status).toBe("pending");
    expect(fake.calls).toHaveLength(0);
  });
});
