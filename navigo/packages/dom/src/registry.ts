import type { ElementHandle, Frame, Page } from "playwright";
import type {
  Action,
  AgentErrorCode,
  ExecutableAction,
} from "@repo/shared";
import type { ElementIdentity, ElementTarget } from "./types.js";

export interface TargetValidationSuccess {
  ok: true;
  target: ElementTarget;
}

export interface TargetValidationFailure {
  ok: false;
  code: AgentErrorCode;
  message: string;
}

export type TargetValidationResult =
  | TargetValidationSuccess
  | TargetValidationFailure;

export interface TargetSnapshot {
  identity: ElementIdentity;
  disabled: boolean;
  readOnly: boolean;
  scrollableX: boolean;
  scrollableY: boolean;
}

export interface TargetResolutionSuccess {
  ok: true;
  target: ElementTarget;
  snapshot: TargetSnapshot;
}

export type TargetResolution =
  | TargetResolutionSuccess
  | TargetValidationFailure;

/**
 * Bounded registry of exact Playwright element handles for one observation.
 * Only the latest observation's registry is retained; obsolete registries are
 * disposed by the agent.
 */
export class ElementTargetRegistry {
  readonly snapshotId: string;
  readonly page: Page;
  private readonly targets = new Map<number, ElementTarget>();
  private disposed = false;

  constructor(page: Page, snapshotId: string) {
    this.page = page;
    this.snapshotId = snapshotId;
  }

  add(target: ElementTarget): void {
    if (this.disposed) {
      throw new Error("Target registry has already been disposed.");
    }
    this.targets.set(target.index, target);
  }

  get(index: number): ElementTarget | undefined {
    return this.disposed ? undefined : this.targets.get(index);
  }

  has(index: number): boolean {
    return this.get(index) !== undefined;
  }

  indices(): number[] {
    return [...this.targets.keys()];
  }

  get size(): number {
    return this.targets.size;
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    const targets = [...this.targets.values()];
    this.targets.clear();
    await Promise.all(
      targets.map(async (target) => {
        try {
          await target.handle.dispose();
        } catch {
          // The page may already be closed; disposal is best-effort.
        }
      }),
    );
  }
}

function normalizeIdentityValue(
  value: string | null,
  maxLength: number,
): string | null {
  if (!value) {
    return null;
  }
  const normalized = value.replace(/\s+/g, " ").trim();
  if (!normalized) {
    return null;
  }
  return normalized.length > maxLength
    ? normalized.slice(0, maxLength)
    : normalized;
}

function identitiesEqual(
  left: ElementIdentity,
  right: ElementIdentity,
): boolean {
  return (
    left.tag === right.tag &&
    left.role === right.role &&
    left.accessibleName === right.accessibleName &&
    left.type === right.type &&
    left.href === right.href &&
    left.name === right.name &&
    left.contentEditable === right.contentEditable
  );
}

