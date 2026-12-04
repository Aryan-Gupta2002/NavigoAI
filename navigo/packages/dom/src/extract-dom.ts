import type { ElementHandle, Frame, Page } from "playwright";
import {
  DEFAULT_OBSERVATION_BOUNDS,
  type ObservedElement,
  type ObservedElementOption,
  type ObservationBounds,
  type ScrollState,
} from "@repo/shared";
import {
  DEFAULT_MAX_CANDIDATES_PER_FRAME,
  DEFAULT_MAX_TOTAL_CANDIDATES,
  INTERACTIVE_SELECTOR,
  SEMANTIC_TEXT_SELECTOR,
  SKIP_TEXT_SELECTOR,
} from "./constants.js";
import { ElementTargetRegistry } from "./registry.js";
import type {
  ElementIdentity,
  ExtractDomOptions,
  ExtractedDOM,
  FrameExtraction,
} from "./types.js";

interface EvaluationArgs {
  selector: string;
  textSelector: string;
  skipSelector: string;
  snapshotId: string;
  startIndex: number;
  maxCandidates: number;
  maxElementTextChars: number;
  maxSelectOptions: number;
  maxPageTextChars: number;
}

interface RawElement {
  observed: ObservedElement;
  identity: ElementIdentity;
}

interface RawFrameExtraction {
  title: string;
  frameUrl: string;
  elements: RawElement[];
  textLines: string[];
  scroll: ScrollState;
}

let snapshotCounter = 0;

function nextSnapshotId(): string {
  snapshotCounter += 1;
  return `nvg-${Date.now().toString(36)}-${snapshotCounter.toString(36)}`;
}

/**
 * Runs inside the page/frame. It must be self-contained because Playwright
 * serializes it; it only receives the argument object.
 */
