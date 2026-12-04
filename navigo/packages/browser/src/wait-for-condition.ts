import type { Page } from "playwright";
import type { WaitForAction } from "@repo/shared";
import {
  resolveValidatedTarget,
  type ElementTargetRegistry,
} from "@repo/dom";

export type ConditionWaitOutcome =
  | { status: "satisfied"; elapsedMs: number }
  | { status: "timeout"; elapsedMs: number; message: string }
  | { status: "aborted"; elapsedMs: number }
  | { status: "browser_closed"; elapsedMs: number; message: string };

export interface WaitForConditionOptions {
  registry?: ElementTargetRegistry;
  visibleIndices?: ReadonlySet<number>;
  signal: AbortSignal;
  pollIntervalMs?: number;
  timeoutMs?: number;
  maxElementTextChars?: number;
}

function abortableSleep(
  ms: number,
  signal: AbortSignal,
): Promise<"completed" | "aborted"> {
  if (signal.aborted) {
    return Promise.resolve("aborted");
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve("completed");
    }, Math.max(0, ms));
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve("aborted");
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

type Evaluation =
  | { kind: "satisfied" }
  | { kind: "not_satisfied" }
  | { kind: "target_missing"; message: string }
  | { kind: "browser_closed"; message: string };

async function elementVisible(
  action: WaitForAction,
  options: WaitForConditionOptions,
): Promise<Evaluation> {
  if (action.index === undefined) {
    return { kind: "not_satisfied" };
  }
  if (!options.registry) {
    return {
      kind: "target_missing",
      message:
        "No target registry is available for this element condition. Observe the page again.",
    };
  }

  const resolution = await resolveValidatedTarget(
    options.registry,
    action.index,
    {
      visibleIndices: options.visibleIndices,
      maxElementTextChars: options.maxElementTextChars,
    },
  );

  if (!resolution.ok) {
    if (resolution.code === "BROWSER_CLOSED") {
      return { kind: "browser_closed", message: resolution.message };
    }
    return { kind: "target_missing", message: resolution.message };
  }

  try {
    return (await resolution.target.handle.isVisible())
      ? { kind: "satisfied" }
      : { kind: "not_satisfied" };
  } catch {
    return {
      kind: "target_missing",
      message:
        "The target element could not be inspected. Observe the page again.",
    };
  }
}

async function elementHidden(
  action: WaitForAction,
  options: WaitForConditionOptions,
): Promise<Evaluation> {
  if (action.index === undefined) {
    return { kind: "not_satisfied" };
  }
  if (!options.registry) {
    return {
      kind: "target_missing",
      message:
        "No target registry is available for this element condition. Observe the page again.",
    };
  }
  if (options.registry.page.isClosed()) {
    return {
      kind: "browser_closed",
      message: "The browser page was closed while waiting.",
    };
  }

  const target = options.registry.get(action.index);
  if (!target) {
    return {
      kind: "target_missing",
      message:
        "The target element is no longer part of the observation. Observe the page again.",
    };
  }

  if (target.frame.isDetached()) {
    // Detachment of the original target satisfies "hidden".
    return { kind: "satisfied" };
  }

  try {
    const attached = await target.handle.evaluate(
      (element) => (element as Element).isConnected,
    );
    if (!attached) {
      return { kind: "satisfied" };
    }
    return (await target.handle.isVisible())
      ? { kind: "not_satisfied" }
      : { kind: "satisfied" };
  } catch {
    return { kind: "satisfied" };
  }
}

async function textVisible(
  page: Page,
  text: string,
): Promise<Evaluation> {
  for (const frame of page.frames()) {
    try {
      const locator = frame.getByText(text, { exact: false }).first();
      if (await locator.isVisible()) {
        return { kind: "satisfied" };
      }
    } catch {
      // Inaccessible or detached frame; continue with the others.
    }
  }
  return { kind: "not_satisfied" };
}

async function evaluateCondition(
  page: Page,
  action: WaitForAction,
  options: WaitForConditionOptions,
): Promise<Evaluation> {
  switch (action.condition) {
    case "element_visible":
      return elementVisible(action, options);
    case "element_hidden":
      return elementHidden(action, options);
    case "text_visible":
      return action.text
        ? textVisible(page, action.text)
        : { kind: "not_satisfied" };
    case "url_contains":
      return action.url && page.url().includes(action.url)
        ? { kind: "satisfied" }
        : { kind: "not_satisfied" };
    case "dom_ready": {
      try {
        const ready = await page.evaluate(
          () =>
            document.readyState === "interactive" ||
            document.readyState === "complete",
        );
        return ready ? { kind: "satisfied" } : { kind: "not_satisfied" };
      } catch {
        return page.isClosed()
          ? {
              kind: "browser_closed",
              message: "The browser page was closed while waiting.",
            }
          : { kind: "not_satisfied" };
      }
    }
  }
}

/**
 * Poll a browser condition with an abortable delay. No LLM request is made and
 * no decision step is consumed by polling. A condition-specific timeout is a
 * recoverable outcome, not a successful wait.
 */
export async function waitForCondition(
  page: Page,
  action: WaitForAction,
  options: WaitForConditionOptions,
): Promise<ConditionWaitOutcome> {
  const started = Date.now();
  const timeoutMs = Math.max(1, options.timeoutMs ?? action.timeoutMs);
  const pollIntervalMs = Math.max(50, options.pollIntervalMs ?? 250);

  for (;;) {
    if (options.signal.aborted) {
      return { status: "aborted", elapsedMs: Date.now() - started };
    }

    if (page.isClosed()) {
      return {
        status: "browser_closed",
        elapsedMs: Date.now() - started,
        message: "The browser page was closed while waiting.",
      };
    }

    const evaluation = await evaluateCondition(page, action, options);

    if (evaluation.kind === "satisfied") {
      return { status: "satisfied", elapsedMs: Date.now() - started };
    }

    if (evaluation.kind === "browser_closed") {
      return {
        status: "browser_closed",
        elapsedMs: Date.now() - started,
        message: evaluation.message,
      };
    }

    if (evaluation.kind === "target_missing") {
      return {
        status: "timeout",
        elapsedMs: Date.now() - started,
        message: evaluation.message,
      };
    }

    const elapsed = Date.now() - started;
    if (elapsed >= timeoutMs) {
      return {
        status: "timeout",
        elapsedMs: elapsed,
        message: `The condition was not satisfied within ${timeoutMs} ms.`,
      };
    }

    const slept = await abortableSleep(
      Math.min(pollIntervalMs, timeoutMs - elapsed),
      options.signal,
    );
    if (slept === "aborted") {
      return { status: "aborted", elapsedMs: Date.now() - started };
    }
  }
}
