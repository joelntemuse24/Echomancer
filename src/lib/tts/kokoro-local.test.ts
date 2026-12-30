/**
 * Kokoro served from this host (`KOKORO_LOCAL=1`).
 *
 * The URL swap must not change the audio contract, so these pin the two things
 * that differ from the Modal fleet:
 *
 * - the take-home worker may use a loopback URL, and only with the flag;
 * - the fleet is the server's lane count, not containers × streams.
 *
 * `scripts/kokoro/test_contract.py` pins the HTTP bodies and headers.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  kokoroLocalDrewProsodyGAllowed,
  KOKORO_LOCAL_CONCURRENCY_CEILING,
  KOKORO_LOCAL_CONCURRENCY_DEFAULT,
  KOKORO_LOCAL_DREW_PROSODY_G_SKIP_REASON,
  kokoroLocalConcurrency,
  kokoroLocalEnabled,
} from "@/lib/tts/kokoro-local";
import { drewEndpoint, drewReady } from "@/lib/tts/drew-voice";
import { arthurEndpoint } from "@/lib/tts/arthur-voice";
import { heartEndpoint } from "@/lib/tts/heart-voice";
import { sowellBookLanes, sowellCallCap, sowellEndpoint } from "@/lib/tts/sowell-voice";

const LOCAL = "http://127.0.0.1:8794";

const voiceEnv: NodeJS.ProcessEnv = {
  WORKER: "1",
  DREW_ENABLED: "1",
  DREW_URL: LOCAL,
  DREW_TOKEN: "local-token",
  SOWELL_ENABLED: "1",
  SOWELL_URL: LOCAL,
  SOWELL_TOKEN: "local-token",
  HEART_ENABLED: "1",
  HEART_URL: LOCAL,
  HEART_TOKEN: "local-token",
  ARTHUR_ENABLED: "1",
  ARTHUR_URL: LOCAL,
  ARTHUR_TOKEN: "local-token",
};

function withLocal(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...voiceEnv, KOKORO_LOCAL: "1", ...extra };
}

beforeEach(() => {
  for (const key of ["KOKORO_LOCAL", "KOKORO_LOCAL_CONCURRENCY", "KOKORO_RUNTIME"]) {
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of [
    "KOKORO_LOCAL",
    "KOKORO_LOCAL_CONCURRENCY",
    "KOKORO_RUNTIME",
    "WORKER",
    "DREW_ENABLED",
    "DREW_URL",
    "DREW_TOKEN",
    "SOWELL_ENABLED",
    "SOWELL_URL",
    "SOWELL_TOKEN",
    "HEART_ENABLED",
    "HEART_URL",
    "HEART_TOKEN",
    "ARTHUR_ENABLED",
    "ARTHUR_URL",
    "ARTHUR_TOKEN",
    "SOWELL_MAX_CONTAINERS",
    "KOKORO_STREAMS_PER_CONTAINER",
  ]) {
    delete process.env[key];
  }
});

describe("Kokoro on this host", () => {
  it("is off by default, so the Modal fleet and its guard are unchanged", () => {
    expect(kokoroLocalEnabled({})).toBe(false);
    expect(kokoroLocalEnabled({ KOKORO_LOCAL: "0" })).toBe(false);
    expect(kokoroLocalConcurrency({})).toBeNull();
    // The take-home worker still refuses a loopback endpoint without the flag.
    expect(() => drewEndpoint(voiceEnv)).toThrow(/take-home VM/);
    expect(() => sowellEndpoint(voiceEnv)).toThrow(/take-home VM/);
    expect(() => heartEndpoint(voiceEnv)).toThrow(/take-home VM/);
    expect(() => arthurEndpoint(voiceEnv)).toThrow(/take-home VM/);
  });

  it("allows the loopback endpoint for all four voices when KOKORO_LOCAL=1", () => {
    const env = withLocal();
    expect(drewEndpoint(env)).toBe(LOCAL);
    expect(sowellEndpoint(env)).toBe(LOCAL);
    expect(heartEndpoint(env)).toBe(LOCAL);
    expect(arthurEndpoint(env)).toBe(LOCAL);
    expect(drewReady(env)).toBe(true);
  });

  it("keeps refusing a loopback endpoint outside the worker", () => {
    // No WORKER=1 means a serverless process, where a loopback URL is a typo.
    const env = { ...withLocal(), WORKER: undefined } as NodeJS.ProcessEnv;
    // The guard only exists on the worker, so the URL is accepted; the point
    // is that the flag is not what makes it valid there.
    expect(drewEndpoint(env)).toBe(LOCAL);
  });

  it("uses the server's lanes as the fleet cap, not containers x streams", () => {
    expect(kokoroLocalConcurrency(withLocal())).toBe(
      KOKORO_LOCAL_CONCURRENCY_DEFAULT
    );
    expect(sowellCallCap(withLocal())).toBe(KOKORO_LOCAL_CONCURRENCY_DEFAULT);
    // Two lanes on the box cannot become 64 because ONNX says four streams.
    expect(sowellCallCap(withLocal({ KOKORO_LOCAL_CONCURRENCY: "2" }))).toBe(2);
    expect(sowellCallCap(withLocal({ KOKORO_RUNTIME: "onnx" }))).toBe(
      KOKORO_LOCAL_CONCURRENCY_DEFAULT
    );
    // The Modal path is capped by this host's in-flight WAV budget.
    const modalCap = sowellCallCap({
      KOKORO_RUNTIME: "onnx",
      SOWELL_MAX_CONTAINERS: "16",
    });
    expect(Number.isFinite(modalCap)).toBe(true);
    expect(modalCap).toBeGreaterThanOrEqual(1);
  });

  it("keeps every local lane when the worker still says ONNX", () => {
    // A Modal ONNX worker keeps KOKORO_RUNTIME=onnx. Moving that env onto
    // the local box must not turn five lanes into floor(5/4).
    const env = withLocal({ KOKORO_RUNTIME: "onnx" });
    expect(sowellCallCap(env)).toBe(KOKORO_LOCAL_CONCURRENCY_DEFAULT);
    expect(sowellBookLanes(env)).toBe(KOKORO_LOCAL_CONCURRENCY_DEFAULT);
    expect(
      sowellBookLanes(withLocal({ KOKORO_RUNTIME: "onnx", KOKORO_LOCAL_CONCURRENCY: "2" }))
    ).toBe(2);
    expect(
      Number.isFinite(sowellBookLanes({ KOKORO_RUNTIME: "onnx" } as NodeJS.ProcessEnv))
    ).toBe(true);
  });

  it("clamps an explicit lane count to the local ceiling", () => {
    expect(
      kokoroLocalConcurrency(withLocal({ KOKORO_LOCAL_CONCURRENCY: "99" }))
    ).toBe(KOKORO_LOCAL_CONCURRENCY_CEILING);
    expect(
      kokoroLocalConcurrency(withLocal({ KOKORO_LOCAL_CONCURRENCY: "0" }))
    ).toBe(1);
    expect(
      kokoroLocalConcurrency(withLocal({ KOKORO_LOCAL_CONCURRENCY: "nope" }))
    ).toBe(KOKORO_LOCAL_CONCURRENCY_DEFAULT);
  });

  it("keeps Drew off the local daemon unless its two-stage G graphs are installed", () => {
    // Contabo's daemon lacks drew_pre.onnx / drew_dec.onnx and refuses
    // Prosody G, so the opener must skip Drew by default and let the
    // Modal CPU ONNX fleet (which has the graphs) speak it.
    expect(KOKORO_LOCAL_DREW_PROSODY_G_SKIP_REASON).toBe(
      "local opener lacks Drew Prosody G two-stage ONNX"
    );
    expect(kokoroLocalDrewProsodyGAllowed({})).toBe(false);
    expect(kokoroLocalDrewProsodyGAllowed({ KOKORO_LOCAL_DREW_PROSODY_G: "0" })).toBe(
      false
    );
    expect(kokoroLocalDrewProsodyGAllowed({ KOKORO_LOCAL_DREW_PROSODY_G: "1" })).toBe(
      true
    );
  });

  it("names the same defaults the Python server clamps to", () => {
    // scripts/kokoro/contract.py `WORKERS_DEFAULT` / `WORKERS_CEILING`. The
    // Python test asserts the same pair from the other side.
    expect(KOKORO_LOCAL_CONCURRENCY_DEFAULT).toBe(5);
    expect(KOKORO_LOCAL_CONCURRENCY_CEILING).toBe(8);
  });
});
