export type PdfPage = { page: number; totalPages: number; text: string };
export type PdfOptions = {
  currentPage?: number;
  hasFileAccess?: () => Promise<boolean>;
  signal?: AbortSignal;
};

const messages = {
  file: "Enable file access for Sonalit in extension settings, or open or upload the PDF on Sonalit.",
  fetch: "Could not open this PDF. You can upload it on Sonalit instead.",
  unreadable: "No readable text was found in this PDF.",
  parse: "Could not read this PDF. Try uploading an unlocked copy on Sonalit.",
};

export class PdfError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
  }
}

function nextPage(worker: Worker, signal?: AbortSignal) {
  return new Promise<PdfPage | null>((resolve, reject) => {
    const fail = () => reject(new PdfError("parse"));
    const abort = () => reject(new DOMException("Stopped", "AbortError"));
    const cleanup = () => signal?.removeEventListener("abort", abort);
    signal?.addEventListener("abort", abort, { once: true });
    worker.onerror = worker.onmessageerror = () => { cleanup(); fail(); };
    worker.onmessage = ({ data }) => {
      // The embedded PDF.js worker also announces its own ready message.
      if (!("result" in data)) return;
      cleanup();
      if (data.result === "error") fail();
      else resolve(data.result);
    };
  });
}

/** Only iterate in an extension document after an explicit read action. */
export async function* extractPdf(url: string, options: PdfOptions = {}): AsyncGenerator<PdfPage> {
  const { signal, hasFileAccess, currentPage } = options;
  let worker: Worker | undefined;
  let failure: "file" | "fetch" | "parse" = "fetch";
  try {
    signal?.throwIfAborted();
    const source = new URL(url);
    if (source.protocol === "file:") {
      failure = "file";
      if (!await hasFileAccess?.()) throw new PdfError("file");
      failure = "fetch";
    } else if (source.protocol !== "https:" && source.protocol !== "http:") {
      throw new PdfError("fetch");
    }
    const start = currentPage ?? Number(new URLSearchParams(source.hash.slice(1)).get("page"));
    source.hash = "";
    const response = await fetch(source, { credentials: "include", signal });
    if (!response.ok) throw new PdfError("fetch");
    const bytes = await response.arrayBuffer();
    if (!new TextDecoder().decode(bytes.slice(0, 1024)).includes("%PDF-")) throw new PdfError("fetch");

    failure = "parse";
    signal?.throwIfAborted();
    worker = new Worker(new URL("/pdf-worker.js", location.href), { type: "module" });
    worker.postMessage({ bytes, start }, [bytes]);
    let found = false;
    for (;;) {
      const page = await nextPage(worker, signal);
      if (!page) break;
      found = true;
      yield page;
      signal?.throwIfAborted();
      worker.postMessage({ next: true });
    }
    if (!found) throw new PdfError("unreadable");
  } catch (error) {
    signal?.throwIfAborted();
    throw error instanceof PdfError ? error : new PdfError(failure);
  } finally {
    worker?.terminate();
  }
}
