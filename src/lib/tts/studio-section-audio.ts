/**
 * Playback URL for one stored section. Prefer the path recorded on the job
 * so WAV and other extensions are not forced through a hardcoded `.mp3`.
 */

export function studioSectionAudioUrl(
  jobId: string,
  index: number,
  segmentsJson: unknown
): string {
  const fallback = `/api/storage/audiobooks/${jobId}/sections/${String(index).padStart(4, "0")}.mp3`;
  let parsed: unknown = segmentsJson;
  if (typeof segmentsJson === "string" && segmentsJson) {
    try {
      parsed = JSON.parse(segmentsJson);
    } catch {
      return fallback;
    }
  }
  if (!Array.isArray(parsed)) return fallback;
  const row = parsed.find((item) => {
    if (!item || typeof item !== "object") return false;
    return Number((item as { index?: unknown }).index) === index;
  }) as { path?: unknown } | undefined;
  const stored = typeof row?.path === "string" ? row.path.trim() : "";
  if (!stored) return fallback;
  const key = stored.replace(/^\/+/, "").replace(/^api\/storage\//, "");
  if (!key || key.includes("..")) return fallback;
  return `/api/storage/${key}`;
}
