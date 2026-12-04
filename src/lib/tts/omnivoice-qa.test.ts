import { afterEach, describe, expect, it, vi } from "vitest";

import { omnivoiceSpokenSection } from "@/lib/tts/narration-script";
import {
  enqueueOmniVoiceSectionQa,
  omnivoiceQaDepth,
  omnivoiceQaIdle,
  omnivoiceSectionReplaceable,
  resetOmniVoiceQaForTests,
  type OmniVoiceQaJob,
} from "@/lib/tts/omnivoice-qa";

const WORDS = Array.from({ length: 80 }, (_, i) => `w${i}`);
const SOURCE = WORDS.join(" ");

function job(over: Partial<OmniVoiceQaJob> & Pick<OmniVoiceQaJob, "index">): OmniVoiceQaJob {
  return {
    jobId: "job-qa",
    sourceText: SOURCE,
    audio: Buffer.from("audio"),
    ...over,
  };
}

afterEach(() => {
  resetOmniVoiceQaForTests();
  vi.restoreAllMocks();
  delete process.env.FISH_S2_PERFORMANCE;
});

describe("omnivoiceSpokenSection", () => {
  it("expands the frozen line and never adds a fish tag", () => {
    process.env.FISH_S2_PERFORMANCE = "1";
    const spoken = omnivoiceSpokenSection("Dr. King had 3 books, etc.");
    expect(spoken).toBe("Doctor King had three books, et cetera");
    expect(spoken).not.toMatch(/\[/);
  });
});

describe("omnivoiceSectionReplaceable", () => {
  const durations = [30, 40, 50];

  it("replaces a section the listener has not reached", () => {
    expect(
      omnivoiceSectionReplaceable({
        index: 2,
        sectionIndex: 0,
        positionSeconds: 4,
        durations,
      })
    ).toBe(true);
    expect(
      omnivoiceSectionReplaceable({
        index: 2,
        sectionIndex: null,
        positionSeconds: 20,
        durations,
      })
    ).toBe(true);
    expect(
      omnivoiceSectionReplaceable({
        index: 1,
        sectionIndex: null,
        positionSeconds: null,
        durations,
      })
    ).toBe(true);
  });

  it("keeps a section the listener is on or past", () => {
    expect(
      omnivoiceSectionReplaceable({
        index: 1,
        sectionIndex: 1,
        positionSeconds: 4,
        durations,
      })
    ).toBe(false);
    expect(
      omnivoiceSectionReplaceable({
        index: 1,
        sectionIndex: null,
        positionSeconds: 70,
        durations,
      })
    ).toBe(false);
  });
});

describe("enqueueOmniVoiceSectionQa", () => {
  it("keeps the caller off the whisper wait for several books", async () => {
    const env = { OMNIVOICE_QA_CONCURRENCY: "2" } as NodeJS.ProcessEnv;
    const burns: number[] = [];
    const transcribe = async () => {
      await new Promise((resolve) => setImmediate(resolve));
      const start = process.cpuUsage();
      const until = Date.now() + 8;
      while (Date.now() < until) Math.sqrt(Math.random());
      const spent = process.cpuUsage(start);
      burns.push(spent.user + spent.system);
      return SOURCE;
    };
    const wallStart = Date.now();
    const cpuStart = process.cpuUsage();
    const posts: string[] = [];
    for (let book = 0; book < 8; book++) {
      posts.push(
        enqueueOmniVoiceSectionQa(
          job({
            jobId: `book-${book}`,
            index: 0,
            sourceText: SOURCE,
            transcribe,
          }),
          env
        )
      );
    }
    const loopCpu = process.cpuUsage(cpuStart);
    const loopMs = Date.now() - wallStart;
    const loopCpuUs = loopCpu.user + loopCpu.system;
    expect(posts.filter((status) => status === "queued").length).toBeGreaterThan(0);
    expect(loopMs).toBeLessThan(40);
    expect(loopCpuUs).toBeLessThan(20_000);
    await omnivoiceQaIdle();
    const qaCpuUs = burns.reduce((sum, n) => sum + n, 0);
    expect(burns.length).toBeGreaterThan(0);
    expect(qaCpuUs).toBeGreaterThan(loopCpuUs);
    console.log(
      `[omnivoice-qa] books=8 loopMs=${loopMs} loopCpuUs=${loopCpuUs} qaCpuUs=${qaCpuUs} queued=${posts.filter((s) => s === "queued").length} skipped=${posts.filter((s) => s === "skipped").length}`
    );
  });

  it("skips a section when the shared queue is already full", async () => {
    const env = { OMNIVOICE_QA_CONCURRENCY: "1", TTS_SECTION_QA_ENABLED: "0" } as NodeJS.ProcessEnv;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const transcribe = () => gate.then(() => SOURCE);
    try {
      expect(enqueueOmniVoiceSectionQa(job({ index: 0, transcribe }), env)).toBe("queued");
      expect(enqueueOmniVoiceSectionQa(job({ index: 1, transcribe }), env)).toBe("queued");
      expect(enqueueOmniVoiceSectionQa(job({ index: 2, transcribe }), env)).toBe("skipped");
      expect(omnivoiceQaDepth()).toEqual({ active: 1, waiting: 1 });
    } finally {
      release();
      await omnivoiceQaIdle();
    }
  });

  it("still runs when the stock QA flag is off, and stops when its own flag is off", async () => {
    const ran = vi.fn(async () => SOURCE);
    expect(
      enqueueOmniVoiceSectionQa(job({ index: 0, transcribe: ran }), {
        TTS_SECTION_QA_ENABLED: "0",
        OMNIVOICE_QA_CONCURRENCY: "1",
      } as NodeJS.ProcessEnv)
    ).toBe("queued");
    await omnivoiceQaIdle();
    expect(ran).toHaveBeenCalledOnce();

    const blocked = vi.fn(async () => SOURCE);
    expect(
      enqueueOmniVoiceSectionQa(job({ index: 1, transcribe: blocked }), {
        OMNIVOICE_SECTION_QA: "0",
      } as NodeJS.ProcessEnv)
    ).toBe("skipped");
    expect(blocked).not.toHaveBeenCalled();
  });

  it("re-renders once for a short skip and swaps when playback has not arrived", async () => {
    const skipped = WORDS.filter((_, i) => i < 10 || i >= 16).join(" ");
    const rerender = vi.fn(async () => ({ audio: Buffer.from("better"), contentType: "audio/mpeg" }));
    const replace = vi.fn(async () => undefined);
    enqueueOmniVoiceSectionQa(
      job({
        index: 3,
        transcribe: async () => skipped,
        rerender,
        replaceable: async () => true,
        replace,
      }),
      { OMNIVOICE_QA_CONCURRENCY: "1" } as NodeJS.ProcessEnv
    );
    await omnivoiceQaIdle();
    expect(rerender).toHaveBeenCalledOnce();
    expect(replace).toHaveBeenCalledOnce();
  });

  it("re-renders once for a repeated phrase under the word-error cap", async () => {
    const repeated = [...WORDS.slice(0, 10), ...WORDS.slice(10, 16), ...WORDS.slice(10)].join(" ");
    const rerender = vi.fn(async () => ({ audio: Buffer.from("better"), contentType: "audio/mpeg" }));
    enqueueOmniVoiceSectionQa(
      job({
        index: 4,
        transcribe: async () => repeated,
        rerender,
        replaceable: async () => true,
        replace: async () => undefined,
      }),
      { OMNIVOICE_QA_CONCURRENCY: "1" } as NodeJS.ProcessEnv
    );
    await omnivoiceQaIdle();
    expect(rerender).toHaveBeenCalledOnce();
  });

  it("re-renders once when word error is over 15 percent", async () => {
    const rerender = vi.fn(async () => ({ audio: Buffer.from("better"), contentType: "audio/mpeg" }));
    enqueueOmniVoiceSectionQa(
      job({
        index: 5,
        transcribe: async () => "entirely different words from the page",
        rerender,
        replaceable: async () => true,
        replace: async () => undefined,
      }),
      { OMNIVOICE_QA_CONCURRENCY: "1" } as NodeJS.ProcessEnv
    );
    await omnivoiceQaIdle();
    expect(rerender).toHaveBeenCalledOnce();
  });

  it("does not re-render a second time after the replacement", async () => {
    const rerender = vi.fn(async () => ({ audio: Buffer.from("better"), contentType: "audio/mpeg" }));
    const env = { OMNIVOICE_QA_CONCURRENCY: "1" } as NodeJS.ProcessEnv;
    const body = job({
      index: 6,
      transcribe: async () => "entirely different words from the page",
      rerender,
      replaceable: async () => true,
      replace: async () => undefined,
    });
    enqueueOmniVoiceSectionQa(body, env);
    await omnivoiceQaIdle();
    enqueueOmniVoiceSectionQa(body, env);
    await omnivoiceQaIdle();
    expect(rerender).toHaveBeenCalledOnce();
  });

  it("keeps the stored take when the listener has reached the section", async () => {
    const rerender = vi.fn(async () => ({ audio: Buffer.from("better"), contentType: "audio/mpeg" }));
    const replace = vi.fn(async () => undefined);
    enqueueOmniVoiceSectionQa(
      job({
        index: 2,
        transcribe: async () => "entirely different words from the page",
        rerender,
        replaceable: async () => false,
        replace,
      }),
      { OMNIVOICE_QA_CONCURRENCY: "1" } as NodeJS.ProcessEnv
    );
    await omnivoiceQaIdle();
    expect(rerender).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });
});
