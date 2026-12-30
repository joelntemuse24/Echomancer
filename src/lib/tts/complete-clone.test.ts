import { beforeEach, describe, expect, it, vi } from "vitest";

const storage = vi.hoisted(() => ({
  downloadFile: vi.fn(),
  getFileMetadata: vi.fn(),
}));
const fish = vi.hoisted(() => ({ createFishVoiceClone: vi.fn() }));
const uploads = vi.hoisted(() => ({
  markCloneUploadCompleted: vi.fn(async () => {}),
  markCloneUploadFailed: vi.fn(async () => {}),
}));
const transcript = vi.hoisted(() => ({ transcribeCloneReference: vi.fn(async () => ({ text: "", ms: 0 })) }));
const referencePrep = vi.hoisted(() => ({ prepareCloneReferenceForUse: vi.fn(async () => true) }));
const previewBake = vi.hoisted(() => ({ enqueueClonePreviewBake: vi.fn(async () => {}) }));
const clones = vi.hoisted(() => ({
  insertClonedVoice: vi.fn(async (row: { id: string }) => ({ id: row.id, state: "trained" })),
}));

vi.mock("@/lib/storage", () => storage);
vi.mock("@/lib/tts/clone-sample-quality-analyze", () => ({ analyzeCloneSampleBuffer: () => null }));
vi.mock("@/lib/tts/clone-sample-audio", () => ({
  cleanupCloneSample: (audio: Buffer, filename: string, contentType: string) => ({ audio, filename, contentType }),
}));
vi.mock("@/lib/tts/providers/fish", () => ({ ...fish, FISH_NATIVE_FREE_MODEL: "s2" }));
vi.mock("@/lib/tts/transcript-qa", () => transcript);
vi.mock("@/lib/tts/omnivoice-reference", () => referencePrep);
vi.mock("@/lib/tts/clone-preview-job", () => previewBake);
vi.mock("@/lib/turso/clone-uploads", () => uploads);
vi.mock("@/lib/turso/cloned-voices", () => clones);
vi.mock("@/lib/tts/reference-quality/client", () => ({ requestReferenceCheck: vi.fn(async () => null) }));

import { completeStoredClone } from "@/lib/tts/complete-clone";
import { AppError } from "@/lib/errors";

const ORIGINAL = Buffer.alloc(200_000, 1);
const CLEANED = Buffer.alloc(300_000, 2);

const upload = {
  id: "up1",
  user_id: "user_1",
  sample_storage_path: "clones/up1/sample.wav",
  file_name: "sample.wav",
  content_type: "audio/wav",
  byte_size: ORIGINAL.byteLength,
  status: "pending",
  error_message: null,
  cloned_voice_id: null,
  created_at: 0,
};

const failReport = {
  verdict: "fail" as const,
  headline: "This clip may not clone well.",
  body: "Try a cleaner clip.",
  issues: [{ code: "echo" as const, detail: "echo" }],
  notes: [],
  remaster: true,
  metrics: {} as never,
};

