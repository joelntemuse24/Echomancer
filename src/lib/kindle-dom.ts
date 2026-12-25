/**
 * Browser globals the vendored foliate-js MOBI parser expects.
 *
 * Node and the extract Worker have no `document` / `DOMParser`. `linkedom`
 * already parses EPUB and HTML in this repo, so the Kindle path reuses it
 * instead of adding a second DOM.
 */

import { DOMParser as LinkedomDOMParser, parseHTML } from "linkedom";

type GlobalDom = typeof globalThis & {
  document?: Document;
  DOMParser?: typeof DOMParser;
  XMLSerializer?: typeof XMLSerializer;
  CSS?: { escape(value: string): string };
};

let installed = false;

function cssEscape(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, (ch) => `\\${ch}`);
}

function rootName(doc: Document): string {
  return doc.documentElement?.tagName?.toLowerCase() ?? "";
}

/**
 * linkedom does not wrap an HTML fragment in `<html><body>`. A MOBI6 section
 * after a page break is a fragment, and `documentElement` is then only the
 * first tag. Wrap those fragments so the rest of the section stays readable.
 */
function linkedomMime(type: string): "text/html" | "image/svg+xml" | "text/xml" {
  if (type === "image/svg+xml") return "image/svg+xml";
  if (
    type === "text/xml" ||
    type === "application/xml" ||
    type === "application/xhtml+xml"
  ) {
    return "text/xml";
  }
  return "text/html";
}

class KindleDOMParser {
  parseFromString(markup: string, type: string): Document {
    const parser = new LinkedomDOMParser();
    const mime = type || "text/html";
    const doc = parser.parseFromString(markup, linkedomMime(mime)) as unknown as Document;
    const htmlMime = mime === "text/html" || mime === "application/xhtml+xml";
    if (!htmlMime || rootName(doc) === "html") return doc;
    return parser.parseFromString(
      `<!doctype html><html><head></head><body>${markup}</body></html>`,
      "text/html"
    ) as unknown as Document;
  }
}

/** Install linkedom once. Safe to call from Node, tests, and the Worker. */
export function installKindleDom(): void {
  if (installed) return;
  installed = true;
  const g = globalThis as GlobalDom;
  const { document } = parseHTML("<!doctype html><html><head></head><body></body></html>");
  if (!g.document) g.document = document as unknown as Document;

  if (!g.DOMParser) {
    g.DOMParser = KindleDOMParser as unknown as typeof DOMParser;
  }

  if (!g.XMLSerializer) {
    g.XMLSerializer = class {
      serializeToString(node: { documentElement?: { outerHTML?: string }; outerHTML?: string; toString(): string }) {
        return node.documentElement?.outerHTML ?? node.outerHTML ?? String(node);
      }
    } as unknown as typeof XMLSerializer;
  }

  if (!g.CSS) {
    g.CSS = { escape: cssEscape } as typeof CSS;
  } else if (typeof g.CSS.escape !== "function") {
    g.CSS.escape = cssEscape;
  }

  if (typeof URL.createObjectURL !== "function") {
    let n = 0;
    URL.createObjectURL = () => `blob:echomancer-kindle-${++n}`;
    URL.revokeObjectURL = () => {};
  }
}
