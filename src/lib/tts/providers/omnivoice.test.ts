import { afterEach, describe, expect, it, vi } from "vitest";
import { downloadFile } from "@/lib/storage";
import { queryOne } from "@/lib/turso";
import { usesModalClone } from "./modal-clone";
import { omnivoiceFallbackPin } from "./omnivoice-config";
import { synthesizeOmniVoice } from "./omnivoice";

vi.mock("@/lib/turso", () => ({
  queryOne: vi.fn(),
  execute: vi.fn(async () => ({ rowsAffected: 1 })),
}));
vi.mock("@/lib/storage", () => ({ downloadFile: vi.fn() }));
vi.mock("@/lib/turso/jobs", () => ({ logUsage: vi.fn(async () => undefined) }));

const HOST = "https://acme--echomancer-omnivoice-synthesize-batch.modal.run";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("OmniVoice is the default clone engine", () => {
  it("does not treat an unset provider as S2 once OmniVoice is configured", () => {
    vi.stubEnv("CLONE_TTS_PROVIDER", "");
    vi.stubEnv("MODAL_S2_TTS_URL", "https://acme--echomancer-s2-clone-synthesize-batch.modal.run");
    vi.stubEnv("OMNIVOICE_TTS_URL", HOST);
    vi.stubEnv("OMNIVOICE_TOKEN", "token");
    expect(usesModalClone("clone:abc")).toBe(false);
    vi.stubEnv("CLONE_TTS_PROVIDER", "modal");
    expect(usesModalClone("clone:abc")).toBe(true);
  });

  it("falls back to S2, then Fish, then nothing", () => {
    expect(
      omnivoiceFallbackPin({
        MODAL_S2_TTS_URL: "https://acme--s2.modal.run",
        FISH_API_KEY: "k",
      } as NodeJS.ProcessEnv)
    ).toBe("modal");
    expect(
      omnivoiceFallbackPin({ FISH_API_KEY: "k" } as NodeJS.ProcessEnv)
    ).toBe("fish");
    expect(omnivoiceFallbackPin({} as NodeJS.ProcessEnv)).toBeNull();
  });

  it("posts the reference, the transcript, and the section text", async () => {
    vi.stubEnv("OMNIVOICE_TTS_URL", HOST);
    vi.stubEnv("OMNIVOICE_TOKEN", "token");
    vi.mocked(queryOne).mockResolvedValue({
      sample_storage_path: "clones/saved/sample.wav",
      reference_transcript: "the spoken text of the sample",
      user_id: "user_a",
    });
    vi.mocked(downloadFile).mockResolvedValue(Buffer.from("reference-bytes"));
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          recipe: "omnivoice-fp16-step16-raw",
          items: [
            {
              key: "0",
              audio_b64: Buffer.concat([
                Buffer.from("ID3"),
                Buffer.alloc(32, 1),
              ]).toString("base64"),
              duration_s: 1.5,
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await synthesizeOmniVoice({
      text: "A short sentence.",
      voiceId: "private-fish-id",
      catalogVoiceId: "clone:saved-id",
      sectionIndex: 0,
    });

    expect(result.contentType).toBe("audio/mpeg");
    expect(result.durationHintSeconds).toBe(1.5);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe(HOST);
    expect((init!.headers as Record<string, string>)["x-echomancer-token"]).toBe("token");
    const body = JSON.parse(String(init!.body));
    expect(body.reference_transcript).toBe("the spoken text of the sample");
    expect(body.reference_audio_base64).toBe(
      Buffer.from("reference-bytes").toString("base64")
    );
    expect(body.items).toEqual([{ key: "0", text: "A short sentence." }]);
    expect(body.preprocess_prompt).toBe(false);
    expect(body.num_step).toBe(16);
  });
});
