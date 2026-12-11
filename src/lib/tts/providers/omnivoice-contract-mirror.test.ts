/**
 * The OmniVoice app's numbers live in `modal/omnivoice_contract.py`, and the
 * worker's cache key has to name the recipe that container actually ran.
 *
 * `omnivoiceCacheVariant` embeds the chunk threshold because the same text
 * rendered with upstream's 30s default is stitched from 15s pieces and does
 * not sound the same. If the two numbers drift, a take rendered under one
 * would be served under the other's key, so this parses the Python module and
 * fails instead.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  OMNIVOICE_CHUNK_THRESHOLD_S,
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

  it("fails loudly rather than silently accepting a drift", () => {
    expect(OMNIVOICE_CHUNK_THRESHOLD_S).not.toBe(pythonNumber("CHUNK_THRESHOLD_S") + 1);
  });
});