function extractFrameInPage(args: EvaluationArgs): RawFrameExtraction {
  const {
    selector,
    textSelector,
    skipSelector,
    snapshotId,
    startIndex,
    maxCandidates,
    maxElementTextChars,
    maxSelectOptions,
    maxPageTextChars,
  } = args;

  const normalize = (value: string | null | undefined): string => {
    if (!value) {
      return "";
    }
    return value.replace(/\s+/g, " ").trim();
  };

  const bounded = (value: string | null | undefined, max: number): string => {
    const normalized = normalize(value);
    return normalized.length > max
      ? normalized.slice(0, max)
      : normalized;
  };

  const textOf = (element: Element): string => {
    const inner = (element as HTMLElement).innerText;
    return normalize(typeof inner === "string" ? inner : element.textContent);
  };

  const roots: Array<Document | ShadowRoot> = [];
  const seenRoots = new Set<Node>();

  const collectRoots = (root: Document | ShadowRoot): void => {
    if (seenRoots.has(root)) {
      return;
    }
    seenRoots.add(root);
    roots.push(root);

    const walker = document.createTreeWalker(
      root as unknown as Node,
      NodeFilter.SHOW_ELEMENT,
    );
    let node = walker.nextNode();
    while (node) {
      const element = node as Element;
      if (element.shadowRoot) {
        collectRoots(element.shadowRoot);
      }
      node = walker.nextNode();
    }
  };

  collectRoots(document);

  for (const root of roots) {
    root
      .querySelectorAll("[data-navigo-ref]")
      .forEach((element) => element.removeAttribute("data-navigo-ref"));
  }

  const hasHiddenAncestor = (element: Element): boolean => {
    let node: Node | null = element;
    while (node) {
      if (node.nodeType === Node.ELEMENT_NODE) {
        const current = node as Element;
        if (
          current.getAttribute("aria-hidden") === "true" ||
          (current as HTMLElement).inert
        ) {
          return true;
        }
      }
      const host: Element | null = (node as ShadowRoot).host ?? null;
      node = host ?? node.parentNode;
    }
    return false;
  };

  const isRendered = (element: Element): boolean => {
    const rects = element.getClientRects();
    let hasBox = false;
    for (const rect of Array.from(rects)) {
      if (rect.width > 0 && rect.height > 0) {
        hasBox = true;
        break;
      }
    }
    if (!hasBox) {
      return false;
    }

    const style = getComputedStyle(element);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      style.visibility === "collapse"
    ) {
      return false;
    }

    return !hasHiddenAncestor(element);
  };

  const isInViewport = (element: Element): boolean => {
    const rect = element.getBoundingClientRect();
    return (
      rect.bottom > 0 &&
      rect.right > 0 &&
      rect.top < window.innerHeight &&
      rect.left < window.innerWidth
    );
  };

  const hasInteractiveAncestor = (element: Element): boolean => {
    let node: Node | null = element.parentNode;
    while (node) {
      if (node.nodeType === Node.ELEMENT_NODE) {
        const parent = node as Element;
        if (parent.matches(selector)) {
          return true;
        }
      }
      const host: Element | null = (node as ShadowRoot).host ?? null;
      node = host ?? node.parentNode;
    }
    return false;
  };

  const implicitRole = (element: Element): string | null => {
    const explicit = normalize(element.getAttribute("role"));
    if (explicit) {
      return explicit.split(/\s+/)[0] ?? null;
    }

    const tag = element.tagName.toLowerCase();
    if (tag === "a") {
      return element.hasAttribute("href") ? "link" : null;
    }
    if (tag === "button") {
      return "button";
    }
    if (tag === "textarea") {
      return "textbox";
    }
    if (tag === "select") {
      return (element as HTMLSelectElement).multiple
        ? "listbox"
        : "combobox";
    }
    if (tag === "input") {
      const type = (element as HTMLInputElement).type.toLowerCase();
      switch (type) {
        case "checkbox":
          return "checkbox";
        case "radio":
          return "radio";
        case "range":
          return "slider";
        case "number":
          return "spinbutton";
        case "search":
          return "searchbox";
        case "submit":
        case "button":
        case "reset":
        case "image":
          return "button";
        case "hidden":
          return null;
        default:
          return "textbox";
      }
    }
    if ((element as HTMLElement).isContentEditable) {
      return "textbox";
    }
    return null;
  };

  const accessibleName = (element: Element): string => {
    const ariaLabel = normalize(element.getAttribute("aria-label"));
    if (ariaLabel) {
      return bounded(ariaLabel, maxElementTextChars);
    }

    const labelledBy = element.getAttribute("aria-labelledby");
    if (labelledBy) {
      const root = element.getRootNode() as Document | ShadowRoot;
      const parts = labelledBy
        .split(/\s+/)
        .map((id) => {
          const ref =
            "getElementById" in root
              ? root.getElementById(id)
              : document.getElementById(id);
          return ref ? textOf(ref) : "";
        })
        .filter((value) => value !== "");
      if (parts.length > 0) {
        return bounded(parts.join(" "), maxElementTextChars);
      }
    }

    const labels = (element as HTMLInputElement).labels;
    if (labels && labels.length > 0) {
      const labelText = Array.from(labels)
        .map((label) => textOf(label))
        .filter((value) => value !== "")
        .join(" ");
      if (labelText) {
        return bounded(labelText, maxElementTextChars);
      }
    }

    const title = normalize(element.getAttribute("title"));
    if (title) {
      return bounded(title, maxElementTextChars);
    }

    const tag = element.tagName.toLowerCase();
    if (tag === "input" || tag === "textarea") {
      const placeholder = normalize(element.getAttribute("placeholder"));
      if (placeholder) {
        return bounded(placeholder, maxElementTextChars);
      }
    }

    if (tag === "img") {
      const alt = normalize(element.getAttribute("alt"));
      if (alt) {
        return bounded(alt, maxElementTextChars);
      }
    }

    return bounded(textOf(element), maxElementTextChars);
  };

  const buildObserved = (element: Element): RawElement | null => {
    if (!isRendered(element) || hasInteractiveAncestor(element)) {
      return null;
    }

    const tag = element.tagName.toLowerCase();
    const type =
      tag === "input"
        ? normalize((element as HTMLInputElement).type?.toLowerCase() ?? "")
        : normalize(element.getAttribute("type"));
    const name = bounded(element.getAttribute("name"), maxElementTextChars);
    const placeholder = normalize(element.getAttribute("placeholder"));
    const href =
      tag === "a" && element.hasAttribute("href")
        ? bounded((element as HTMLAnchorElement).href, maxElementTextChars)
        : "";

    let text = "";
    let options: ObservedElementOption[] | undefined;

    if (tag === "select") {
      const select = element as HTMLSelectElement;
      const selectedOption = select.selectedOptions[0];
      text = bounded(
        selectedOption?.label || selectedOption?.text || "",
        maxElementTextChars,
      );
      options = Array.from(select.options)
        .slice(0, maxSelectOptions)
        .map((option) => ({
          label: bounded(option.label || option.text, maxElementTextChars),
          value: bounded(option.value, maxElementTextChars),
          selected: option.selected,
          ...(option.disabled ? { disabled: true } : {}),
        }));
    } else {
      text = bounded(textOf(element), maxElementTextChars);
    }

    let value: string | undefined;
    if (tag === "input") {
      const input = element as HTMLInputElement;
      if (input.type !== "password" && input.type !== "hidden") {
        value = bounded(input.value, maxElementTextChars) || undefined;
      }
    } else if (tag === "textarea") {
      value =
        bounded((element as HTMLTextAreaElement).value, maxElementTextChars) ||
        undefined;
    } else if (tag === "select") {
      value =
        bounded((element as HTMLSelectElement).value, maxElementTextChars) ||
        undefined;
    }

    const checked =
      "checked" in element &&
      typeof (element as HTMLInputElement).checked === "boolean"
        ? (element as HTMLInputElement).checked
        : undefined;

    const expandedAttribute = element.getAttribute("aria-expanded");
    const expanded =
      expandedAttribute === "true"
        ? true
        : expandedAttribute === "false"
          ? false
          : undefined;

    const selectedAttribute = element.getAttribute("aria-selected");
    const selected =
      selectedAttribute === "true"
        ? true
        : selectedAttribute === "false"
          ? false
          : "selected" in element &&
              typeof (element as HTMLOptionElement).selected === "boolean"
            ? (element as HTMLOptionElement).selected
            : undefined;

    const disabled =
      ("disabled" in element &&
        Boolean((element as HTMLInputElement).disabled)) ||
      element.getAttribute("aria-disabled") === "true";

    const readOnly =
      ("readOnly" in element &&
        Boolean((element as HTMLInputElement).readOnly)) ||
      element.getAttribute("aria-readonly") === "true";

    const accessible = accessibleName(element);
    const role = implicitRole(element);
    const contentEditable = Boolean(
      (element as HTMLElement).isContentEditable,
    );

    return {
      observed: {
        index: -1,
        tag,
        ...(role ? { role } : {}),
        ...(text ? { text } : {}),
        ...(accessible ? { accessibleName: accessible } : {}),
        ...(type ? { type } : {}),
        ...(placeholder ? { placeholder } : {}),
        ...(name ? { name } : {}),
        ...(value !== undefined ? { value } : {}),
        ...(href ? { href } : {}),
        ...(disabled ? { disabled: true } : {}),
        ...(readOnly ? { readOnly: true } : {}),
        ...(checked !== undefined ? { checked } : {}),
        ...(expanded !== undefined ? { expanded } : {}),
        ...(selected !== undefined ? { selected } : {}),
        inViewport: isInViewport(element),
        ...(options ? { options } : {}),
      },
      identity: {
        tag,
        role,
        accessibleName: accessible || null,
        type: type || null,
        href: href || null,
        name: name || null,
        contentEditable,
      },
    };
  };

  const candidates: Element[] = [];
  const seenCandidates = new Set<Element>();

  for (const root of roots) {
    for (const element of Array.from(root.querySelectorAll(selector))) {
      if (seenCandidates.has(element)) {
        continue;
      }
      seenCandidates.add(element);
      candidates.push(element);
    }
  }

  const extracted: RawElement[] = [];

  for (const element of candidates) {
    if (extracted.length >= maxCandidates) {
      break;
    }

    const observed = buildObserved(element);
    if (!observed) {
      continue;
    }

    const index = startIndex + extracted.length;
    observed.observed.index = index;
    element.setAttribute("data-navigo-ref", `${snapshotId}:${index}`);
    extracted.push(observed);
  }

  const textLines: string[] = [];
  const seenLines = new Map<string, number>();
  let textChars = 0;

  const pushLine = (raw: string | null | undefined): void => {
    const line = normalize(raw);
    if (!line) {
      return;
    }
    const clipped =
      line.length > maxElementTextChars
        ? line.slice(0, maxElementTextChars)
        : line;
    const count = seenLines.get(clipped) ?? 0;
    if (count >= 2) {
      return;
    }
    seenLines.set(clipped, count + 1);

    if (textChars + clipped.length + 1 > maxPageTextChars) {
      return;
    }

    textLines.push(clipped);
    textChars += clipped.length + 1;
  };

  for (const root of roots) {
    for (const element of Array.from(
      root.querySelectorAll(textSelector),
    )) {
      if (textChars >= maxPageTextChars) {
        break;
      }
      if (!isRendered(element) || element.closest(skipSelector)) {
        continue;
      }
      pushLine(textOf(element));
    }
    if (textChars >= maxPageTextChars) {
      break;
    }
  }

  if (textChars < maxPageTextChars) {
    for (const root of roots) {
      if (textChars >= maxPageTextChars) {
        break;
      }
      const walker = document.createTreeWalker(
        root as unknown as Node,
        NodeFilter.SHOW_TEXT,
      );
      let node = walker.nextNode();
      while (node && textChars < maxPageTextChars) {
        const parent = node.parentElement;
        if (
          parent &&
          !parent.closest(skipSelector) &&
          !parent.closest(selector) &&
          isRendered(parent)
        ) {
          const text = normalize(node.nodeValue);
          if (text.length >= 3) {
            pushLine(text);
          }
        }
        node = walker.nextNode();
      }
    }
  }

  const documentElement = document.documentElement;
  const body = document.body;
  const documentHeight = Math.max(
    documentElement.scrollHeight,
    body?.scrollHeight ?? 0,
    window.innerHeight,
  );
  const documentWidth = Math.max(
    documentElement.scrollWidth,
    body?.scrollWidth ?? 0,
    window.innerWidth,
  );

  return {
    title: document.title,
    frameUrl: location.href,
    elements: extracted,
    textLines,
    scroll: {
      x: window.scrollX,
      y: window.scrollY,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      documentWidth,
      documentHeight,
      canScrollUp: window.scrollY > 0,
      canScrollDown:
        window.scrollY + window.innerHeight < documentHeight - 1,
    },
  };
}

