import { readFileSync } from "node:fs";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { applyMarkedActualText, pdfMarkedActualTextByPage } from "./pdf-actual-text";
import { extractDocument } from "./text-extraction";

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

/** 1×1 JPEG. The ActualText walk must skip this image without decoding DCTDecode. */
const TINY_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
  "base64"
);

function jpegLigaturePdf(): Uint8Array {
  const stream = [
    "q 10 0 0 10 72 600 cm /Im1 Do Q",
    "BT /F1 12 Tf 72 720 Td (di) Tj",
    "/Span << /ActualText (ff) >> BDC (X) Tj EMC",
    "(erent words sit on the page.) Tj ET",
  ].join("\n");
  const jpeg = TINY_JPEG.toString("latin1");
  return assemblePdf([
    "1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj",
    "2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj",
    "3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> /XObject << /Im1 6 0 R >> >> >>endobj",
    `4 0 obj<< /Length ${Buffer.byteLength(stream, "latin1")} >>stream\n${stream}\nendstream\nendobj`,
    "5 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj",
    `6 0 obj<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /DCTDecode /Length ${TINY_JPEG.length} >>stream\n${jpeg}\nendstream\nendobj`,
  ]);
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

  it("still reads ActualText when the page paints a JPEG image", async () => {
    const pages = await pdfMarkedActualTextByPage(jpegLigaturePdf());
    expect(pages).toEqual([["ff"]]);
  });

  it("parses ActualText on constitution.pdf, which paints a JPEG", async () => {
    const bytes = readFileSync(
      path.join(process.cwd(), "src/lib/fixtures/pdf/constitution.pdf")
    );
    const pages = await pdfMarkedActualTextByPage(new Uint8Array(bytes));
    expect(pages).not.toBeNull();
    expect(pages?.length).toBeGreaterThan(0);
  });
});

function spanText(items: unknown[]): string {
  return items
    .flatMap((item) => {
      if (!item || typeof item !== "object" || !("str" in item) || typeof item.str !== "string") {
        return [];
      }
      const eol = "hasEOL" in item && Boolean(item.hasEOL);
      return [item.str + (eol ? "\n" : "")];
    })
    .join("");
}

describe("applyMarkedActualText", () => {
  it("keeps an empty end-of-line item that opens an ActualText span", () => {
    const items = [
      { str: "inside the", hasEOL: false },
      { type: "beginMarkedContentProps", tag: "Span" },
      { str: "", hasEOL: true },
      { str: "fi", hasEOL: false },
      { type: "endMarkedContent" },
      { str: "eld value.", hasEOL: false },
    ];
    expect(spanText(applyMarkedActualText(items, ["fi"]))).toBe(
      "inside the\nfield value."
    );
  });

  it("keeps a leading spacer inside an ActualText span", () => {
    const items = [
      { str: "the", hasEOL: false },
      { type: "beginMarkedContentProps", tag: "Span" },
      { str: " ", hasEOL: false },
      { str: "fi", hasEOL: false },
      { type: "endMarkedContent" },
      { str: "eld", hasEOL: false },
    ];
    expect(spanText(applyMarkedActualText(items, ["fi"]))).toBe("the field");
  });

  it("keeps an empty end-of-line item inside an ActualText span", () => {
    const items = [
      { str: "in", hasEOL: false },
      { type: "beginMarkedContentProps", tag: "Span" },
      { str: "f", hasEOL: false },
      { str: "", hasEOL: true },
      { str: "i", hasEOL: false },
      { type: "endMarkedContent" },
      { str: "eld", hasEOL: false },
    ];
    expect(spanText(applyMarkedActualText(items, ["fi"]))).toBe("infi\neld");
  });
});

describe("ActualText ligatures beside a JPEG", () => {
  it("recovers the ligature when the same page paints a JPEG", async () => {
    const extracted = await extractDocument(
      jpegLigaturePdf(),
      "figure.pdf",
      "application/pdf"
    );
    expect(extracted.text).toContain("different");
    expect(extracted.text).not.toMatch(/diXerent/);
  });
});

describe("RFC 9110 ActualText line breaks", () => {
  it("does not glue a line-broken ligature onto the previous word", async () => {
    const bytes = readFileSync(
      path.join(process.cwd(), "src/lib/fixtures/pdf/rfc9110.pdf")
    );
    const extracted = await extractDocument(bytes, "rfc9110.pdf", "application/pdf");
    expect(extracted.text).toContain("inside the field");
    expect(extracted.text).not.toMatch(
      /thefield|thefirst|headerfields|subsequentfield/
    );
  }, 60_000);
});
