import type { ElementHandle, Locator, Page } from "playwright";
import { INTERACTIVE_SELECTOR } from "@repo/dom";
import {
  validateTarget,
  type ElementTargetRegistry,
} from "@repo/dom";
import {
  ActionExecutionError,
  isAllowedNavigationUrl,
  type Action,
  type ExecutableAction,
} from "@repo/shared";
import { checkUrlAllowed, getNetworkPolicy } from "./network-policy.js";
import { synchronizePage } from "./sync.js";

export type { Action, ExecutableAction } from "@repo/shared";

export interface ExecuteActionOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Exact snapshot registry for stale-target protection. */
  targets?: ElementTargetRegistry;
  /** Indices actually included in the model's observation context. */
  visibleIndices?: ReadonlySet<number>;
  /** Maximum bounded post-action DOM settling window. */
  settleMs?: number;
  maxScrollAmountPx?: number;
  maxElementTextChars?: number;
}

/**
 * Cancellation limitation: Playwright element/page operations do not accept an
 * AbortSignal. The agent bounds each operation with `timeoutMs` and stops
 * awaiting it on cancellation, but the underlying Playwright call may run until
 * its own timeout. Callers must close their browser/session to settle it.
 */
const DEFAULT_ACTION_TIMEOUT_MS = 30_000;

type ActionTarget = ElementHandle<Element> | Locator;

function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new ActionExecutionError("CANCELLED", "Action execution was cancelled.");
  }
}

function safeMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const firstLine = raw.split("\n")[0]?.trim() ?? "";
  return firstLine.length > 500 ? `${firstLine.slice(0, 500)}...` : firstLine;
}

function actionIndex(action: Action): number | undefined {
  if ("index" in action && typeof action.index === "number") {
    return action.index;
  }
  return undefined;
}

async function resolveTarget(
  page: Page,
  action: ExecutableAction,
  options: ExecuteActionOptions,
): Promise<ActionTarget | null> {
  const index = actionIndex(action);
  if (index === undefined) {
    return null;
  }

  if (options.targets) {
    const resolution = await validateTarget(
      options.targets,
      index,
      action,
      {
        visibleIndices: options.visibleIndices,
        maxElementTextChars: options.maxElementTextChars,
      },
    );

    if (!resolution.ok) {
      throw new ActionExecutionError(
        resolution.code,
        resolution.message,
        true,
      );
    }

    return resolution.target.handle;
  }

  // Compatibility path for custom observation providers that do not expose a
  // snapshot registry. The default engine always supplies a registry.
  if (options.visibleIndices && !options.visibleIndices.has(index)) {
    throw new ActionExecutionError(
      "TARGET_NOT_FOUND",
      "The requested index was not included in the observation.",
      true,
    );
  }

  return page
    .locator(INTERACTIVE_SELECTOR)
    .filter({ visible: true })
    .nth(index);
}

function scrollDelta(
  direction: "up" | "down" | "left" | "right",
  amount: number,
): { dx: number; dy: number } {
  switch (direction) {
    case "up":
      return { dx: 0, dy: -amount };
    case "down":
      return { dx: 0, dy: amount };
    case "left":
      return { dx: -amount, dy: 0 };
    case "right":
      return { dx: amount, dy: 0 };
  }
}

async function performScroll(
  page: Page,
  action: Extract<ExecutableAction, { type: "scroll" }>,
  target: ActionTarget | null,
  options: ExecuteActionOptions,
  timeout: number,
): Promise<void> {
  const maxAmount = options.maxScrollAmountPx ?? 5_000;

  if (!target) {
    const viewport = page.viewportSize();
    const defaultAmount =
      action.direction === "up" || action.direction === "down"
        ? (viewport?.height ?? 600)
        : (viewport?.width ?? 800);
    const amount = Math.min(
      maxAmount,
      Math.max(1, action.amount ?? defaultAmount),
    );
    const delta = scrollDelta(action.direction, amount);
    await page.evaluate(
      ({ dx, dy }) => window.scrollBy(dx, dy),
      delta,
    );
    return;
  }

  const handle = target as ElementHandle<Element>;
  const box = await handle.evaluate((element) => ({
    width: (element as Element).clientWidth,
    height: (element as Element).clientHeight,
  }));
  const defaultAmount =
    action.direction === "up" || action.direction === "down"
      ? box.height
      : box.width;
  const amount = Math.min(
    maxAmount,
    Math.max(1, action.amount ?? defaultAmount),
  );
  const delta = scrollDelta(action.direction, amount);

  await handle.evaluate(
    (element, { dx, dy }) => {
      (element as Element).scrollBy(dx, dy);
    },
    delta,
  );

  // Keep the timeout parameter meaningful for callers that pass a smaller
  // budget even though scrollBy itself is synchronous.
  void timeout;
}

