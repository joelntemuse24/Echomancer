import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  installPdfTextReader,
  pdfTextLayerFromOutput,
  readPdfTextLayer,
} from "@/lib/pdf-pdftotext";
import { extractDocument } from "@/lib/text-extraction";

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/pdf");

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

  it("matches the current parser on a running-head book and a bookmarked RFC", async () => {
    if (!popplerInstalled()) return;
    const files = ["constitution.pdf", "rfc9110.pdf"] as const;
    const currentByName = new Map<string, Awaited<ReturnType<typeof extractDocument>>>();
    for (const name of files) {
      const bytes = readFileSync(path.join(FIXTURES, name));
      installPdfTextReader(null);
      const local = await extractDocument(bytes, name, "application/pdf");
      installPdfTextReader(async () => ({ kind: "unavailable" }));
      const current = await extractDocument(bytes, name, "application/pdf");
      currentByName.set(name, current);
      expect(local.text).toBe(current.text);
      expect(local.hint).toEqual(current.hint);
      expect(local.outline).toEqual(current.outline);
    }
    const heads = currentByName.get("constitution.pdf")!;
    const marks = currentByName.get("rfc9110.pdf")!;
    // The running head is on almost every page. The parser keeps the five
    // times it is part of the prose.
    expect(heads.text.match(/CONSTITUTION OF THE UNITED STATES/g)?.length).toBe(5);
    expect(marks.hint.source).toBe("pdf-outline");
    expect(marks.outline?.length).toBe(311);
    expect(marks.text.match(/HTTP Semantics/g)?.length).toBe(1);
  }, 60_000); // parses two full real PDFs twice; slower on CI runners

  it("reports a PDF with no text operators as empty", async () => {
    if (!popplerInstalled()) return;
    const blank = buildLinedPdf([[], [], []]);
    const layer = await readPdfTextLayer(blank);
    expect(layer.kind).toBe("empty");
  });
});
