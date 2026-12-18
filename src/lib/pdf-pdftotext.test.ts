import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import {
  installPdfTextReader,
  pdfTextLayerFromOutput,
  PDFTOTEXT_ARGS,
  readPdfTextLayer,
} from "@/lib/pdf-pdftotext";
import { extractTextFromDocument } from "@/lib/text-extraction";

function popplerInstalled(): boolean {
  try {
    execFileSync("pdftotext", ["-v"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function assemblePdf(objects: string[]): Buffer {
  let body = "%PDF-1.4\n";
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, "latin1"));
    body += `${obj}\n`;
  }
  const xrefStart = Buffer.byteLength(body, "latin1");
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  body += xref;
  body += `trailer<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

/** One content stream per page, each visual line on its own `Td`. */
function buildLinedPdf(pages: string[][]): Buffer {
  const pagesId = 2;
  let next = 3;
  const pageRefs: number[] = [];
  const later: { id: number; body: string }[] = [];
  for (const lines of pages) {
    const pageId = next++;
    const contentId = next++;
    pageRefs.push(pageId);
    const cmds = ["BT /F1 12 Tf 72 720 Td"];
    lines.forEach((line, i) => {
      const safe = line.replace(/\\/g, "\\\\").replace(/[()]/g, "\\$&");
      cmds.push(i === 0 ? `(${safe}) Tj` : `0 -18 Td (${safe}) Tj`);
    });
    cmds.push("ET");
    const stream = cmds.join("\n");
    later.push({
      id: contentId,
      body: `${contentId} 0 obj<< /Length ${Buffer.byteLength(stream, "latin1")} >>stream\n${stream}\nendstream\nendobj`,
    });
    later.push({
      id: pageId,
      body: `${pageId} 0 obj<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Contents ${contentId} 0 R /Resources << /Font << /F1 FONT 0 R >> >> >>endobj`,
    });
  }
  const fontId = next++;
  const ordered = new Array<string>(fontId);
  ordered[0] = "1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj";
  ordered[1] =
    `2 0 obj<< /Type /Pages /Kids [${pageRefs.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>endobj`;
  for (const item of later) {
    ordered[item.id - 1] = item.body.replaceAll("FONT", String(fontId));
  }
  ordered[fontId - 1] =
    `${fontId} 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj`;
  return assemblePdf(ordered);
}

function twoColumn(left: string[], right: string[]): Buffer {
  const column = (x: number, lines: string[]) => {
    const cmds = [`BT /F1 11 Tf ${x} 720 Td`];
    lines.forEach((line, i) => {
      const safe = line.replace(/[()\\]/g, "\\$&");
      cmds.push(i === 0 ? `(${safe}) Tj` : `0 -14 Td (${safe}) Tj`);
    });
    cmds.push("ET");
    return cmds;
  };
  const stream = [...column(72, left), ...column(320, right)].join("\n");
  return assemblePdf([
    "1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj",
    "2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj",
    "3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>endobj",
    `4 0 obj<< /Length ${Buffer.byteLength(stream, "latin1")} >>stream\n${stream}\nendstream\nendobj`,
    "5 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj",
  ]);
}

describe("pdf text layer", () => {
  afterEach(() => {
    installPdfTextReader(null);
  });

  it("treats a page with no more words than pages as empty", () => {
    expect(pdfTextLayerFromOutput("\f\f\f").kind).toBe("empty");
    expect(pdfTextLayerFromOutput("Hello\fHello\f").kind).toBe("empty");
    expect(pdfTextLayerFromOutput("12\f34\f").kind).toBe("empty");
    const usable = pdfTextLayerFromOutput("Hello world\fThe tide was turning.\f");
    expect(usable.kind).toBe("text");
    if (usable.kind === "text") {
      expect(usable.pages).toEqual(["Hello world", "The tide was turning."]);
    }
  });

  it("matches the pdf.js extract with pdftotext -raw", async () => {
    if (!popplerInstalled()) return;
    const samples = [
      buildLinedPdf([
        [
          "Chapter One. The lamps were lit along the quay and the tide was turning. Chapter Two. Night settled over the harbour and the boats were still.",
        ],
      ]),
      buildLinedPdf([
        ["Chapter One", "The lamps were lit along the quay and the tide was"],
        [
          "turning slowly.",
          "Chapter Two",
          "Night settled over the harbour and the boats were still.",
        ],
      ]),
      buildLinedPdf(
        Array.from({ length: 6 }, (_, page) => [
          page === 0 ? "Chapter One" : page === 3 ? "Chapter Two" : "The sentence continues across the line and",
          "the next line finishes the thought for the reader.",
          "Another paragraph starts here and stays on this page.",
        ])
      ),
      twoColumn(
        ["Left column opens the page.", "It keeps reading downward."],
        ["Right column is the second.", "It should follow the left."]
      ),
    ];
    for (const pdf of samples) {
      installPdfTextReader(async () => ({ kind: "unavailable" }));
      const viaJs = await extractTextFromDocument(pdf, "book.pdf", "application/pdf");
      installPdfTextReader(null);
      const viaPoppler = await extractTextFromDocument(pdf, "book.pdf", "application/pdf");
      expect(PDFTOTEXT_ARGS[0]).toBe("-raw");
      expect(viaPoppler).toBe(viaJs);
    }
  });

  it("reports a PDF with no text operators as empty", async () => {
    if (!popplerInstalled()) return;
    const blank = buildLinedPdf([[], [], []]);
    const layer = await readPdfTextLayer(blank);
    expect(layer.kind).toBe("empty");
  });
});
