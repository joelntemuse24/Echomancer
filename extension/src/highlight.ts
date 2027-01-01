export interface Run {
  node: Text;
  offset: number;
  start: number;
  value: string;
}

export interface Passage {
  readonly mode: "selection" | "article" | "fallback";
  readonly text: string;
  /** Half-open UTF-16 offsets in text. A synthetic title has no DOM range. */
  ranges(start: number, end: number): Range[];
  highlight(start: number, end: number): boolean;
  dispose(): void;
}

export function bindPassage(doc: Document, mode: Passage["mode"], text: string, runs: Run[]): Passage {
  const view = doc.defaultView!;
  const name = `sonalit-${crypto.getRandomValues(new Uint32Array(2)).join("-")}`;
  let sheet: CSSStyleSheet | undefined;
  let active: Run[] = [];
  const windows = Array.from(new Set([view, window]), win => ({
    win,
    navigation: (win as Window & { navigation?: EventTarget }).navigation,
    url: win.location.href,
  }));
  const observer = new view.MutationObserver(() => {
    if (!active.every(valid)) dispose();
  });
  function valid(run: Run) {
    return run.node.isConnected && run.node.ownerDocument === doc && run.node.data.startsWith(run.value, run.offset);
  }
  function dispose() {
    observer.disconnect();
    if (sheet) {
      view.CSS.highlights.delete(name);
      doc.adoptedStyleSheets = doc.adoptedStyleSheets.filter(item => item !== sheet);
      sheet = undefined;
    }
    active = [];
    runs = [];
    for (const { win, navigation } of windows) {
      win.removeEventListener("pagehide", dispose);
      win.removeEventListener("popstate", dispose);
      win.removeEventListener("hashchange", dispose);
      navigation?.removeEventListener("currententrychange", onNavigation);
    }
  }
  function onNavigation() {
    if (windows.some(({ win, url }) => win.location.href !== url)) dispose();
  }
  for (const { win, navigation } of windows) {
    win.addEventListener("pagehide", dispose);
    win.addEventListener("popstate", dispose);
    win.addEventListener("hashchange", dispose);
    navigation?.addEventListener("currententrychange", onNavigation);
  }
  function overlapping(start: number, end: number) {
    if (!(0 <= start && start < end && end <= text.length)) return [];
    let lo = 0, hi = runs.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (runs[mid]!.start + runs[mid]!.value.length <= start) lo = mid + 1;
      else hi = mid;
    }
    let last = lo;
    while (last < runs.length && runs[last]!.start < end) last++;
    const found = runs.slice(lo, last);
    return found.every(valid) ? found : [];
  }
  function ranges(start: number, end: number) {
    const result: Range[] = [];
    for (const run of overlapping(start, end)) {
      let range = result.at(-1);
      if (!range || range.startContainer !== run.node) {
        range = doc.createRange();
        range.setStart(run.node, run.offset + Math.max(0, start - run.start));
        result.push(range);
      }
      range.setEnd(run.node, run.offset + Math.min(run.value.length, end - run.start));
    }
    return result;
  }
  function highlight(start: number, end: number) {
    if (!view.CSS?.highlights || !view.Highlight) return false;
    const next = ranges(start, end);
    if (!next.length) {
      view.CSS.highlights.delete(name);
      active = [];
      return false;
    }
    if (!sheet) {
      sheet = new view.CSSStyleSheet();
      sheet.replaceSync(`::highlight(${name}) { background-color: Highlight; color: HighlightText; }`);
      doc.adoptedStyleSheets.push(sheet);
      observer.observe(doc, { subtree: true, characterData: true, childList: true });
    }
    active = overlapping(start, end);
    const mark = new view.Highlight();
    for (const range of next) mark.add(range);
    view.CSS.highlights.set(name, mark);
    return true;
  }
  return { mode, text, ranges, highlight, dispose };
}
