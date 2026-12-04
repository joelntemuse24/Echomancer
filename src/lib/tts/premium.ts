/** MiniMax HD and `hd`-tagged models stay out of the catalog. No listed voice matches. */
export function isHdVoice(voice: { model: string; tags?: string[] }): boolean {
  const m = voice.model.toLowerCase();
  return (
    m.includes("minimax") ||
    m.includes("speech-02") ||
    m.includes("speech-01") ||
    (voice.tags?.some((t) => t.toLowerCase() === "hd") ?? false)
  );
}
