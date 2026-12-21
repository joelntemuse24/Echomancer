import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execute } from "@/lib/turso";
import { ensureBillingSchema } from "@/lib/billing/store";
import { buildFrozenScript, persistFrozenScript } from "@/lib/tts/frozen-script";
import { drewTtsProvider } from "@/lib/tts/providers/drew";
import { fishTtsProvider } from "@/lib/tts/providers/fish";
import {
  UPLOAD_ID_A,
  buildRequest,
  fakeMp3,
  resetDatabase,
  routeParams,
  seedJob,
  seedUpload,
} from "@/test/harness";
import { POST } from "./route";
import { GET as takeAudioGet } from "@/app/api/jobs/[id]/sections/[index]/takes/[takeId]/audio/route";
import { GET as musicAudioGet } from "@/app/api/jobs/[id]/studio/music/audio/route";
import { insertSectionTake } from "@/lib/tts/studio-sections";
import { uploadFile } from "@/lib/storage";
import { writeStudioState } from "@/lib/tts/studio-sections";

const JOB = "studio-preview-0001";
const OWNER = "user_" + "b".repeat(32);
const OTHER = "user_" + "c".repeat(32);
const TEXT = "Siobhan walked to the quay. The lamp stayed lit.";

async function seedOwner(plan: "standard" | "premium") {
  await execute(
    `INSERT INTO users (id, google_sub, email, name, email_verified, plan_id, plan_renews_at)
     VALUES (?, ?, ?, ?, 1, ?, ?)`,
    [OWNER, `sub-${OWNER}`, "owner@example.com", "Owner", plan, Math.floor(Date.now() / 1000) + 86400]
  );
  await execute(
    `INSERT INTO users (id, google_sub, email, name, email_verified, plan_id, plan_renews_at)
     VALUES (?, ?, ?, ?, 1, 'premium', ?)`,
    [OTHER, `sub-${OTHER}`, "other@example.com", "Other", Math.floor(Date.now() / 1000) + 86400]
  );
}

async function seedBook() {
  const pdfPath = await seedUpload({
    id: UPLOAD_ID_A,
    userId: OWNER,
    text: TEXT,
  });
  await seedJob({
    id: JOB,
    userId: OWNER,
    pdfStoragePath: pdfPath,
    jobKind: "takehome",
    status: "ready",
    catalogVoiceId: "drew",
    segments: [{ index: 0, status: "ready", path: `audiobooks/${JOB}/sections/0000.mp3` }],
    totalSections: 1,
  });
  const built = buildFrozenScript({ rawText: TEXT, maxChars: 400 });
  await persistFrozenScript(JOB, { speakable: TEXT, sections: built.sections });
}

