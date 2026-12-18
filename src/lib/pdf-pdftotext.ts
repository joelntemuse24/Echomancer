/**
 * Text layer of a PDF via poppler `pdftotext`. The Cloudflare extract
 * worker cannot import this module: it has no `pdftotext` and no
 * `node:child_process`. Callers there keep the unpdf path.
 */

import { spawn } from "node:child_process";

/**
 * `-raw` is only the text-layer probe. Its words are not the narration:
 * they keep running heads, and the outline is read by the PDF parser.
 */
export const PDFTOTEXT_ARGS = ["-raw", "-", "-"] as const;

export type PdfTextLayer =
  | { kind: "text"; pages: string[] }
  | { kind: "empty" }
  | { kind: "unavailable" };

type PdfTextReader = (bytes: Uint8Array) => Promise<PdfTextLayer>;

let reader: PdfTextReader = readPdfTextLayerProcess;

export function installPdfTextReader(next: PdfTextReader | null): void {
  reader = next ?? readPdfTextLayerProcess;
}

export function readPdfTextLayer(bytes: Uint8Array): Promise<PdfTextLayer> {
  return reader(bytes);
}

/**
 * Poppler ends every page with a form feed, including the last page.
 * A text layer is usable when it has more words than pages. A scan, or a
 * page that is only a running header, is not: one word a page is the
 * page count itself.
 */
export function pdfTextLayerFromOutput(raw: string): PdfTextLayer {
  const pieces = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\f");
  if (pieces.length > 0 && pieces[pieces.length - 1]!.trim() === "") pieces.pop();
  const pages = pieces.length > 0 ? pieces : [""];
  const words = raw.match(/\p{L}[\p{L}'’-]*/gu);
  if ((words?.length ?? 0) <= pages.length) return { kind: "empty" };
  return { kind: "text", pages };
}

function readPdfTextLayerProcess(bytes: Uint8Array): Promise<PdfTextLayer> {
  return new Promise((resolve) => {
    const child = spawn("pdftotext", [...PDFTOTEXT_ARGS], {
      stdio: ["pipe", "pipe", "ignore"],
    });
    const out: Buffer[] = [];
    let settled = false;
    const finish = (layer: PdfTextLayer) => {
      if (settled) return;
      settled = true;
      resolve(layer);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      out.push(chunk);
    });
    child.on("error", () => finish({ kind: "unavailable" }));
    child.on("close", (code) => {
      if (code !== 0) {
        finish({ kind: "unavailable" });
        return;
      }
      finish(pdfTextLayerFromOutput(Buffer.concat(out).toString("utf8")));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  });
}
