/**
 * Browser globals the vendored foliate-js MOBI parser expects.
 *
 * Node and the extract Worker have no `document` / `DOMParser`. `linkedom`
 * already parses EPUB and HTML in this repo, so the Kindle path reuses it
 * instead of adding a second DOM.
 */

import { parseHTML } from "linkedom";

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

/** Install linkedom once. Safe to call from Node, tests, and the Worker. */
export function installKindleDom(): void {
  if (installed) return;
  const g = globalThis as GlobalDom;
  const { document } = parseHTML("<!doctype html><html><head></head><body></body></html>");
  if (!g.document) g.document = document as unknown as Document;

  if (!g.DOMParser) {
    g.DOMParser = class {
      parseFromString(markup: string, mimeType: string) {
        void mimeType;
        const source = markup && markup.trim() ? markup : "<html></html>";
        const parsed = parseHTML(
          /<html[\s>]/i.test(source)
            ? source
            : `<!doctype html><html><head></head><body>${source}</body></html>`
        );
        return parsed.document;
      }
    } as unknown as typeof DOMParser;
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

  installed = true;
}