beforeEach(async () => {
  await resetDatabase();
  await ensureBillingSchema();
  process.env.DREW_ENABLED = "1";
  process.env.DREW_URL = "https://example.modal.run";
  process.env.DREW_TOKEN = "token";
  vi.spyOn(drewTtsProvider, "synthesize").mockResolvedValue({
    audio: fakeMp3(),
    contentType: "audio/mpeg",
  });
  vi.spyOn(fishTtsProvider, "synthesize").mockResolvedValue({
    audio: fakeMp3(),
    contentType: "audio/mpeg",
  });
  process.env.FISH_API_KEY = "fish-test-key";
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("POST /api/jobs/[id]/studio/preview", () => {
  it("refuses a Standard plan and 404s another owner", async () => {
    await seedOwner("standard");
    await seedBook();
    const denied = await POST(
      await buildRequest(`/api/jobs/${JOB}/studio/preview`, {
        method: "POST",
        userId: OWNER,
        body: { sectionIndex: 0, voiceId: "drew" },
      }),
      routeParams({ id: JOB })
    );
    expect(denied.status).toBe(402);
    expect((await denied.json()).code).toBe("STUDIO_NOT_IN_PLAN");

    const hidden = await POST(
      await buildRequest(`/api/jobs/${JOB}/studio/preview`, {
        method: "POST",
        userId: OTHER,
        body: { sectionIndex: 0, voiceId: "drew" },
      }),
      routeParams({ id: JOB })
    );
    expect(hidden.status).toBe(404);
  });

  it("synthesizes a short Premium clip and rejects an overlong phrase", async () => {
    await seedOwner("premium");
    await seedBook();
    const ok = await POST(
      await buildRequest(`/api/jobs/${JOB}/studio/preview`, {
        method: "POST",
        userId: OWNER,
        body: { sectionIndex: 0, voiceId: "drew" },
      }),
      routeParams({ id: JOB })
    );
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toMatch(/audio/);
    expect(Number(ok.headers.get("x-studio-preview-chars"))).toBeLessThanOrEqual(250);
    expect(drewTtsProvider.synthesize).toHaveBeenCalled();
    const spoken = vi.mocked(drewTtsProvider.synthesize).mock.calls[0]?.[0]?.text ?? "";
    expect(spoken.length).toBeLessThanOrEqual(250);

    const tooLong = await POST(
      await buildRequest(`/api/jobs/${JOB}/studio/preview`, {
        method: "POST",
        userId: OWNER,
        body: { text: "x".repeat(9000), voiceId: "drew" },
      }),
      routeParams({ id: JOB })
    );
    expect(tooLong.status).toBe(400);
  });

  it("accepts a spoken-only pronunciation preview and 422s an unknown voice", async () => {
    await seedOwner("premium");
    await seedBook();
    const spoken = await POST(
      await buildRequest(`/api/jobs/${JOB}/studio/preview`, {
        method: "POST",
        userId: OWNER,
        body: { spoken: "Shiv-awn", voiceId: "drew" },
      }),
      routeParams({ id: JOB })
    );
    expect(spoken.status).toBe(200);
    expect(drewTtsProvider.synthesize).toHaveBeenCalled();
    const heard = vi.mocked(drewTtsProvider.synthesize).mock.calls.at(-1)?.[0]?.text ?? "";
    expect(heard).toContain("Shiv-awn");

    const missing = await POST(
      await buildRequest(`/api/jobs/${JOB}/studio/preview`, {
        method: "POST",
        userId: OWNER,
        body: { spoken: "Shiv-awn", voiceId: "not-a-voice" },
      }),
      routeParams({ id: JOB })
    );
    expect(missing.status).toBe(422);
    expect((await missing.json()).error).toMatch(/voice/i);
  });

  it("accepts a session cookie POST with no CSRF header and auditions Drew", async () => {
    await seedOwner("premium");
    await seedBook();
    const ok = await POST(
      await buildRequest(`/api/jobs/${JOB}/studio/preview`, {
        method: "POST",
        userId: OWNER,
        body: { sectionIndex: 0, voiceId: "drew" },
      }),
      routeParams({ id: JOB })
    );
    expect(ok.status).toBe(200);
    expect(drewTtsProvider.synthesize).toHaveBeenCalledWith(
      expect.objectContaining({ audition: true, catalogVoiceId: "drew" })
    );
  });

  it("returns a structured error when Drew synthesis fails", async () => {
    await seedOwner("premium");
    await seedBook();
    vi.mocked(drewTtsProvider.synthesize).mockRejectedValueOnce(
      new Error("Drew endpoint runtime was onnx, not torch. The audio was not stored.")
    );
    const failed = await POST(
      await buildRequest(`/api/jobs/${JOB}/studio/preview`, {
        method: "POST",
        userId: OWNER,
        body: { sectionIndex: 0, voiceId: "drew" },
      }),
      routeParams({ id: JOB })
    );
    expect(failed.status).toBe(502);
    const body = (await failed.json()) as { error?: string; code?: string };
    expect(body.code).toBe("STUDIO_PREVIEW_FAILED");
    expect(body.error).toBe("Could not preview that clip.");
  });

  it("auditions a cloned voice and a pronunciation phrase", async () => {
    await seedOwner("premium");
    await seedBook();
    await execute(
      `INSERT INTO cloned_voices
         (id, user_id, fish_voice_id, title, sample_storage_path, state, model, reference_transcript)
       VALUES (?, ?, ?, ?, ?, 'trained', 's2.1-pro-base', 'the sample words')`,
      ["clone-studio-1", OWNER, "clone-ref", "Harbor clone", "clones/saved/sample.wav"]
    );
    const clone = await POST(
      await buildRequest(`/api/jobs/${JOB}/studio/preview`, {
        method: "POST",
        userId: OWNER,
        body: { spoken: "Hello from the clone.", voiceId: "clone:clone-studio-1" },
      }),
      routeParams({ id: JOB })
    );
    expect(clone.status).toBe(200);
    expect(fishTtsProvider.synthesize).toHaveBeenCalled();

    const spoken = await POST(
      await buildRequest(`/api/jobs/${JOB}/studio/preview`, {
        method: "POST",
        userId: OWNER,
        body: {
          spoken: "Shiv-awn",
          voiceId: "drew",
          pronunciation: { phrase: "Siobhan", spoken: "Shiv-awn" },
        },
      }),
      routeParams({ id: JOB })
    );
    expect(spoken.status).toBe(200);
  });
});

describe("take and music audio gates", () => {
  it("keeps take audio and the music bed behind Premium", async () => {
    await seedOwner("standard");
    await seedBook();
    await insertSectionTake({
      jobId: JOB,
      sectionIndex: 0,
      storageKey: `audiobooks/${JOB}/takes/0000/one.mp3`,
      voiceId: "drew",
    });
    await uploadFile(`audiobooks/${JOB}/takes/0000`, "one.mp3", fakeMp3(), "audio/mpeg");
    const takes = await takeAudioGet(
      await buildRequest(`/api/jobs/${JOB}/sections/0/takes/missing/audio`, { userId: OWNER }),
      routeParams({ id: JOB, index: "0", takeId: "missing" })
    );
    expect(takes.status).toBe(402);

    await writeStudioState(JOB, {
      musicStorageKey: `audiobooks/${JOB}/studio-bed.audio`,
    });
    await uploadFile(`audiobooks/${JOB}`, "studio-bed.audio", fakeMp3(), "audio/mpeg");
    const bed = await musicAudioGet(
      await buildRequest(`/api/jobs/${JOB}/studio/music/audio`, { userId: OWNER }),
      routeParams({ id: JOB })
    );
    expect(bed.status).toBe(402);
  });
});
