/** Below this many characters Readability's answer is not worth trusting. */
export const MIN_ARTICLE_CHARS = 250;

/**
 * Elements whose whole subtree is never narrated. `<sup>` is a footnote
 * reference ("hurricanes<sup>[1]</sup>") which glues a bare digit onto the
 * preceding word.
 */
export const DROP_TAGS = new Set([
  "script",
  "style",
  "noscript",
  "svg",
  "canvas",
  "iframe",
  "template",
  "nav",
  "footer",
  "aside",
  "form",
  "button",
  "head",
  "object",
  "embed",
  "link",
  "meta",
  "input",
  "select",
  "textarea",
  "dialog",
  "sup",
  "figure",
]);

/** Chrome whose class, id, or role says what it is. */
export const CHROME_ATTR =
  /\b(?:navbar|menu|footer|sidebar|breadcrumb|cookie|interlanguage|noprint|mw-portlet|vector-menu|vector-dropdown|site-header|site-footer|skip-link|lang-list|language-list|topbar|top-bar|trending|related-posts|related-articles|more-stories|more-from|byline|author-bio|newsletter|subscribe-box|promo|advert|ad-slot|sponsored|share-bar|sharebar|social-links|social-share|sharing-buttons|infobox|navbox|reflist|mw-editsection|mw-jump-link|catlinks|printfooter)\b/i;

export const CHROME_ROLES = new Set([
  "navigation",
  "contentinfo",
  "banner",
  "complementary",
  "search",
]);

export const HEADING_TAGS: Record<string, number> = { h1: 1, h2: 2, h3: 3, h4: 4, h5: 5, h6: 6 };

/** Elements that open a new paragraph. */
export const BLOCK_TAGS = new Set([
  "address",
  "article",
  "body",
  "dd",
  "div",
  "dl",
  "dt",
  "figcaption",
  "figure",
  "header",
  "html",
  "li",
  "main",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "tbody",
  "thead",
  "tr",
  "ul",
]);
