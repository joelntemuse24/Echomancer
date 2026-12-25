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

type DomImplementation = {
  createDocument(
    namespace: string | null,
    qualifiedName: string,
    doctype?: unknown
  ): Document;
  createHTMLDocument(title?: string): Document;
};

let installed = false;
let installing = false;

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
    const htmlMime =
      mime === "text/html" || mime === "application/xhtml+xml" || mime === "";
    if (!htmlMime || rootName(doc) === "html") return doc;
    return parser.parseFromString(
      `<!doctype html><html><head></head><body>${markup}</body></html>`,
      "text/html"
    ) as unknown as Document;
  }
}

function createXmlDocument(qualifiedName: string): Document {
  const parser = new LinkedomDOMParser();
  const name = qualifiedName.trim() || "xml";
  return parser.parseFromString(
    `<?xml version="1.0" encoding="UTF-8"?><${name}/>`,
    "text/xml"
  ) as unknown as Document;
}

function ensureImplementation(doc: Document): void {
  const current = (doc as Document & { implementation?: DomImplementation }).implementation;
  if (current && typeof current.createDocument === "function") return;
  const implementation: DomImplementation = {
    createDocument(_namespace, qualifiedName) {
      return createXmlDocument(qualifiedName);
    },
    createHTMLDocument(title = "") {
      const { document } = parseHTML(
        `<!doctype html><html><head><title>${title}</title></head><body></body></html>`
      );
      return document as unknown as Document;
    },
  };
  Object.defineProperty(doc, "implementation", {
    configurable: true,
    enumerable: true,
    value: implementation,
  });
}

function ensureShims(g: GlobalDom): void {
  if (!g.document) {
    const { document } = parseHTML("<!doctype html><html><head></head><body></body></html>");
    g.document = document as unknown as Document;
  }
  ensureImplementation(g.document);

  if (!g.DOMParser) {
    g.DOMParser = KindleDOMParser as unknown as typeof DOMParser;
  }

  if (!g.XMLSerializer) {
    g.XMLSerializer = class {
      serializeToString(node: {
        documentElement?: { outerHTML?: string };
        outerHTML?: string;
        toString(): string;
      }) {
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

/** Install linkedom once. Safe to call from Node, tests, and the Worker. */
export function installKindleDom(): void {
  const g = globalThis as GlobalDom;
  if (installed) {
    ensureShims(g);
    return;
  }
  if (installing) return;
  installing = true;
  try {
    ensureShims(g);
    installed = true;
  } finally {
    installing = false;
  }
}
