import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { pdfMarkedActualTextByPage } from "./pdf-actual-text";

function assemblePdf(objects: string[]): Uint8Array {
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
  return new Uint8Array(Buffer.from(body, "latin1"));
}

function ligaturePdf(stream: string, extra: string[] = []): Uint8Array {
  return assemblePdf([
    "1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj",
    "2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj",
    "3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> /Properties << /MC0 << /ActualText (fi) >> >> >> >>endobj",
    `4 0 obj<< /Length ${Buffer.byteLength(stream, "latin1")} >>stream\n${stream}\nendstream\nendobj`,
    "5 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj",
    ...extra,
  ]);
}

describe("pdfMarkedActualTextByPage", () => {
  it("reads inline ActualText in paint order", async () => {
    const stream = [
      "BT /F1 12 Tf 72 720 Td (di) Tj",
      "/Span << /ActualText (ff) >> BDC (X) Tj EMC",
      "(erent) Tj",
      "/Span << /ActualText (fl) >> BDC (Z) Tj EMC",
      "ET",
    ].join("\n");
    const pages = await pdfMarkedActualTextByPage(ligaturePdf(stream));
    expect(pages).toEqual([["ff", "fl"]]);
  });

  it("reads a named Properties entry and a hex ActualText", async () => {
    const stream = [
      "BT /F1 12 Tf 72 720 Td",
      "/Span /MC0 BDC (Y) Tj EMC",
      "/Span << /ActualText <666669> >> BDC (Q) Tj EMC",
      "ET",
    ].join("\n");
    const pages = await pdfMarkedActualTextByPage(ligaturePdf(stream));
    expect(pages).toEqual([["fi", "ffi"]]);
  });

  it("reads ActualText from a FlateDecode content stream", async () => {
    const stream = "BT /F1 12 Tf 72 720 Td /Span << /ActualText (ff) >> BDC (X) Tj EMC ET";
    const compressed = deflateSync(Buffer.from(stream, "latin1"));
    const pdf = assemblePdf([
      "1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj",
      "2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj",
      "3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>endobj",
      `4 0 obj<< /Length ${compressed.length} /Filter /FlateDecode >>stream\n${compressed.toString("latin1")}\nendstream\nendobj`,
      "5 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj",
    ]);
    expect(await pdfMarkedActualTextByPage(pdf)).toEqual([["ff"]]);
  });

  it("returns null for bytes that are not a PDF", async () => {
    expect(await pdfMarkedActualTextByPage(new Uint8Array([1, 2, 3]))).toBeNull();
  });
});
