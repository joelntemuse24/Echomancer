/**
 * The speakable text and outline for a book already in storage.
 *
 * Prefer the frozen `sections.json` so the assignment screen counts the
 * same sections the worker will re-render. A book whose file is still
 * being read returns null.
 */

import { downloadFile } from "@/lib/storage";
import { queryOne } from "@/lib/turso";
import { uploadIdFromContentPath } from "@/lib/tts/fish-performance";
import { loadFrozenScript } from "@/lib/tts/frozen-script";
import { speakerAtLineStart } from "@/lib/tts/studio";
import { speakerForSectionText } from "@/lib/tts/studio-dialogue";

export interface SpeakableOutline {
  text: string;
  sections: Array<{
    index: number;
    text: string;
    chapterIndex: number;
    chapterTitle: string | null;
    speaker?: string | null;
  }>;
}

export async function speakableTextForJob(jobId: string): Promise<SpeakableOutline | null> {
  const frozen = await loadFrozenScript(jobId).catch(() => null);
  if (frozen?.sections.length) {
    return {
      text: frozen.speakable,
      sections: frozen.sections.map((section) => ({
        index: section.index,
        text: section.text,
        chapterIndex: section.chapterIndex,
        chapterTitle: section.chapterTitle,
        speaker:
          section.speaker ??
          speakerAtLineStart(section.text) ??
          speakerForSectionText(section.text),
      })),
    };
  }

  const row = await queryOne<{ pdf_storage_path: string | null }>(
    `SELECT pdf_storage_path FROM jobs WHERE id = ?`,
    [jobId]
  ).catch(() => null);
  if (!row?.pdf_storage_path) return null;

  const uploadId = uploadIdFromContentPath(row.pdf_storage_path);
  const candidates = uploadId
    ? [`pdfs/${uploadId}/content.txt`]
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

  const sections = text
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
    .map((paragraph, index) => ({
      index,
      text: paragraph,
      chapterIndex: 0,
      chapterTitle: null,
      speaker: speakerAtLineStart(paragraph) ?? speakerForSectionText(paragraph),
    }));
  return { text, sections };
}
