/**
 * The speakable text and outline for a book already in storage.
 *
 * The assignment UI only needs to know which chapters and speakers exist, not
 * to re-run extraction. Kept separate from the route so a test can build the
 * outline from a fixture.
 */

import { downloadFile } from "@/lib/storage";
import { queryOne } from "@/lib/turso";
import { uploadIdFromContentPath } from "@/lib/tts/fish-performance";

export interface SpeakableOutline {
  text: string;
  sections: Array<{
    chapterIndex: number;
    chapterTitle: string | null;
    speaker?: string | null;
  }>;
}

/**
 * The cleaned text when it exists, else the raw content. A book whose file is
 * still being read returns null: there is nothing to assign yet.
 */
export async function speakableTextForJob(jobId: string): Promise<SpeakableOutline | null> {
  const row = await queryOne<{ pdf_storage_path: string | null }>(
    `SELECT pdf_storage_path FROM jobs WHERE id = ?`,
    [jobId]
  ).catch(() => null);
  if (!row?.pdf_storage_path) return null;

  const uploadId = uploadIdFromContentPath(row.pdf_storage_path);
  const candidates = uploadId
    ? [`pdfs/${uploadId}/listen-cleaned.txt`, `pdfs/${uploadId}/content.txt`]
    : [row.pdf_storage_path];

  let text: string | null = null;
  for (const path of candidates) {
    const bytes = await downloadFile(path).catch(() => null);
    if (bytes && bytes.length > 0) {
      text = bytes.toString("utf8");
      break;
    }
  }
  if (!text) return null;

  // One section per paragraph is enough for an assignment screen; the real
  // packing happens at freeze time and does not need to be duplicated here.
  const sections = text
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
    .map((paragraph, index) => ({
      chapterIndex: index,
      chapterTitle: null,
      speaker: null,
    }));
  return { text, sections };
}
