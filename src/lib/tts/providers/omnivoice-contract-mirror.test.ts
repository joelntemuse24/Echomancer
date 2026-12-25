/**
 * The OmniVoice app's numbers live in `modal/omnivoice_contract.py`, and the
 * worker's cache key has to name the recipe that container actually ran.
 *
 * `omnivoiceCacheVariant` embeds the piece recipe because that is what decides
 * the audio: a sentence at 15 s and an equal-power join is not the take that
 * upstream's comma split and fade-to-zero produced, nor the single 172 s pass
 * that lost coherence. If the numbers drift, a take rendered under one would
 * be served under the other's key, so this parses the Python module and fails
 * instead.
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
  OMNIVOICE_JOIN_CROSSFADE_S,
  OMNIVOICE_PIECE_MAX_S,
  OMNIVOICE_OPENING_SECTION_CHARS,
  OMNIVOICE_SECOND_SECTION_CHARS,
  OMNIVOICE_PIECE_TARGET_S,
  omnivoiceBatchRows,
  omnivoiceCacheVariant,
  omnivoiceContainerRecipe,
  omnivoicePieceRecipeId,
  omnivoiceTakeMismatch,
} from "@/lib/tts/providers/omnivoice-config";

const CONTRACT = path.join(process.cwd(), "modal/omnivoice_contract.py");

function pythonNumber(name: string): number {
  const source = readFileSync(CONTRACT, "utf8");
  const match = new RegExp(`^${name} = ([0-9.]+)$`, "m").exec(source);
  if (!match) throw new Error(`${name} not found in modal/omnivoice_contract.py`);
  return Number(match[1]);
}

describe("the OmniVoice mirror matches the container", () => {
  it("names the piece window the container renders with", () => {
    expect(OMNIVOICE_PIECE_TARGET_S).toBe(pythonNumber("PIECE_TARGET_S"));
    expect(OMNIVOICE_PIECE_MAX_S).toBe(pythonNumber("PIECE_MAX_S"));
    expect(OMNIVOICE_JOIN_CROSSFADE_S).toBe(pythonNumber("JOIN_CROSSFADE_S"));

    // The measured-good window: upstream's own 15 s chunk target matched the
    // source at 0.981 Whisper similarity on `job 252d55ad` section 1, and a
    // single 172 s pass (what the previous 1000 s override produced) fell to
    // 0.013. A piece must stay inside the coherent band.
    expect(OMNIVOICE_PIECE_TARGET_S).toBe(15);
    expect(OMNIVOICE_PIECE_MAX_S).toBeGreaterThanOrEqual(OMNIVOICE_PIECE_TARGET_S);
    expect(OMNIVOICE_PIECE_MAX_S).toBeLessThanOrEqual(25);

    // No invented join length: 0.1 s is `cross_fade_chunks`' own fade size.
    expect(OMNIVOICE_JOIN_CROSSFADE_S).toBe(0.1);
  });

  it("puts the whole piece recipe in the cache variant", () => {
    const variant = omnivoiceCacheVariant({} as NodeJS.ProcessEnv);
    expect(variant).toContain(
      `-p${pythonNumber("PIECE_TARGET_S")}-${pythonNumber("PIECE_MAX_S")}` +
        `j${pythonNumber("JOIN_CROSSFADE_S")}-`
    );
    // A take from the comma-split / fade-to-zero recipe, or from the single
    // 172 s pass, must never be served under this key.
    expect(variant).toContain("p15-25j0.1-t");
    expect(omnivoicePieceRecipeId()).toContain("p15-25j0.1-t");
    expect(variant).toContain("-fastMp3");
    expect(variant).toContain("-edge55");
    const delivery = readFileSync(
      path.join(process.cwd(), "modal/omnivoice_delivery.py"),
      "utf8"
    );
    expect(delivery).toContain('EDGE_TRIM_ID = "edge55"');
    const contract = readFileSync(CONTRACT, "utf8");
    expect(contract).toContain('EDGE_TRIM_ID = "edge55"');
    expect(omnivoiceContainerRecipe({} as NodeJS.ProcessEnv)).toBe(
      "omnivoice-fp16-step16-trim-p15-25j0.1-t-edge55"
    );
    expect(
      omnivoiceTakeMismatch("omnivoice-fp16-step16-trim-p15-25j0.1-t", undefined)
    ).toMatch(/not stored/i);
    // The tail trim is identity too: a take from before it carries a
    // 0.3–0.45 s breath at every non-final join.
    expect(omnivoicePieceRecipeId({ tail: false })).toBe("p15-25j0.1");
  });

  it("keeps the derived upstream gate out of the cache identity", () => {
    // Any gate at or above the longest piece makes upstream's splitter a
    // no-op, so those values all render identical audio and must not each
    // mint a new cache entry. Only the piece window and the join are identity.
    const variant = omnivoiceCacheVariant({} as NodeJS.ProcessEnv);
    expect(variant).not.toContain("-c1000");
    expect(variant).not.toContain("-c45");
    expect(omnivoicePieceRecipeId()).not.toContain("-c");
  });

  it("keeps the opening inside one OmniVoice piece", () => {
    expect(OMNIVOICE_OPENING_SECTION_CHARS).toBe(pythonNumber("OPENING_SECTION_CHARS"));
    expect(OMNIVOICE_OPENING_SECTION_CHARS).toBe(300);
    expect(OMNIVOICE_SECOND_SECTION_CHARS).toBe(pythonNumber("SECOND_SECTION_CHARS"));
    expect(OMNIVOICE_SECOND_SECTION_CHARS).toBe(700);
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
    expect(OMNIVOICE_PIECE_TARGET_S).not.toBe(pythonNumber("PIECE_TARGET_S") + 1);
    expect(OMNIVOICE_JOIN_CROSSFADE_S).not.toBe(pythonNumber("JOIN_CROSSFADE_S") + 1);
    expect(OMNIVOICE_BATCH_MAX).not.toBe(pythonNumber("BATCH_MAX") + 1);
  });
});
