import { describe, expect, it } from "vitest";
import {
  effectiveOrchestratorConcurrency,
  workerConcurrencyFromEnv,
} from "@/worker/concurrency";

describe("workerConcurrencyFromEnv", () => {
  it("defaults to 1 when the variable is unset or blank", () => {
    expect(workerConcurrencyFromEnv({})).toBe(1);
    expect(workerConcurrencyFromEnv({ WORKER_CONCURRENCY: "" })).toBe(1);
    expect(workerConcurrencyFromEnv({ WORKER_CONCURRENCY: "   " })).toBe(1);
  });

  it("falls back to 1 for invalid or below-one values", () => {
    expect(workerConcurrencyFromEnv({ WORKER_CONCURRENCY: "nope" })).toBe(1);
    expect(workerConcurrencyFromEnv({ WORKER_CONCURRENCY: "0" })).toBe(1);
    expect(workerConcurrencyFromEnv({ WORKER_CONCURRENCY: "-3" })).toBe(1);
    expect(workerConcurrencyFromEnv({ WORKER_CONCURRENCY: "Infinity" })).toBe(1);
  });

  it("honours an explicit value above one", () => {
    expect(workerConcurrencyFromEnv({ WORKER_CONCURRENCY: "3" })).toBe(3);
    expect(workerConcurrencyFromEnv({ WORKER_CONCURRENCY: "2.9" })).toBe(2);
  });
});

describe("effectiveOrchestratorConcurrency", () => {
  it("keeps local CPU at one book even when WORKER_CONCURRENCY is raised", () => {
    expect(effectiveOrchestratorConcurrency({})).toBe(1);
    expect(effectiveOrchestratorConcurrency({ WORKER_CONCURRENCY: "4" })).toBe(1);
    expect(
      effectiveOrchestratorConcurrency({
        WORKER_CONCURRENCY: "4",
        WORKER_LOCAL_MULTIBOOK: "1",
      })
    ).toBe(4);
  });

  it("opens several orchestrator slots when CPU runs on Modal", () => {
    expect(effectiveOrchestratorConcurrency({ CPU_RUNNER: "modal" })).toBe(64);
    expect(
      effectiveOrchestratorConcurrency({ CPU_RUNNER: "modal", ORCH_CONCURRENCY: "3" })
    ).toBe(3);
    expect(
      effectiveOrchestratorConcurrency({ CPU_RUNNER: "modal", ORCH_CONCURRENCY: "80" })
    ).toBe(80);
    expect(
      effectiveOrchestratorConcurrency({ CPU_RUNNER: "modal", WORKER_CONCURRENCY: "2" })
    ).toBe(2);
    expect(
      effectiveOrchestratorConcurrency({ CPU_RUNNER: "modal", WORKER_CONCURRENCY: "96" })
    ).toBe(96);
  });
});
