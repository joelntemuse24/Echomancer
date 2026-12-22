import { describe, expect, it } from "vitest";
import { formatSowellRequestLog, readSowellTimingHeaders } from "./sowell-timing";
import {
  defaultSowellBookLanes,
  sowellBookLanes,
  sowellCallCap,
} from "./sowell-voice";

describe("sowell lanes", () => {
  it("leaves a Modal book uncapped unless SOWELL_BOOK_LANES is set", () => {
    expect(sowellCallCap({} as NodeJS.ProcessEnv)).toBe(Number.POSITIVE_INFINITY);
    expect(sowellBookLanes({} as NodeJS.ProcessEnv)).toBe(Number.POSITIVE_INFINITY);
    expect(sowellBookLanes({ SOWELL_BOOK_LANES: "4" } as NodeJS.ProcessEnv)).toBe(4);
    expect(sowellBookLanes({ SOWELL_BOOK_LANES: "100" } as NodeJS.ProcessEnv)).toBe(100);
    expect(sowellBookLanes({ SOWELL_BOOK_LANES: "0" } as NodeJS.ProcessEnv)).toBe(1);
    expect(sowellBookLanes({ SOWELL_BOOK_LANES: "abc" } as NodeJS.ProcessEnv)).toBe(
      Number.POSITIVE_INFINITY
    );
  });

  it("does not clamp Modal lanes to a retired fleet size", () => {
    expect(
      sowellBookLanes({
        SOWELL_BOOK_LANES: "8",
        SOWELL_MAX_CONTAINERS: "3",
      } as NodeJS.ProcessEnv)
    ).toBe(8);
    expect(
      sowellBookLanes({
        SOWELL_BOOK_LANES: "100",
        SOWELL_MAX_CONTAINERS: "20",
      } as NodeJS.ProcessEnv)
    ).toBe(100);
  });

  it("leaves ONNX Modal lanes uncapped and still honours an explicit pin", () => {
    const onnx = { KOKORO_RUNTIME: "onnx" } as NodeJS.ProcessEnv;
    expect(sowellCallCap(onnx)).toBe(Number.POSITIVE_INFINITY);
    expect(defaultSowellBookLanes(onnx)).toBe(Number.POSITIVE_INFINITY);
    expect(sowellBookLanes(onnx)).toBe(Number.POSITIVE_INFINITY);
    expect(sowellBookLanes({ ...onnx, SOWELL_BOOK_LANES: "abc" })).toBe(
      Number.POSITIVE_INFINITY
    );
    expect(sowellBookLanes({ ...onnx, SOWELL_BOOK_LANES: "64" })).toBe(64);
    expect(sowellBookLanes({ ...onnx, SOWELL_BOOK_LANES: "16" })).toBe(16);
    expect(
      sowellCallCap({ KOKORO_RUNTIME: "onnx", SOWELL_MAX_CONTAINERS: "12" } as NodeJS.ProcessEnv)
    ).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("sowell request log", () => {
  it("keeps ids and timings and drops the spoken text", () => {
    const headers = new Headers({
      "x-sowell-infer-ms": "12000",
      "x-sowell-load-ms": "3400",
      "x-sowell-first-audio-ms": "7900",
      "x-sowell-audio-ms": "38125",
      "x-sowell-init": "1",
    });
    const line = formatSowellRequestLog({
      jobId: "949891ec-24a2-4ff1-97d9-db5a933af69a",
      section: 0,
      attempt: 0,
      chars: 739,
      status: 200,
      headerMs: 41000,
      bodyMs: 800,
      bytes: 1_830_044,
      ...readSowellTimingHeaders(headers),
    });
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      event: "sowell_request",
      jobId: "949891ec-24a2-4ff1-97d9-db5a933af69a",
      section: 0,
      chars: 739,
      headerMs: 41000,
      bodyMs: 800,
      inferMs: 12000,
      loadMs: 3400,
      init: 1,
    });
    expect(line).not.toMatch(/harbor|Bearer|modal\.run/i);
  });
});