function elementScore(element: ObservedElement): number {
  let score = 0;
  const tag = element.tag.toLowerCase();
  const role = element.role ?? "";

  if (element.inViewport) {
    score += 100;
  }

  if (
    tag === "input" ||
    tag === "textarea" ||
    tag === "select" ||
    ["textbox", "searchbox", "combobox", "checkbox", "radio", "spinbutton"].includes(
      role,
    )
  ) {
    score += 40;
  }

  if (
    tag === "button" ||
    tag === "a" ||
    ["button", "link", "tab", "menuitem", "switch"].includes(role)
  ) {
    score += 30;
  }

  if (element.accessibleName) {
    score += 15;
  }
  if (element.text) {
    score += 10;
  }
  if (element.options && element.options.length > 0) {
    score += 10;
  }
  if (element.disabled) {
    score -= 20;
  }
  if (element.readOnly) {
    score -= 5;
  }

  return score;
}

function prioritize<T extends { observed: ObservedElement }>(
  items: T[],
  maxElements: number,
): T[] {
  return [...items]
    .sort((left, right) => {
      const scoreDelta =
        elementScore(right.observed) - elementScore(left.observed);
      if (scoreDelta !== 0) {
        return scoreDelta;
      }
      return left.observed.index - right.observed.index;
    })
    .slice(0, maxElements);
}