function optionRequest(
  action: Extract<ExecutableAction, { type: "select" }>,
): { value: string } | { label: string } {
  if (action.value !== undefined) {
    return { value: action.value };
  }
  return { label: action.label ?? "" };
}

/**
 * Execute one validated browser action. Indexed actions always resolve through
 * the observation's exact target registry when one is supplied. Playwright's
 * native actionability checks remain enabled; force clicking is never used.
 */
export async function executeAction(
  page: Page,
  action: Action,
  options: ExecuteActionOptions = {},
): Promise<void> {
  const timeout = options.timeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS;
  const settleMs = options.settleMs ?? 1_500;
  assertNotAborted(options.signal);

  if (
    action.type === "wait" ||
    action.type === "wait_for" ||
    action.type === "done"
  ) {
    // Orchestration actions are handled by the agent engine.
    return;
  }

  try {
    switch (action.type) {
      case "navigate": {
        if (!isAllowedNavigationUrl(action.url)) {
          throw new ActionExecutionError(
            "ACTION_INVALID",
            "Refusing to navigate to an unsupported URL. Only absolute http(s) URLs without credentials are allowed.",
            true,
          );
        }

        const policy = getNetworkPolicy(page);
        if (policy) {
          const result = await checkUrlAllowed(action.url, policy);
          if (!result.allowed) {
            throw new ActionExecutionError(
              "NETWORK_BLOCKED",
              `Navigation was blocked by the network policy (${result.reason ?? "not allowed"}).`,
              true,
            );
          }
        }

        await page.goto(action.url, {
          timeout,
          waitUntil: "domcontentloaded",
        });

        await synchronizePage(page, {
          signal: options.signal,
          maxSettleMs: settleMs,
          timeoutMs: Math.min(timeout, settleMs + 1_000),
        });
        return;
      }

      case "click": {
        const target = await resolveTarget(page, action, options);
        if (!target) {
          throw new ActionExecutionError(
            "TARGET_NOT_FOUND",
            "Click requires an element index.",
            true,
          );
        }
        await target.click({ timeout });
        break;
      }

      case "type": {
        const target = await resolveTarget(page, action, options);
        if (!target) {
          throw new ActionExecutionError(
            "TARGET_NOT_FOUND",
            "Type requires an element index.",
            true,
          );
        }
        await target.fill(action.text, { timeout });
        break;
      }

      case "press": {
        const target = await resolveTarget(page, action, options);
        if (!target) {
          throw new ActionExecutionError(
            "TARGET_NOT_FOUND",
            "Press requires an element index.",
            true,
          );
        }
        await target.press(action.key, { timeout });
        break;
      }

      case "hover": {
        const target = await resolveTarget(page, action, options);
        if (!target) {
          throw new ActionExecutionError(
            "TARGET_NOT_FOUND",
            "Hover requires an element index.",
            true,
          );
        }
        await target.hover({ timeout });
        break;
      }

      case "select": {
        const target = await resolveTarget(page, action, options);
        if (!target) {
          throw new ActionExecutionError(
            "TARGET_NOT_FOUND",
            "Select requires an element index.",
            true,
          );
        }
        await target.selectOption(optionRequest(action), { timeout });
        break;
      }

      case "scroll": {
        const target = await resolveTarget(page, action, options);
        await performScroll(page, action, target, options, timeout);
        break;
      }
    }

    assertNotAborted(options.signal);

    if (action.type !== "hover") {
      await synchronizePage(page, {
        signal: options.signal,
        maxSettleMs: settleMs,
        timeoutMs: Math.min(timeout, settleMs + 1_000),
      });
    }
  } catch (error) {
    if (error instanceof ActionExecutionError) {
      throw error;
    }

    const message = safeMessage(error);
    if (action.type === "select" && /option/i.test(message)) {
      throw new ActionExecutionError(
        "ACTION_INVALID",
        `The requested select option does not exist: ${message}`,
        true,
      );
    }

    throw new ActionExecutionError(
      "ACTION_FAILED",
      message || "Browser action failed.",
      true,
    );
  }
}
