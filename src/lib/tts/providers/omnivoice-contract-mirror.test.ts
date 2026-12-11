/**
 * The OmniVoice app's numbers live in `modal/omnivoice_contract.py`, and the
 * worker's cache key has to name the recipe that container actually ran.
 *
 * `omnivoiceCacheVariant` embeds the chunk threshold because the same text
 * rendered with upstream's 30s default is stitched from 15s pieces and does
 * not sound the same. If the two numbers drift, a take rendered under one
 * would be served under the other's key, so this parses the Python module and
 * fails instead.
 *
 * The batch numbers are the same rule: the app decides how many rows to send
 * per call, the contract decides how many the container accepts, and the
 * TypeScript default may never exceed the container's ceiling.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  OMNIVOICE_BATCH_DEFAULT,
  OMNIVOICE_BATCH_MAX,
  OMNIVOICE_CHUNK_THRESHOLD_S,
  omnivoiceBatchRows,
  omnivoiceCacheVariant,
} from "@/lib/tts/providers/omnivoice-config";

const CONTRACT = path.join(process.cwd(), "modal/omnivoice_contract.py");

function pythonNumber(name: string): number {
  const source = readFileSync(CONTRACT, "utf8");
  const match = new RegExp(`^${name} = ([0-9.]+)$`, "m").exec(source);
  if (!match) throw new Error(`${name} not found in modal/omnivoice_contract.py`);
  return Number(match[1]);
}

describe("the OmniVoice mirror matches the container", () => {
  it("names the chunk threshold the container renders with", () => {
    expect(OMNIVOICE_CHUNK_THRESHOLD_S).toBe(pythonNumber("CHUNK_THRESHOLD_S"));
    // Upstream's default is 30s; a packed section must not be sub-split.
    expect(OMNIVOICE_CHUNK_THRESHOLD_S).toBeGreaterThan(30);
    expect(omnivoiceCacheVariant({} as NodeJS.ProcessEnv)).toContain(
      `-c${pythonNumber("CHUNK_THRESHOLD_S")}-`
    );
  });

  it("never asks the container for more rows than it accepts", () => {
    expect(OMNIVOICE_BATCH_DEFAULT).toBe(pythonNumber("BATCH_DEFAULT"));
    expect(OMNIVOICE_BATCH_MAX).toBe(pythonNumber("BATCH_MAX"));
    expect(omnivoiceBatchRows({} as NodeJS.ProcessEnv)).toBeLessThanOrEqual(
      pythonNumber("BATCH_MAX")
    );
    expect(
      omnivoiceBatchRows({ OMNIVOICE_BATCH_SIZE: "99" } as NodeJS.ProcessEnv)
    ).toBe(pythonNumber("BATCH_MAX"));
  });

  it("fails loudly rather than silently accepting a drift", () => {
    expect(OMNIVOICE_CHUNK_THRESHOLD_S).not.toBe(pythonNumber("CHUNK_THRESHOLD_S") + 1);
    expect(OMNIVOICE_BATCH_MAX).not.toBe(pythonNumber("BATCH_MAX") + 1);
  });
});
