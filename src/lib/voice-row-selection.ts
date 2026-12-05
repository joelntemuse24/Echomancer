export type VoiceRowKind = "stock" | "kokoro" | "clone";

/**
 * Only an explicit selection changes the narrator submitted with the book.
 */
export function voiceIdAfterRowAction(input: {
  action: "preview" | "stop-preview" | "select";
  voiceId: string;
  selectedId: string | null;
  kind?: VoiceRowKind;
}): string | null {
  return input.action === "select" ? input.voiceId : input.selectedId;
}

export function rowIsPressed(selectedId: string | null, voiceId: string): boolean {
  return selectedId === voiceId;
}

export function submittedVoiceId(selectedId: string | null): string | null {
  return selectedId;
}
