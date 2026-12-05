import { describe, expect, it } from "vitest";
import { resolveStockSelection } from "@/lib/stock-voice-pick";
import {
  rowIsPressed,
  submittedVoiceId,
  voiceIdAfterRowAction,
  type VoiceRowKind,
} from "./voice-row-selection";

const rows: Array<{ id: string; kind: VoiceRowKind }> = [
  { id: "ava", kind: "stock" },
  { id: "libby", kind: "stock" },
  { id: "drew", kind: "kokoro" },
  { id: "george", kind: "kokoro" },
  { id: "sowell", kind: "kokoro" },
  { id: "clone:abc", kind: "clone" },
];

describe("voice row selection", () => {
  it("keeps Drew selected when previewing any row type", () => {
    for (const row of rows) {
      const selected = voiceIdAfterRowAction({
        action: "preview",
        voiceId: row.id,
        selectedId: "drew",
        kind: row.kind,
      });
      expect(rowIsPressed(selected, row.id)).toBe(row.id === "drew");
      expect(submittedVoiceId(selected)).toBe("drew");
      for (const other of rows) {
        if (other.id === row.id) continue;
        expect(rowIsPressed(selected, other.id)).toBe(other.id === "drew");
      }
    }
  });

  it("does not move the selection when a preview is stopped", () => {
    const selected = voiceIdAfterRowAction({
      action: "stop-preview",
      voiceId: "sowell",
      selectedId: "drew",
      kind: "kokoro",
    });
    expect(submittedVoiceId(selected)).toBe("drew");
    expect(rowIsPressed(selected, "sowell")).toBe(false);
    expect(rowIsPressed(selected, "drew")).toBe(true);
  });

  it("presses Drew on a fresh load, and keeps Walter pressed after it was explicitly selected", () => {
    const ids = ["drew", "ava", "libby", "george", "sowell"];
    const fresh = resolveStockSelection({
      availableIds: ids,
      explicitId: null,
      suggestedId: null,
    });
    expect(fresh).toBe("drew");
    expect(rowIsPressed(fresh, "drew")).toBe(true);
    expect(rowIsPressed(fresh, "sowell")).toBe(false);
    expect(submittedVoiceId(fresh)).toBe("drew");

    const afterSelection = voiceIdAfterRowAction({
      action: "select",
      voiceId: "sowell",
      selectedId: fresh,
      kind: "kokoro",
    });
    const reloaded = resolveStockSelection({
      availableIds: ids,
      explicitId: afterSelection,
      suggestedId: "drew",
    });
    expect(reloaded).toBe("sowell");
    expect(rowIsPressed(reloaded, "sowell")).toBe(true);
    expect(submittedVoiceId(reloaded)).toBe("sowell");
  });
});
