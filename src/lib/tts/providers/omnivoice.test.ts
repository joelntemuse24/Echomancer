import { afterEach, describe, expect, it, vi } from "vitest";
import { downloadFile } from "@/lib/storage";
import { execute, queryOne } from "@/lib/turso";
import { logUsage } from "@/lib/turso/jobs";
import { flushDeferredWrites } from "@/lib/async-write";
import { startFishHttpStream } from "./fish";
import { resolveCloneProviderPin } from "@/lib/tts/clone-provider-pin";
import {
  adaptiveOmniVoiceBatchRows,
  omnivoiceBatchRows,
  omnivoiceMissLimit,
  omnivoiceTimeoutHoldSec,
  omnivoiceTimeoutMs,
} from "./omnivoice-config";
import * as omniSilence from "@/lib/tts/omnivoice-silence";
import {
  OmniVoiceProviderError,
  setOmniVoiceCallCancellerForTests,
  synthesizeOmniVoice,
  synthesizeOmniVoiceBatch,
} from "./omnivoice";

vi.mock("@/lib/turso", () => ({
  queryOne: vi.fn(),
  execute: vi.fn(async () => ({ rowsAffected: 1 })),
}));
vi.mock("@/lib/storage", () => ({
  downloadFile: vi.fn(),
  // A sample is now cut by the reference picker, so the cut is uploaded even
  // for one that used to be sent whole.
  uploadFile: vi.fn(async (directory: string, filename: string) => ({
    path: `${directory}/${filename}`,
    size: 1,
  })),
}));
vi.mock("@/lib/turso/jobs", () => ({ logUsage: vi.fn(async () => undefined) }));

const HOST = "https://acme--echomancer-omnivoice-synthesize-batch.modal.run";