function defaultScrollState(): ScrollState {
  return {
    x: 0,
    y: 0,
    viewportWidth: 0,
    viewportHeight: 0,
    documentWidth: 0,
    documentHeight: 0,
    canScrollUp: false,
    canScrollDown: false,
  };
}

/**
 * Extract a bounded, relevance-aware observation with a private registry that
 * maps each visible index to an exact Playwright element handle.
 */
export async function extractDOM(
  page: Page,
  options: ExtractDomOptions = {},
): Promise<ExtractedDOM> {
  const bounds: ObservationBounds = {
    ...DEFAULT_OBSERVATION_BOUNDS,
    ...options.bounds,
  };
  const snapshotId = nextSnapshotId();
  const registry = new ElementTargetRegistry(page, snapshotId);
  const frames = page.frames();
  const maxPerFrame =
    options.maxCandidatesPerFrame ?? DEFAULT_MAX_CANDIDATES_PER_FRAME;
  const maxTotal =
    options.maxTotalCandidates ?? DEFAULT_MAX_TOTAL_CANDIDATES;

  const all: Array<{
    observed: ObservedElement;
    identity: ElementIdentity;
    frame: Frame;
    frameId: string;
  }> = [];
  const rawTextLines: string[] = [];

  let title = "";
  let scroll: ScrollState | undefined;
  let frameErrors = 0;
  let startIndex = 0;

  for (let frameIndex = 0; frameIndex < frames.length; frameIndex++) {
    if (startIndex >= maxTotal) {
      break;
    }

    const frame = frames[frameIndex];
    if (!frame) {
      continue;
    }

    const remaining = maxTotal - startIndex;
    let result: RawFrameExtraction;

    try {
      result = await frame.evaluate(extractFrameInPage, {
        selector: INTERACTIVE_SELECTOR,
        textSelector: SEMANTIC_TEXT_SELECTOR,
        skipSelector: SKIP_TEXT_SELECTOR,
        snapshotId,
        startIndex,
        maxCandidates: Math.min(maxPerFrame, remaining),
        maxElementTextChars: bounds.maxElementTextChars,
        maxSelectOptions: bounds.maxSelectOptions,
        maxPageTextChars: bounds.maxPageTextChars,
      } satisfies EvaluationArgs);
    } catch {
      frameErrors += 1;
      continue;
    }

    if (frameIndex === 0) {
      title = result.title;
      scroll = result.scroll;
    } else if (!title) {
      title = result.title;
    }

    rawTextLines.push(...result.textLines);

    const frameId = frameIndex === 0 ? "main" : `frame-${frameIndex}`;
    for (const item of result.elements) {
      all.push({
        observed: item.observed,
        identity: item.identity,
        frame,
        frameId,
      });
    }

    startIndex += result.elements.length;
  }

  const selected = prioritize(all, bounds.maxElements);

  const mergedText: string[] = [];
  const seenLines = new Map<string, number>();
  let textChars = 0;
  let textTruncated = false;

  for (const rawLine of rawTextLines) {
    const line = rawLine.replace(/\s+/g, " ").trim();
    if (!line) {
      continue;
    }
    const count = seenLines.get(line) ?? 0;
    if (count >= 2) {
      continue;
    }
    seenLines.set(line, count + 1);

    if (textChars + line.length + 1 > bounds.maxPageTextChars) {
      textTruncated = true;
      break;
    }
    mergedText.push(line);
    textChars += line.length + 1;
  }

  const elements: ObservedElement[] = [];
  let handleFailures = 0;

  for (const item of selected) {
    const ref = `[data-navigo-ref="${snapshotId}:${item.observed.index}"]`;
    let handle: ElementHandle<Element> | null = null;

    try {
      handle = (await item.frame.$(ref)) as ElementHandle<Element> | null;
    } catch {
      handle = null;
    }

    if (!handle) {
      handleFailures += 1;
      continue;
    }

    registry.add({
      index: item.observed.index,
      frame: item.frame,
      frameId: item.frameId,
      handle,
      identity: item.identity,
    });

    elements.push({
      ...item.observed,
      frameId: item.frameId,
    });
  }

  const omittedElementCount = all.length - elements.length;
  const truncated =
    omittedElementCount > 0 || textTruncated || handleFailures > 0;

  let url: string | null = null;
  try {
    url = page.url();
  } catch {
    url = null;
  }

  return {
    title,
    url,
    elements,
    pageText: mergedText.join("\n"),
    scroll: scroll ?? defaultScrollState(),
    snapshotId,
    truncated,
    omittedElementCount,
    frameCount: frames.length,
    frameErrors,
    registry,
  };
}

export type { ExtractedDOM };
export type { FrameExtraction };
