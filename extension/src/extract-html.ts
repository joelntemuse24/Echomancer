import { Readability } from "@mozilla/readability";
import {
  BLOCK_TAGS, CHROME_ATTR, CHROME_ROLES, DROP_TAGS, MIN_ARTICLE_CHARS,
} from "../../src/lib/html-rules";
import { type Passage, type Run, bindPassage } from "./highlight";

export type { Passage } from "./highlight";

function selected(doc: Document): Passage | null {
  const focus = doc.activeElement;
  if (focus?.matches("textarea,input")) {
    const field = focus as HTMLInputElement | HTMLTextAreaElement;
    const { selectionStart, selectionEnd } = field;
    if (selectionStart !== null && selectionEnd !== null && selectionStart !== selectionEnd) {
      const text = field.value.slice(selectionStart, selectionEnd);
      return text.trim() ? bindPassage(doc, "selection", text, []) : null;
    }
  }
  const selection = doc.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  if (range.commonAncestorContainer.getRootNode() !== doc) return null;
  // Chromium includes rendered paragraph breaks here; Range.toString() does not.
  const text = selection.toString();
  if (!text.trim()) return null;
  const runs: Run[] = [];
  const root = range.commonAncestorContainer;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: node => range.intersectsNode(node) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT,
  });
  let cursor = 0;
  for (let n = root.nodeType === Node.TEXT_NODE ? root : walker.nextNode(); n; n = walker.nextNode()) {
    const node = n as Text;
    if (node.parentElement?.closest("script,style,textarea,select,input,[hidden]")) continue;
    const start = node === range.startContainer ? range.startOffset : 0;
    const end = node === range.endContainer ? range.endOffset : node.length;
    for (const match of node.data.slice(start, end).matchAll(/\S+/g)) {
      while (/\s/.test(text.charAt(cursor))) cursor++;
      if (!text.startsWith(match[0], cursor)) continue;
      runs.push({ node, offset: start + match.index, start: cursor, value: match[0] });
      cursor += match[0].length;
    }
  }
  return bindPassage(doc, "selection", text, runs);
}

function visible(element: Element) {
  const style = element.ownerDocument.defaultView!.getComputedStyle(element);
  return !element.matches('[hidden],[inert],[aria-hidden="true" i]') &&
    style.display !== "none" && style.visibility === "visible" && style.opacity !== "0" &&
    style.contentVisibility !== "hidden";
}

function excluded(el: Element) {
  if (DROP_TAGS.has(el.localName) || !visible(el)) return true;
  if (el.matches('menu,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="menu"],[role="button"],[data-ad-slot],[aria-label="advertisement" i]')) return true;
  if (el.localName === "body") return false;
  const labels = `${el.getAttribute("class")} ${el.id}`;
  return CHROME_ROLES.has(el.getAttribute("role")?.toLowerCase() ?? "") ||
    CHROME_ATTR.test(labels) || /\b(?:ads?|advertisements?|adverts?|advertising|adsbygoogle)\b/i.test(labels);
}

// Readability can reparse its clone and replace nodes. Keep stable source IDs
// only on that clone, so even identical paragraphs have distinct targets.
function article(doc: Document): Passage | null {
  if (!doc.body || excluded(doc.body) || !visible(doc.documentElement)) return null;
  const copy = doc.cloneNode(true) as Document;
  const sources: Text[] = [];
  function prepare(original: Element, clone: Element) {
    clone.removeAttribute("data-sonalit-source");
    // A closed disclosure renders only its first direct summary, not even bare text.
    const closed = original.matches("details:not([open])");
    const summary = closed ? original.querySelector(":scope > summary") : null;
    const children = Array.from(clone.childNodes);
    original.childNodes.forEach((child, i) => {
      const target = children[i]!;
      if (closed && child !== summary) target.remove();
      else if (child.nodeType === Node.ELEMENT_NODE) {
        if (excluded(child as Element)) target.remove();
        else prepare(child as Element, target as Element);
      } else if (child.nodeType === Node.TEXT_NODE && child.textContent?.trim()) {
        const span = copy.createElement("span");
        span.dataset.sonalitSource = String(sources.push(child as Text) - 1);
        target.replaceWith(span);
        span.append(target);
      }
    });
  }
  prepare(doc.body, copy.body);
  const fallback = copy.body.cloneNode(true) as HTMLElement;
  const heading = fallback.querySelector("article h1, main h1") ?? fallback.querySelector("h1");
  let title = doc.title;
  let region: Element | null = null;
  try {
    const result = new Readability<Element>(copy, {
      charThreshold: MIN_ARTICLE_CHARS, serializer: node => node as Element, disableJSONLD: true,
    }).parse();
    if (result?.content && (result.length ?? 0) >= MIN_ARTICLE_CHARS) {
      region = result.content;
      title = result.title || title;
    }
  } catch { /* Malformed documents can still have a useful main region. */ }
  const main = region ?? fallback.querySelector('main,[role="main"]') ?? fallback.querySelector("article") ?? fallback;
  if (!Array.from(main.querySelectorAll("[data-sonalit-source]")).some(el => !el.closest("a,h1,h2,h3,h4,h5,h6"))) return null;
  const runs: Run[] = [];
  let text = "";
  let space = "";
  function walk(el: Element) {
    const id = el.getAttribute("data-sonalit-source");
    if (id !== null) {
      const node = sources[Number(id)];
      if (!node) return;
      for (const match of node.data.matchAll(/\s+|\S+/g)) {
        if (!match[0].trim()) { space ||= " "; continue; }
        if (text) text += space;
        space = "";
        runs.push({ node, offset: match.index, start: text.length, value: match[0] });
        text += match[0];
      }
      return;
    }
    const block = BLOCK_TAGS.has(el.localName) || el.matches("h1,h2,h3,h4,h5,h6,blockquote,hr,details,summary");
    if (block) space = "\n\n";
    if (el.matches("br,td,th")) space ||= " ";
    for (const child of el.childNodes) {
      if (child.nodeType === Node.ELEMENT_NODE) walk(child as Element);
      else if (child.nodeType === Node.TEXT_NODE && child.textContent) space ||= " ";
    }
    if (block) space = "\n\n";
  }
  const normalized = (heading?.textContent || title).trim().replace(/\s+/g, " ");
  if (normalized && !main.textContent?.trim().replace(/\s+/g, " ").startsWith(normalized)) {
    if (heading) walk(heading);
    else text = normalized;
    space = "\n\n";
  }
  walk(main);
  return runs.length ? bindPassage(doc, region ? "article" : "fallback", text, runs) : null;
}

function visibleFrame(frame: Element) {
  for (let el: Element | null = frame; el; el = el.parentElement) {
    if (!visible(el)) return false;
    const parent: Element | null = el.parentElement;
    if (parent?.matches("details:not([open])") && parent.querySelector(":scope > summary") !== el) return false;
  }
  return true;
}

/** Invoke synchronously on user intent, before moving focus to the player. */
export function extractHtml(doc: Document): Passage | null {
  // Inactive frames keep their own selections even after focus has moved away.
  let source = doc;
  while (source.activeElement?.localName === "iframe") {
    const frame = source.activeElement as HTMLIFrameElement;
    if (!visibleFrame(frame)) return article(doc);
    if (!frame.contentDocument) return null;
    source = frame.contentDocument;
  }
  if (source.activeElement?.matches('input[type="password" i]')) return null;
  return selected(source) ?? article(doc);
}