afterEach(async () => {
  await flushDeferredWrites();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("OmniVoice is the default clone engine", () => {
  it("selects OmniVoice for a new book once that endpoint is configured", () => {
    vi.stubEnv("CLONE_TTS_PROVIDER", "");
    vi.stubEnv("OMNIVOICE_TTS_URL", HOST);
    vi.stubEnv("OMNIVOICE_TOKEN", "token");
    expect(resolveCloneProviderPin({ env: process.env })).toBe("omnivoice");
    vi.stubEnv("CLONE_TTS_PROVIDER", "modal");
    expect(resolveCloneProviderPin({ env: process.env })).toBe("omnivoice");
    vi.stubEnv("CLONE_TTS_PROVIDER", "fish");
    expect(resolveCloneProviderPin({ env: process.env })).toBe("fish");
  });

  it("sends six sections per later call and keeps the opening sections alone", () => {
    // The opening dispatches are the sections the listener is waiting on,
    // whatever their index. When section 0 is already stored, the next
    // tick's opening call is section 1 (`job 252d55ad`).
    expect(omnivoiceMissLimit(true)).toBe(1);
    // Every later dispatch renders the L4 page default in one generate, so
    // five sections are no longer five serial POSTs (job 252d55ad).
    expect(omnivoiceMissLimit(false)).toBe(6);
    // The page default and ceiling are config, not constants in the caller.
    expect(omnivoiceBatchRows({} as NodeJS.ProcessEnv)).toBe(6);
    expect(omnivoiceBatchRows({ OMNIVOICE_BATCH_SIZE: "99" } as NodeJS.ProcessEnv)).toBe(8);
    expect(omnivoiceBatchRows({ OMNIVOICE_BATCH_SIZE: "3" } as NodeJS.ProcessEnv)).toBe(3);
  });

  it("sizes later calls by buffered audio, keeping the opening alone", () => {
    const rows = (opts: Parameters<typeof adaptiveOmniVoiceBatchRows>[0]) =>
      adaptiveOmniVoiceBatchRows(opts);

    // The opening dispatches render the section the listener is waiting on
    // alone, whatever the buffer or the measured speed.
    expect(rows({ opening: true, bufferedAheadSec: 600, measuredSecPerSection: 0.1 })).toBe(1);
    expect(rows({ opening: true, bufferedAheadSec: 600, measuredSecPerSection: null })).toBe(1);

    // Nothing measured yet in this chain: an unmeasured render speed
    // widens nothing, and a non-positive measurement is not a measurement.
    expect(rows({ opening: false, bufferedAheadSec: 600, measuredSecPerSection: null })).toBe(1);
    expect(rows({ opening: false, bufferedAheadSec: 600, measuredSecPerSection: 0 })).toBe(1);
    expect(rows({ opening: false, bufferedAheadSec: 600, measuredSecPerSection: -3 })).toBe(1);
    expect(
      rows({ opening: false, bufferedAheadSec: 600, measuredSecPerSection: Number.NaN })
    ).toBe(1);

    // No buffer ahead of the playhead: one row, so whatever is missing
    // lands as soon as its own render finishes.
    expect(rows({ opening: false, bufferedAheadSec: 0, measuredSecPerSection: 10 })).toBe(1);
    expect(rows({ opening: false, bufferedAheadSec: -12, measuredSecPerSection: 10 })).toBe(1);
    expect(
      rows({ opening: false, bufferedAheadSec: Number.NaN, measuredSecPerSection: 10 })
    ).toBe(1);

    // The Moby-Dick case: 48 s buffered at 10 s measured per section is two
    // rows — Math.floor(48 * 0.5 / 10) — where the fixed six-row page
    // (~60 s) would have stalled playback.
    expect(rows({ opening: false, bufferedAheadSec: 48, measuredSecPerSection: 10 })).toBe(2);
    // The 0.5 factor is a floor, not a round: 49 s still buys two rows and
    // 39.9 s buys one, while exactly 40 s buys two.
    expect(rows({ opening: false, bufferedAheadSec: 49, measuredSecPerSection: 10 })).toBe(2);
    expect(rows({ opening: false, bufferedAheadSec: 39.9, measuredSecPerSection: 10 })).toBe(1);
    expect(rows({ opening: false, bufferedAheadSec: 40, measuredSecPerSection: 10 })).toBe(2);
    // Fractional measured speeds divide the same way.
    expect(rows({ opening: false, bufferedAheadSec: 10, measuredSecPerSection: 2.5 })).toBe(2);
    // A tiny buffer never rounds down to zero rows.
    expect(rows({ opening: false, bufferedAheadSec: 1, measuredSecPerSection: 10 })).toBe(1);

    // Once the buffer is deep enough the width reaches the page default,
    // and an explicit cap binds below it.
    expect(rows({ opening: false, bufferedAheadSec: 120, measuredSecPerSection: 10 })).toBe(6);
    expect(rows({ opening: false, bufferedAheadSec: 10_000, measuredSecPerSection: 1 })).toBe(6);
    expect(
      rows({
        opening: false,
        bufferedAheadSec: 10_000,
        measuredSecPerSection: 1,
        maxBatchRows: 3,
      })
    ).toBe(3);
    expect(
      rows({
        opening: false,
        bufferedAheadSec: 10_000,
        measuredSecPerSection: 1,
        maxBatchRows: 0,
      })
    ).toBe(1);
    // The default cap follows the configured page size.
    vi.stubEnv("OMNIVOICE_BATCH_SIZE", "4");
    expect(rows({ opening: false, bufferedAheadSec: 10_000, measuredSecPerSection: 1 })).toBe(4);
  });

  it("posts the reference, the transcript, and the section text", async () => {
    vi.stubEnv("OMNIVOICE_TTS_URL", HOST);
    vi.stubEnv("OMNIVOICE_TOKEN", "token");
    vi.mocked(queryOne).mockResolvedValue({
      sample_storage_path: "clones/saved/sample.wav",
      reference_transcript: "the spoken text of the sample",
      user_id: "user_a",
      omnivoice_ref_path: "clones/saved/omnivoice-ref-v7.mp3",
      omnivoice_ref_transcript: "the spoken text of the sample",
      omnivoice_pace: 1,
      omnivoice_ref_sample_path: "clones/saved/sample.wav",
      omnivoice_ref_source_transcript: "the spoken text of the sample",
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
    expect(body).not.toHaveProperty("pause_style");
    expect(body).not.toHaveProperty("preprocess_prompt");
    expect(body.num_step).toBe(16);
    expect(body.speed).toBe(1);
    await flushDeferredWrites();
    expect(
      vi.mocked(execute).mock.calls.some((call) => {
        const params = call[1] as unknown[] | undefined;
        return String(call[0]).includes("remote_calls") && params?.includes("job-f549a711");
      })
    ).toBe(true);
  });

  it("forwards sparse pause style on the per-section path", async () => {
    vi.stubEnv("OMNIVOICE_TTS_URL", HOST);
    vi.stubEnv("OMNIVOICE_TOKEN", "token");
    vi.mocked(queryOne).mockResolvedValue({
      sample_storage_path: "clones/saved/sample.wav",
      reference_transcript: "the spoken text of the sample",
      user_id: "user_a",
      omnivoice_ref_path: "clones/saved/omnivoice-ref-v7.mp3",
      omnivoice_ref_transcript: "the spoken text of the sample",
      omnivoice_pace: 1,
      omnivoice_ref_sample_path: "clones/saved/sample.wav",
      omnivoice_ref_source_transcript: "the spoken text of the sample",
    });
    vi.mocked(downloadFile).mockResolvedValue(Buffer.from("reference-bytes"));
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () =>
      new Response(
        JSON.stringify({
          items: [
            {
              key: "1",
              audio_b64: Buffer.concat([Buffer.from("ID3"), Buffer.alloc(32, 1)]).toString(
                "base64"
              ),
              duration_s: 1.5,
              pauses_capped: true,
              premastered: true,
            },
          ],
          pauses_capped: true,
          premastered: true,
          recipe: "omnivoice-fp16-step16-trim-p15-25j0.1-t-edge55",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    await synthesizeOmniVoice({
      text: "A short sentence.",
      voiceId: "private-fish-id",
      catalogVoiceId: "clone:saved-id",
      sectionIndex: 1,
      jobId: "job-f549a711",
      pauseStyle: "sparse",
    });

    const body = JSON.parse(String(fetchMock.mock.calls[0]![1]!.body));
    expect(body.pause_style).toBe("sparse");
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
      omnivoice_ref_path: "clones/saved/omnivoice-ref-v7.mp3",
      omnivoice_ref_transcript: "the spoken text of the sample",
      omnivoice_pace: 1,
      omnivoice_ref_sample_path: "clones/saved/sample.wav",
      omnivoice_ref_source_transcript: "the spoken text of the sample",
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

    await flushDeferredWrites();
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
      omnivoice_ref_path: "clones/saved/omnivoice-ref-v7.mp3",
      omnivoice_ref_transcript: "the spoken text of the sample",
      omnivoice_pace: 1,
      omnivoice_ref_sample_path: "clones/saved/sample.wav",
      omnivoice_ref_source_transcript: "the spoken text of the sample",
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
    await flushDeferredWrites();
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

  it("skips Contabo pause-capping when the worker already capped pauses", async () => {
    vi.stubEnv("OMNIVOICE_TTS_URL", HOST);
    vi.stubEnv("OMNIVOICE_TOKEN", "token");
    const audio = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(32, 1)]);
    vi.mocked(queryOne).mockResolvedValue({
      sample_storage_path: "clones/saved/sample.wav",
      reference_transcript: "the spoken text of the sample",
      user_id: "user_a",
      omnivoice_ref_path: "clones/saved/omnivoice-ref-v7.mp3",
      omnivoice_ref_transcript: "the spoken text of the sample",
      omnivoice_pace: 1,
      omnivoice_ref_sample_path: "clones/saved/sample.wav",
      omnivoice_ref_source_transcript: "the spoken text of the sample",
    });
    vi.mocked(downloadFile).mockResolvedValue(Buffer.from("reference-bytes"));
    const cap = vi.spyOn(omniSilence, "capOmniVoicePauses");
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockImplementation(async () =>
        new Response(
          JSON.stringify({
            items: [
              {
                key: "0",
                audio_b64: audio.toString("base64"),
                duration_s: 1.25,
                duration_ms: 1250,
                pauses_capped: true,
                premastered: true,
              },
            ],
            pauses_capped: true,
            premastered: true,
            recipe: "omnivoice-fp16-step16-trim-p15-25j0.1-t-edge55",
            edge_trim: "edge55",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
    );

    const batch = await synthesizeOmniVoiceBatch({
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
    expect(cap).not.toHaveBeenCalled();
    expect(batch.items[0]).toMatchObject({
      pausesCapped: true,
      premastered: true,
      durationSeconds: 1.25,
      cacheable: true,
    });

    const taken = await synthesizeOmniVoice({
      text: "One.",
      voiceId: "private-fish-id",
      catalogVoiceId: "clone:saved-id",
      sectionIndex: 0,
    });
    expect(taken.mastered?.equals(audio)).toBe(true);
  });

  it("still pause-caps a take from a worker that omits the delivery flags", async () => {
    vi.stubEnv("OMNIVOICE_TTS_URL", HOST);
    vi.stubEnv("OMNIVOICE_TOKEN", "token");
    const audio = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(32, 1)]);
    const capped = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(24, 2)]);
    const cap = vi
      .spyOn(omniSilence, "capOmniVoicePauses")
      .mockResolvedValue({ audio: capped, durationSec: 0.9 });
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            items: [{ key: "0", audio_b64: audio.toString("base64"), duration_s: 1.5 }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
    );

    const batch = await synthesizeOmniVoiceBatch({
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
    expect(cap).toHaveBeenCalledTimes(1);
    expect(batch.items[0]?.audio.equals(capped)).toBe(true);
    expect(batch.items[0]?.pausesCapped).toBe(false);
    expect(batch.items[0]?.premastered).toBe(false);
    expect(batch.items[0]?.cacheable).toBe(true);
  });

  it("refuses a pause-capped take whose recipe does not name the edge trim", async () => {
    vi.stubEnv("OMNIVOICE_TTS_URL", HOST);
    vi.stubEnv("OMNIVOICE_TOKEN", "token");
    const audio = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(32, 1)]);
    const cap = vi.spyOn(omniSilence, "capOmniVoicePauses");
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            recipe: "omnivoice-fp16-step16-trim-p15-25j0.1-t",
            items: [
              {
                key: "0",
                audio_b64: audio.toString("base64"),
                duration_s: 1.25,
                pauses_capped: true,
                premastered: true,
              },
            ],
            pauses_capped: true,
            premastered: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
    );

    await expect(
      synthesizeOmniVoiceBatch({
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
      })
    ).rejects.toThrow(
      "OmniVoice endpoint recipe was omnivoice-fp16-step16-trim-p15-25j0.1-t, not omnivoice-fp16-step16-trim-p15-25j0.1-t-edge55. The audio was not stored."
    );
    expect(cap).not.toHaveBeenCalled();
  });

  it("posts OmniVoice once and does not continue on Fish", async () => {
    vi.stubEnv("OMNIVOICE_TTS_URL", HOST);
    vi.stubEnv("OMNIVOICE_TOKEN", "token");
    vi.stubEnv("FISH_API_KEY", "test-fish");
    vi.mocked(queryOne).mockResolvedValue({
      sample_storage_path: "clones/saved/sample.wav",
      reference_transcript: "the spoken text of the sample",
      user_id: "user_a",
      omnivoice_ref_path: "clones/saved/omnivoice-ref-v7.mp3",
      omnivoice_ref_transcript: "the spoken text of the sample",
      omnivoice_pace: 1,
      omnivoice_ref_sample_path: "clones/saved/sample.wav",
      omnivoice_ref_source_transcript: "the spoken text of the sample",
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
    ).rejects.toThrow(OmniVoiceProviderError);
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
      omnivoice_ref_path: "clones/saved/omnivoice-ref-v7.mp3",
      omnivoice_ref_transcript: "the spoken text of the sample",
      omnivoice_pace: 1,
      omnivoice_ref_sample_path: "clones/saved/sample.wav",
      omnivoice_ref_source_transcript: "the spoken text of the sample",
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

  it("returns before the remote-call row lands, and settle uses the same id", async () => {
    vi.stubEnv("OMNIVOICE_TTS_URL", HOST);
    vi.stubEnv("OMNIVOICE_TOKEN", "token");
    vi.mocked(queryOne).mockResolvedValue({
      sample_storage_path: "clones/saved/sample.wav",
      reference_transcript: "the spoken text of the sample",
      user_id: "user_a",
      omnivoice_ref_path: "clones/saved/omnivoice-ref-v7.mp3",
      omnivoice_ref_transcript: "the spoken text of the sample",
      omnivoice_pace: 1,
      omnivoice_ref_sample_path: "clones/saved/sample.wav",
      omnivoice_ref_source_transcript: "the spoken text of the sample",
    });
    vi.mocked(downloadFile).mockResolvedValue(Buffer.from("reference-bytes"));
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(execute).mockImplementation(async (sql: unknown) => {
      const text = String(sql);
      if (text.includes("INSERT INTO remote_calls") || text.includes("UPDATE remote_calls")) {
        await held;
      }
      return { rowsAffected: 1 };
    });
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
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
      )
    );

    const pending = synthesizeOmniVoice({
      text: "A short sentence.",
      voiceId: "private-fish-id",
      catalogVoiceId: "clone:saved-id",
      sectionIndex: 0,
      jobId: "job-pair",
    });
    const result = await pending;
    expect(result.contentType).toBe("audio/mpeg");
    release?.();
    await flushDeferredWrites();
    const inserts = vi
      .mocked(execute)
      .mock.calls.filter((call) => String(call[0]).includes("INSERT INTO remote_calls"));
    const updates = vi
      .mocked(execute)
      .mock.calls.filter((call) => String(call[0]).includes("UPDATE remote_calls"));
    expect(inserts).toHaveLength(1);
    expect(updates).toHaveLength(1);
    expect(updates[0]?.[1]?.at(-1)).toBe(inserts[0]?.[1]?.[0]);
  });

  it("logs a failed telemetry write instead of rejecting the synth", async () => {
    vi.stubEnv("OMNIVOICE_TTS_URL", HOST);
    vi.stubEnv("OMNIVOICE_TOKEN", "token");
    vi.mocked(queryOne).mockResolvedValue({
      sample_storage_path: "clones/saved/sample.wav",
      reference_transcript: "the spoken text of the sample",
      user_id: "user_a",
      omnivoice_ref_path: "clones/saved/omnivoice-ref-v7.mp3",
      omnivoice_ref_transcript: "the spoken text of the sample",
      omnivoice_pace: 1,
      omnivoice_ref_sample_path: "clones/saved/sample.wav",
      omnivoice_ref_source_transcript: "the spoken text of the sample",
    });
    vi.mocked(downloadFile).mockResolvedValue(Buffer.from("reference-bytes"));
    vi.mocked(execute).mockImplementation(async (sql: unknown) => {
      const text = String(sql);
      if (text.includes("INSERT INTO remote_calls") || text.includes("UPDATE remote_calls")) {
        throw new Error("remote_calls unavailable");
      }
      return { rowsAffected: 1 };
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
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
      )
    );
    const result = await synthesizeOmniVoice({
      text: "A short sentence.",
      voiceId: "private-fish-id",
      catalogVoiceId: "clone:saved-id",
      sectionIndex: 0,
      jobId: "job-telemetry",
    });
    expect(result.contentType).toBe("audio/mpeg");
    await flushDeferredWrites();
    expect(warn.mock.calls.some((call) => String(call[0]).includes("[defer-write]"))).toBe(
      true
    );
    warn.mockRestore();
  });
});
