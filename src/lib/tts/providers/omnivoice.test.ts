import { afterEach, describe, expect, it, vi } from "vitest";
import { downloadFile } from "@/lib/storage";
import { execute, queryOne } from "@/lib/turso";
import { logUsage } from "@/lib/turso/jobs";
import { startFishHttpStream } from "./fish";
import { usesModalClone } from "./modal-clone";
import {
  omnivoiceBatchItems,
  omnivoiceFollowupBatch,
  omnivoiceMissLimit,
  omnivoiceFallbackPin,
  omnivoiceTimeoutHoldSec,
  omnivoiceTimeoutMs,
} from "./omnivoice-config";
import {
  abortOmniVoiceFetches,
  setOmniVoiceCallCancellerForTests,
  synthesizeOmniVoice,
  synthesizeOmniVoiceBatch,
} from "./omnivoice";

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

  it("sends six sections per call and stops at eight on an L4", () => {
    expect(omnivoiceBatchItems({} as NodeJS.ProcessEnv)).toBe(6);
    expect(omnivoiceBatchItems({ OMNIVOICE_BATCH_SIZE: "99" } as NodeJS.ProcessEnv)).toBe(8);
    expect(omnivoiceBatchItems({ OMNIVOICE_BATCH_SIZE: "1" } as NodeJS.ProcessEnv)).toBe(1);
    expect(omnivoiceFollowupBatch({} as NodeJS.ProcessEnv)).toBe(1);
    expect(omnivoiceFollowupBatch({ OMNIVOICE_FOLLOWUP_BATCH: "99" } as NodeJS.ProcessEnv)).toBe(8);
    expect(omnivoiceMissLimit(0)).toBe(1);
    expect(omnivoiceMissLimit(1, { OMNIVOICE_FOLLOWUP_BATCH: "1" } as NodeJS.ProcessEnv)).toBe(1);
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
      jobId: "job-f549a711",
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
    expect(body.speed).toBe(1);
    expect(
      vi.mocked(execute).mock.calls.some((call) => {
        const params = call[1] as unknown[] | undefined;
        return String(call[0]).includes("remote_calls") && params?.includes("job-f549a711");
      })
    ).toBe(true);
  });

  describe("binary opening transport", () => {
    const audio = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(32, 1)]);
    const opening = {
      jobId: "book-binary",
      catalogVoiceId: "clone:saved-id",
      voiceId: "private-fish-id",
      items: [{ key: "0", text: "One." }],
      seed: 1,
      reference: {
        userId: "user_a",
        catalogVoiceId: "clone:saved-id",
        audio: Buffer.from("reference-bytes"),
        transcript: "sample",
      },
    };
    const headers = {
      "Content-Type": "audio/mpeg",
      "x-omnivoice-duration-s": "1.5",
      "x-omnivoice-recipe": "omnivoice-fp16-step16-raw",
      "x-modal-function-call-id": "fc-opening",
    };

    it.each(["binary", "legacy"])("consumes %s audio in one request", async (format) => {
      vi.stubEnv("OMNIVOICE_OPENING_BINARY", "1");
      vi.stubEnv("OMNIVOICE_TTS_URL", HOST);
      vi.stubEnv("OMNIVOICE_TOKEN", "token");
      const response = format === "binary"
        ? new Response(Uint8Array.from(audio), { headers })
        : Response.json({ recipe: headers["x-omnivoice-recipe"], items: [
            { key: "0", audio_b64: audio.toString("base64"), duration_s: 1.5 },
          ] });
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response);
      vi.stubGlobal("fetch", fetchMock);
      const onResponse = vi.fn();

      expect(await synthesizeOmniVoiceBatch({ ...opening, onResponse })).toEqual({
        items: [{ key: "0", audio, durationSeconds: 1.5 }],
        recipe: headers["x-omnivoice-recipe"],
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({
        Authorization: "Bearer token",
        "x-omnivoice-response": "opening-mp3-v1",
      });
      expect(onResponse).toHaveBeenCalledExactlyOnceWith(200, [0]);
      expect(logUsage).toHaveBeenCalledOnce();
    });

    it.each([
      { flag: "0", keys: ["0"] },
      { flag: "1", keys: ["1"] },
      { flag: "1", keys: ["0", "1"] },
    ])("keeps JSON with flag $flag and sections $keys", async ({ flag, keys }) => {
      vi.stubEnv("OMNIVOICE_OPENING_BINARY", flag);
      vi.stubEnv("OMNIVOICE_TTS_URL", HOST);
      const items = keys.map((key) => ({ key, text: "One." }));
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
        items: keys.map((key) => ({ key, audio_b64: audio.toString("base64"), duration_s: 1.5 })),
      }));
      vi.stubGlobal("fetch", fetchMock);

      const result = await synthesizeOmniVoiceBatch({ ...opening, items });
      expect(result.items.map((row) => row.key)).toEqual(keys);
      expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).has("x-omnivoice-response")).toBe(false);
    });

    it("rejects a malformed opening response without repeating the POST", async () => {
      vi.stubEnv("OMNIVOICE_OPENING_BINARY", "1");
      vi.stubEnv("OMNIVOICE_TTS_URL", HOST);
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response("not audio", { headers }));
      vi.stubGlobal("fetch", fetchMock);
      const onResponse = vi.fn();

      await expect(synthesizeOmniVoiceBatch({ ...opening, onResponse })).rejects.toThrow("invalid opening MP3");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(onResponse).not.toHaveBeenCalled();
      expect(logUsage).not.toHaveBeenCalled();
    });

    it("keeps tracking cancellation until the binary body has arrived", async () => {
      vi.stubEnv("OMNIVOICE_OPENING_BINARY", "1");
      vi.stubEnv("OMNIVOICE_TTS_URL", HOST);
      const onResponse = vi.fn();
      let reading!: () => void;
      const bodyStarted = new Promise<void>((resolve) => { reading = resolve; });
      const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
        const reply = new Response(null, { headers });
        vi.spyOn(reply, "arrayBuffer").mockImplementation(() => new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
          reading();
        }));
        return reply;
      });
      vi.stubGlobal("fetch", fetchMock);
      const result = synthesizeOmniVoiceBatch({ ...opening, onResponse });
      const settled = expect(result).rejects.toThrow("OmniVoice call was stopped");
      // Also announce unexpected early rejection so a missing binary branch fails promptly.
      await Promise.race([bodyStarted, result.catch(() => undefined)]);
      abortOmniVoiceFetches(opening.jobId);
      await settled;
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(onResponse).not.toHaveBeenCalled();
      expect(logUsage).not.toHaveBeenCalled();
    });
  });

  it("sends a caller speed with the reference it was given", async () => {
    vi.stubEnv("OMNIVOICE_TTS_URL", HOST);
    vi.stubEnv("OMNIVOICE_TOKEN", "token");
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          items: [
            {
              key: "0",
              audio_b64: Buffer.concat([Buffer.from("ID3"), Buffer.alloc(32, 1)]).toString(
                "base64"
              ),
              duration_s: 1,
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    vi.stubGlobal("fetch", fetchMock);
    await synthesizeOmniVoiceBatch({
      catalogVoiceId: "clone:saved-id",
      voiceId: "private-fish-id",
      items: [{ key: "0", text: "One." }],
      seed: 1,
      speed: 0.85,
      reference: {
        userId: "user_a",
        catalogVoiceId: "clone:saved-id",
        audio: Buffer.from("reference-bytes"),
        transcript: "sample",
      },
    });
    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]!.body));
    expect(body.speed).toBe(0.85);
    expect(body.reference_transcript).toBe("sample");
    expect(vi.mocked(queryOne)).not.toHaveBeenCalled();
  });

  it("bills only the rows that came back", async () => {
    vi.stubEnv("OMNIVOICE_TTS_URL", HOST);
    vi.stubEnv("OMNIVOICE_TOKEN", "token");
    vi.mocked(queryOne).mockResolvedValue({
      sample_storage_path: "clones/saved/sample.wav",
      reference_transcript: "the spoken text of the sample",
      user_id: "user_a",
    });
    vi.mocked(downloadFile).mockResolvedValue(Buffer.from("reference-bytes"));
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            items: [
              {
                key: "0",
                audio_b64: Buffer.concat([
                  Buffer.from("ID3"),
                  Buffer.alloc(32, 1),
                ]).toString("base64"),
                duration_s: 1,
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
    );

    await synthesizeOmniVoiceBatch({
      catalogVoiceId: "clone:saved-id",
      voiceId: "private-fish-id",
      items: [
        { key: "0", text: "One." },
        { key: "1", text: "Two is longer." },
      ],
      seed: 1,
    });

    expect(vi.mocked(logUsage)).toHaveBeenCalledWith(
      expect.objectContaining({ action: "omnivoice_clone", charsProcessed: 4 })
    );
  });

  it("starts the next call after the body is read, and not when the call fails", async () => {
    vi.stubEnv("OMNIVOICE_TTS_URL", HOST);
    vi.stubEnv("OMNIVOICE_TOKEN", "token");
    vi.mocked(queryOne).mockResolvedValue({
      sample_storage_path: "clones/saved/sample.wav",
      reference_transcript: "the spoken text of the sample",
      user_id: "user_a",
    });
    vi.mocked(downloadFile).mockResolvedValue(Buffer.from("reference-bytes"));
    const audio = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(32, 1)]).toString("base64");
    const body = JSON.stringify({
      items: [{ key: "0", audio_b64: audio, duration_s: 1 }],
    });
    let releaseBody: (() => void) | undefined;
    const stream = new ReadableStream({
      async pull(controller) {
        await new Promise<void>((resolve) => {
          releaseBody = resolve;
        });
        controller.enqueue(new TextEncoder().encode(body));
        controller.close();
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        new Response(stream, { status: 200, headers: { "Content-Type": "application/json" } })
      )
    );
    let hooked = false;
    const pending = synthesizeOmniVoiceBatch({
      catalogVoiceId: "clone:saved-id",
      voiceId: "private-fish-id",
      items: [{ key: "0", text: "One." }],
      seed: 1,
      onResponse: () => {
        hooked = true;
      },
    });
    for (let i = 0; i < 50 && !releaseBody; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(hooked).toBe(false);
    if (!releaseBody) throw new Error("body was not read");
    releaseBody();
    await pending;
    expect(hooked).toBe(true);

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        new Response(JSON.stringify({ error: "boom" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        })
      )
    );
    hooked = false;
    await expect(
      synthesizeOmniVoiceBatch({
        catalogVoiceId: "clone:saved-id",
        voiceId: "private-fish-id",
        items: [{ key: "0", text: "One." }],
        seed: 1,
        onResponse: () => {
          hooked = true;
        },
      })
    ).rejects.toThrow(/boom/);
    expect(hooked).toBe(false);
  });

  it("records the attempt and a gateway retry without a GPU charge", async () => {
    vi.stubEnv("OMNIVOICE_TTS_URL", HOST);
    vi.stubEnv("OMNIVOICE_TOKEN", "token");
    const audio = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(32, 1)]).toString("base64");
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockImplementation(async () => {
        calls += 1;
        if (calls === 1) return new Response("busy", { status: 503 });
        return new Response(
          JSON.stringify({ items: [{ key: "0", audio_b64: audio, duration_s: 1 }] }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "x-modal-function-call-id": "fc-real",
            },
          }
        );
      })
    );
    await synthesizeOmniVoiceBatch({
      jobId: "book-1",
      catalogVoiceId: "clone:saved-id",
      voiceId: "private-fish-id",
      items: [{ key: "0", text: "One." }],
      seed: 1,
      reference: {
        userId: "user_a",
        catalogVoiceId: "clone:saved-id",
        audio: Buffer.from("reference-bytes"),
        transcript: "sample",
      },
    });
    const inserts = vi
      .mocked(execute)
      .mock.calls.filter((call) => String(call[0]).includes("INSERT INTO remote_calls"));
    const updates = vi
      .mocked(execute)
      .mock.calls.filter((call) => String(call[0]).includes("UPDATE remote_calls"));
    expect(inserts.map((call) => call[1]?.[12])).toEqual(["started", "started"]);
    expect(updates.map((call) => call[1]?.[1])).toEqual(["failure", "success"]);
    expect(updates[1]?.[1]?.[4]).toBe("fc-real");
    expect(inserts.map((call) => call[1]?.[12])).not.toContain("success");
    for (const call of inserts) {
      expect(call[1]?.[3]).toBe("omnivoice");
      expect(call[1]?.[13]).toBeNull();
    }
    expect(updates[1]?.[1]?.[0]).toBeGreaterThan(inserts[1]?.[1]?.[10] as number);
  });

  it("posts OmniVoice once when live listen falls through", async () => {
    vi.stubEnv("OMNIVOICE_TTS_URL", HOST);
    vi.stubEnv("OMNIVOICE_TOKEN", "token");
    vi.stubEnv("MODAL_S2_TTS_URL", "");
    vi.mocked(queryOne).mockResolvedValue({
      sample_storage_path: "clones/saved/sample.wav",
      reference_transcript: "the spoken text of the sample",
      user_id: "user_a",
    });
    vi.mocked(downloadFile).mockResolvedValue(Buffer.from("reference-bytes"));
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ error: "boom" }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      startFishHttpStream({
        text: "A short sentence.",
        voiceId: "private-fish-id",
        catalogVoiceId: "clone:saved-id",
      })
    ).rejects.toThrow(/FISH_API_KEY/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(omnivoiceTimeoutMs({ OMNIVOICE_TIMEOUT_MS: "420000" } as NodeJS.ProcessEnv)).toBe(
      600_000
    );
    expect(omnivoiceTimeoutHoldSec({ OMNIVOICE_TIMEOUT_MS: "420000" } as NodeJS.ProcessEnv)).toBe(
      45
    );
  });

  it("cancels a known call when the client times out", async () => {
    vi.stubEnv("OMNIVOICE_TTS_URL", HOST);
    vi.stubEnv("OMNIVOICE_TOKEN", "token");
    vi.mocked(queryOne).mockResolvedValue({
      sample_storage_path: "clones/saved/sample.wav",
      reference_transcript: "the spoken text of the sample",
      user_id: "user_a",
    });
    vi.mocked(downloadFile).mockResolvedValue(Buffer.from("reference-bytes"));
    const seen: Array<string | undefined> = [];
    setOmniVoiceCallCancellerForTests((callId) => {
      seen.push(callId);
    });
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockImplementation(async () => {
        const err = new Error("The operation was aborted due to timeout");
        err.name = "TimeoutError";
        throw err;
      })
    );
    await expect(
      synthesizeOmniVoice({
        text: "A short sentence.",
        voiceId: "private-fish-id",
        catalogVoiceId: "clone:saved-id",
        sectionIndex: 0,
      })
    ).rejects.toThrow(/timed out|aborted/i);
    expect(seen).toEqual([undefined]);
    setOmniVoiceCallCancellerForTests(null);
  });
});