beforeEach(() => {
  vi.clearAllMocks();
  storage.getFileMetadata.mockResolvedValue({ size: ORIGINAL.byteLength });
  storage.downloadFile.mockImplementation(async (p: string) => (p.startsWith("clone-remastered/") ? CLEANED : ORIGINAL));
  delete process.env.FISH_API_KEY;
  fish.createFishVoiceClone.mockResolvedValue({ fishVoiceId: "f1", title: "Me", state: "trained" });
  transcript.transcribeCloneReference.mockResolvedValue({ text: "", ms: 0 });
  referencePrep.prepareCloneReferenceForUse.mockResolvedValue(true);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

const base = {
  userId: "user_1",
  upload,
  title: "Me",
  accent: "irish" as const,
  consentedAt: 1_700_000_000,
};

describe("completeStoredClone with the reference gate", () => {
  it("refuses a clone with no consent time for the source", async () => {
    const err = await completeStoredClone({
      userId: "user_1",
      upload,
      title: "Me",
      accent: "irish",
      checkReference: async () => null,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(AppError);
    expect(err.code).toBe("CONSENT_REQUIRED");
    expect(err.statusCode).toBe(400);
    expect(err.message).toContain("speaker has agreed");
    expect(clones.insertClonedVoice).not.toHaveBeenCalled();
    expect(uploads.markCloneUploadFailed).not.toHaveBeenCalled();
  });

  it("stops a failing clip with 409 SAMPLE_RISKY and keeps the upload usable", async () => {
    const checkReference = vi.fn(async () => ({ report: failReport, remasteredPath: null, ms: 1100 }));
    const beforeCreate = vi.fn(async () => {});
    const err = await completeStoredClone({ ...base, checkReference, beforeCreate }).catch((e) => e);
    expect(beforeCreate).not.toHaveBeenCalled();
    expect(err).toBeInstanceOf(AppError);
    expect(err.code).toBe("SAMPLE_RISKY");
    expect(err.statusCode).toBe(409);
    expect(err.details).toMatchObject({ uploadId: "up1", quality: { verdict: "fail" } });
    expect(checkReference).toHaveBeenCalledWith({ uploadId: "up1", samplePath: upload.sample_storage_path, remasterFailing: false });
    expect(fish.createFishVoiceClone).not.toHaveBeenCalled();
    expect(clones.insertClonedVoice).not.toHaveBeenCalled();
    expect(uploads.markCloneUploadFailed).not.toHaveBeenCalled();
  });

  it("does not call Fish when the lease boundary callback rejects", async () => {
    const beforeCreate = vi.fn(async () => { throw new Error("Clip lease lost"); });
    await expect(completeStoredClone({ ...base, checkReference: async () => null, beforeCreate })).rejects.toThrow("Clip lease lost");
    expect(beforeCreate).toHaveBeenCalledOnce();
    expect(fish.createFishVoiceClone).not.toHaveBeenCalled();
    expect(clones.insertClonedVoice).not.toHaveBeenCalled();
  });

  it("saves a local clone id with no Fish call and no FISH_API_KEY", async () => {
    await completeStoredClone({ ...base, checkReference: async () => null });
    expect(fish.createFishVoiceClone).not.toHaveBeenCalled();
    expect(previewBake.enqueueClonePreviewBake).not.toHaveBeenCalled();
    expect(clones.insertClonedVoice).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "up1",
        fishVoiceId: "omni:up1",
        title: "Me",
        sampleStoragePath: upload.sample_storage_path,
        state: "trained",
        model: "omnivoice",
        sourceConsentedAt: 1_700_000_000,
      })
    );
  });

  it("still reads the remastered sample after Continue anyway", async () => {
    const checkReference = vi.fn(async () => ({
      report: failReport,
      remasteredPath: "clone-remastered/up1.wav",
      ms: 9000,
    }));
    await completeStoredClone({ ...base, checkReference, acceptQualityRisk: true });
    expect(checkReference).toHaveBeenCalledWith(expect.objectContaining({ remasterFailing: true }));
    expect(storage.downloadFile).toHaveBeenCalledWith("clone-remastered/up1.wav");
    expect(fish.createFishVoiceClone).not.toHaveBeenCalled();
    expect(clones.insertClonedVoice).toHaveBeenCalledOnce();
  });

  it("saves the clone when the gate passes or is unavailable", async () => {
    await completeStoredClone({ ...base, checkReference: async () => null });
    await completeStoredClone({
      ...base,
      checkReference: async () => ({ report: { ...failReport, verdict: "pass", issues: [] }, remasteredPath: null, ms: 900 }),
    });
    await completeStoredClone({
      ...base,
      checkReference: async () => {
        throw new Error("down");
      },
    });
    expect(fish.createFishVoiceClone).not.toHaveBeenCalled();
    expect(clones.insertClonedVoice).toHaveBeenCalledTimes(3);
  });

  it("starts the YouTube transcript beside the reference check", async () => {
    let releaseCheck!: (value: null) => void;
    const checkGate = new Promise<null>((resolve) => {
      releaseCheck = resolve;
    });
    let transcriptStarted = false;
    transcript.transcribeCloneReference.mockImplementation(async () => {
      transcriptStarted = true;
      return { text: "spoken words", ms: 4 };
    });
    const pending = completeStoredClone({
      ...base,
      source: {
        kind: "youtube",
        url: "https://www.youtube.com/watch?v=abcdefghijk",
        startSec: 0,
        endSec: 20,
        consentedAt: 1,
      },
      checkReference: async () => checkGate,
    });
    await vi.waitFor(() => expect(transcriptStarted).toBe(true));
    expect(clones.insertClonedVoice).not.toHaveBeenCalled();
    releaseCheck(null);
    await pending;
    expect(clones.insertClonedVoice.mock.calls[0]![0]).toMatchObject({
      referenceTranscript: "spoken words",
    });
    expect(fish.createFishVoiceClone).not.toHaveBeenCalled();
  });

  it("still returns SAMPLE_RISKY when the parallel transcript rejects", async () => {
    transcript.transcribeCloneReference.mockRejectedValue(new Error("asr down"));
    const err = await completeStoredClone({
      ...base,
      source: {
        kind: "youtube",
        url: "https://www.youtube.com/watch?v=abcdefghijk",
        startSec: 0,
        endSec: 20,
        consentedAt: 1,
      },
      checkReference: async () => ({ report: failReport, remasteredPath: null, ms: 10 }),
    }).catch((e) => e);
    expect(err).toBeInstanceOf(AppError);
    expect(err.code).toBe("SAMPLE_RISKY");
    expect(fish.createFishVoiceClone).not.toHaveBeenCalled();
    expect(clones.insertClonedVoice).not.toHaveBeenCalled();
  });

  it("returns after the clone is saved when the worker does not wait for OmniVoice prep", async () => {
    let releasePrep!: (value: boolean) => void;
    referencePrep.prepareCloneReferenceForUse.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          releasePrep = resolve;
        })
    );
    const row = await completeStoredClone({
      ...base,
      checkReference: async () => null,
      waitForReferencePrep: false,
    });
    expect(row.id).toBe("up1");
    expect(uploads.markCloneUploadCompleted).toHaveBeenCalledWith("up1", "up1");
    expect(referencePrep.prepareCloneReferenceForUse).toHaveBeenCalledWith({
      userId: "user_1",
      catalogVoiceId: "clone:up1",
      inline: true,
    });
    releasePrep(true);
  });

  it("still waits for OmniVoice prep by default", async () => {
    let finished = false;
    referencePrep.prepareCloneReferenceForUse.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      finished = true;
      return true;
    });
    await completeStoredClone({ ...base, checkReference: async () => null });
    expect(finished).toBe(true);
  });
});
