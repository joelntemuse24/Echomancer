import { getDocument } from "unpdf/pdfjs";
import { pdfBlocksFromPages } from "../../src/lib/pdf-blocks";
import { extractPdfPages } from "../../src/lib/pdf-furniture";
import type { PdfPage } from "./pdf";

async function* pages(data: ArrayBuffer, start: number) {
  const task = getDocument({ data, verbosity: 0, useWorkerFetch: false, useWasm: false });
  try {
    const pdf = await task.promise;
    const first = Number.isSafeInteger(start) && start >= 1 && start <= pdf.numPages ? start : 1;
    for (let page = first; page <= pdf.numPages; page++) {
      const layout = await extractPdfPages({ numPages: 1, getPage: () => pdf.getPage(page) });
      const text = pdfBlocksFromPages(layout).map(block => block.text).join("\n\n").trim();
      if (text) yield { page, totalPages: pdf.numPages, text } satisfies PdfPage;
    }
  } finally {
    await task.destroy();
  }
}

let reader: ReturnType<typeof pages>;
self.onmessage = async ({ data }) => {
  try {
    if (data.bytes) reader = pages(data.bytes, data.start);
    const result = await reader.next();
    self.postMessage({ result: result.done ? null : result.value });
  } catch {
    self.postMessage({ result: "error" });
  }
};