async function readTargetSnapshot(
  handle: ElementHandle<Element>,
  maxElementTextChars: number,
): Promise<TargetSnapshot> {
  return handle.evaluate((element, maxLength) => {
    const el = element as Element;
    const tag = el.tagName.toLowerCase();

    const normalize = (value: string | null | undefined): string | null => {
      if (!value) {
        return null;
      }
      const text = value.replace(/\s+/g, " ").trim();
      if (!text) {
        return null;
      }
      return text.length > maxLength ? text.slice(0, maxLength) : text;
    };

    const textOf = (node: Element): string | null =>
      normalize((node as HTMLElement).innerText ?? node.textContent);

    const implicitRole = (): string | null => {
      const explicit = normalize(el.getAttribute("role"));
      if (explicit) {
        return explicit.split(/\s+/)[0] ?? null;
      }

      if (tag === "a") {
        return el.hasAttribute("href") ? "link" : null;
      }
      if (tag === "button") {
        return "button";
      }
      if (tag === "textarea") {
        return "textbox";
      }
      if (tag === "select") {
        return (el as HTMLSelectElement).multiple ? "listbox" : "combobox";
      }
      if (tag === "input") {
        const type = (el as HTMLInputElement).type.toLowerCase();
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
      if ((el as HTMLElement).isContentEditable) {
        return "textbox";
      }
      return null;
    };

    const accessibleName = (): string | null => {
      const ariaLabel = normalize(el.getAttribute("aria-label"));
      if (ariaLabel) {
        return ariaLabel;
      }

      const labelledBy = el.getAttribute("aria-labelledby");
      if (labelledBy) {
        const root = el.getRootNode() as Document | ShadowRoot;
        const parts = labelledBy
          .split(/\s+/)
          .map((id) => {
            const ref =
              "getElementById" in root
                ? root.getElementById(id)
                : document.getElementById(id);
            return ref ? textOf(ref) : null;
          })
          .filter((value): value is string => Boolean(value));
        if (parts.length > 0) {
          return normalize(parts.join(" "));
        }
      }

      const labels = (el as HTMLInputElement).labels;
      if (labels && labels.length > 0) {
        const labelText = Array.from(labels)
          .map((label) => textOf(label))
          .filter((value): value is string => Boolean(value))
          .join(" ");
        if (labelText) {
          return normalize(labelText);
        }
      }

      const title = normalize(el.getAttribute("title"));
      if (title) {
        return title;
      }

      if (tag === "input" || tag === "textarea") {
        const placeholder = normalize(el.getAttribute("placeholder"));
        if (placeholder) {
          return placeholder;
        }
      }

      if (tag === "img") {
        const alt = normalize(el.getAttribute("alt"));
        if (alt) {
          return alt;
        }
      }

      return textOf(el);
    };

    const type =
      tag === "input"
        ? normalize((el as HTMLInputElement).type?.toLowerCase() ?? null)
        : normalize(el.getAttribute("type"));

    const href =
      tag === "a" && el.hasAttribute("href")
        ? normalize((el as HTMLAnchorElement).href)
        : null;

    const identity = {
      tag,
      role: implicitRole(),
      accessibleName: accessibleName(),
      type,
      href,
      name: normalize(el.getAttribute("name")),
      contentEditable: Boolean((el as HTMLElement).isContentEditable),
    };

    const disabled =
      ("disabled" in el && Boolean((el as HTMLInputElement).disabled)) ||
      el.getAttribute("aria-disabled") === "true";
    const readOnly =
      ("readOnly" in el && Boolean((el as HTMLInputElement).readOnly)) ||
      el.getAttribute("aria-readonly") === "true";

    return {
      identity,
      disabled,
      readOnly,
      scrollableX: el.scrollWidth > el.clientWidth + 1,
      scrollableY: el.scrollHeight > el.clientHeight + 1,
    };
  }, maxElementTextChars);
}

function isClickable(snapshot: TargetSnapshot): boolean {
  const { identity } = snapshot;
  if (snapshot.disabled) {
    return false;
  }
  if (
    identity.tag === "a" ||
    identity.tag === "button" ||
    identity.tag === "summary" ||
    identity.tag === "label" ||
    identity.tag === "select" ||
    identity.contentEditable
  ) {
    return true;
  }
  if (
    identity.tag === "input" &&
    [
      "button",
      "submit",
      "reset",
      "checkbox",
      "radio",
      "image",
      "file",
    ].includes(identity.type ?? "")
  ) {
    return true;
  }
  return (
    identity.role !== null &&
    [
      "button",
      "link",
      "checkbox",
      "radio",
      "tab",
      "menuitem",
      "menuitemcheckbox",
      "menuitemradio",
      "option",
      "switch",
      "treeitem",
    ].includes(identity.role)
  );
}

function isTypeable(snapshot: TargetSnapshot): boolean {
  const { identity } = snapshot;
  if (snapshot.disabled || snapshot.readOnly) {
    return false;
  }
  if (identity.tag === "textarea" || identity.contentEditable) {
    return true;
  }
  if (identity.tag === "input") {
    return ![
      "checkbox",
      "radio",
      "button",
      "submit",
      "reset",
      "file",
      "image",
      "hidden",
      "range",
      "color",
    ].includes(identity.type ?? "");
  }
  return (
    identity.role !== null &&
    ["textbox", "searchbox", "combobox", "spinbutton"].includes(
      identity.role,
    )
  );
}

function isSelectable(snapshot: TargetSnapshot): boolean {
  return (
    snapshot.identity.tag === "select" && !snapshot.disabled
  );
}

/**
 * Resolve and validate an indexed action against the exact observation that
 * produced the model's decision. This is intentionally conservative: any
 * ambiguity or identity change is reported instead of guessing a new target.
 */
export async function resolveValidatedTarget(
  registry: ElementTargetRegistry,
  index: number,
  options: {
    visibleIndices?: ReadonlySet<number>;
    maxElementTextChars?: number;
  } = {},
): Promise<TargetResolution> {
  if (options.visibleIndices && !options.visibleIndices.has(index)) {
    return {
      ok: false,
      code: "TARGET_NOT_FOUND",
      message:
        "The requested index was not included in the observation shown to the model. Choose an index from the latest observation.",
    };
  }

  if (registry.page.isClosed()) {
    return {
      ok: false,
      code: "BROWSER_CLOSED",
      message: "The browser page was closed before the action could run.",
    };
  }

  const target = registry.get(index);
  if (!target) {
    return {
      ok: false,
      code: "STALE_ELEMENT",
      message:
        "The target element is no longer part of the current observation. Observe the page again and choose a fresh index.",
    };
  }

  if (target.frame.isDetached()) {
    return {
      ok: false,
      code: "STALE_ELEMENT",
      message:
        "The frame containing the target was detached. Observe the page again and choose a fresh index.",
    };
  }

  let snapshot: TargetSnapshot;
  try {
    const attached = await target.handle.evaluate(
      (element) => (element as Element).isConnected,
    );
    if (!attached) {
      return {
        ok: false,
        code: "STALE_ELEMENT",
        message:
          "The target element was detached from the page. Observe the page again and choose a fresh index.",
      };
    }
    snapshot = await readTargetSnapshot(
      target.handle,
      options.maxElementTextChars ?? 300,
    );
  } catch {
    return {
      ok: false,
      code: "STALE_ELEMENT",
      message:
        "The target element could not be revalidated. Observe the page again and choose a fresh index.",
    };
  }

  if (!identitiesEqual(target.identity, snapshot.identity)) {
    return {
      ok: false,
      code: "STALE_ELEMENT",
      message:
        "The target element's identity changed after the observation. Observe the page again and choose a fresh index.",
    };
  }

  return { ok: true, target, snapshot };
}

export async function validateTarget(
  registry: ElementTargetRegistry,
  index: number,
  action: ExecutableAction,
  options: {
    visibleIndices?: ReadonlySet<number>;
    maxElementTextChars?: number;
  } = {},
): Promise<TargetValidationResult> {
  const resolution = await resolveValidatedTarget(registry, index, options);
  if (!resolution.ok) {
    return resolution;
  }

  const { snapshot } = resolution;

  switch (action.type) {
    case "click":
      if (!isClickable(snapshot)) {
        return {
          ok: false,
          code: "ACTION_INVALID",
          message: "The target is not a clickable element.",
        };
      }
      break;
    case "type":
      if (!isTypeable(snapshot)) {
        return {
          ok: false,
          code: "ACTION_INVALID",
          message:
            "The target is not an editable text field, or it is disabled/read-only.",
        };
      }
      break;
    case "press":
      if (snapshot.disabled) {
        return {
          ok: false,
          code: "ACTION_INVALID",
          message: "The target is disabled.",
        };
      }
      break;
    case "select":
      if (!isSelectable(snapshot)) {
        return {
          ok: false,
          code: "ACTION_INVALID",
          message: "The target is not an enabled native select control.",
        };
      }
      break;
    case "scroll":
      if (
        (action.direction === "up" || action.direction === "down") &&
        !snapshot.scrollableY
      ) {
        return {
          ok: false,
          code: "ACTION_INVALID",
          message: "The target is not vertically scrollable.",
        };
      }
      if (
        (action.direction === "left" || action.direction === "right") &&
        !snapshot.scrollableX
      ) {
        return {
          ok: false,
          code: "ACTION_INVALID",
          message: "The target is not horizontally scrollable.",
        };
      }
      break;
    case "hover":
      break;
  }

  return { ok: true, target: resolution.target };
}

export function isIndexedAction(action: Action): action is Extract<
  Action,
  { index: number }
> {
  return (
    action.type === "click" ||
    action.type === "type" ||
    action.type === "press" ||
    action.type === "select" ||
    action.type === "hover" ||
    (action.type === "scroll" && action.index !== undefined)
  );
}

export type { ElementIdentity, ElementTarget };
