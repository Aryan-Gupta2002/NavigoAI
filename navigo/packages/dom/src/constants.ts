/**
 * Semantic and accessibility-oriented candidates. Deliberately excludes bare
 * div/span nodes and generic click handlers so ordinary layout containers are
 * not presented as actionable targets.
 */
export const INTERACTIVE_SELECTOR = [
  "a[href]",
  "button",
  "input:not([type='hidden'])",
  "textarea",
  "select",
  "[contenteditable='']",
  "[contenteditable='true']",
  "[contenteditable='plaintext-only']",
  "[role='button']",
  "[role='link']",
  "[role='textbox']",
  "[role='searchbox']",
  "[role='combobox']",
  "[role='checkbox']",
  "[role='radio']",
  "[role='menuitem']",
  "[role='menuitemcheckbox']",
  "[role='menuitemradio']",
  "[role='tab']",
  "[role='option']",
  "[role='switch']",
  "[role='slider']",
  "[role='spinbutton']",
  "[role='treeitem']",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

export const SEMANTIC_TEXT_SELECTOR = [
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "li",
  "td",
  "th",
  "label",
  "blockquote",
  "figcaption",
  "dd",
  "dt",
  "summary",
  "caption",
  "[role='heading']",
  "[role='paragraph']",
  "[role='listitem']",
  "[role='cell']",
  "[role='status']",
  "[role='alert']",
  "[role='note']",
].join(",");

export const SKIP_TEXT_SELECTOR = [
  "nav",
  "footer",
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "canvas",
  "head",
  "[role='navigation']",
  "[aria-hidden='true']",
].join(",");

export const DEFAULT_MAX_CANDIDATES_PER_FRAME = 800;
export const DEFAULT_MAX_TOTAL_CANDIDATES = 2_000;
