import type { Page } from "playwright";
import { INTERACTIVE_SELECTOR } from "@repo/dom";
import {
  isAllowedNavigationUrl,
  type Action,
} from "@repo/shared";

export type { Action, ExecutableAction } from "@repo/shared";

export interface ExecuteActionOptions {
  timeoutMs?: number;
}

/**
 * Cancellation limitation: Playwright locator/page operations do not accept an
 * AbortSignal. The agent bounds each operation with `timeoutMs` and stops
 * awaiting it on cancellation, but the underlying Playwright call may run until
 * its own timeout. Callers must close their browser/session to settle it.
 */
const DEFAULT_ACTION_TIMEOUT_MS = 30_000;

function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new Error("Action execution aborted.");
  }
}

export async function executeAction(
  page: Page,
  action: Action,
  options: ExecuteActionOptions = {},
): Promise<void> {
  const timeout = options.timeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS;

  // Must match the visibility filter in extractDOM, otherwise the index the
  // model picked points at a different element than the one it was shown.
  const elements = page.locator(INTERACTIVE_SELECTOR).filter({ visible: true });

  switch (action.type) {
    case "click":
      await elements.nth(action.index).click({ timeout });
      break;
    case "type":
      await elements.nth(action.index).fill(action.text, { timeout });
      break;
    case "press":
      await elements.nth(action.index).press(action.key, { timeout });
      break;
    case "navigate": {
      if (!isAllowedNavigationUrl(action.url)) {
        throw new Error(
          "Refusing to navigate to an unsupported URL scheme. Only http(s) is allowed.",
        );
      }
      await page.goto(action.url, {
        timeout,
        waitUntil: "domcontentloaded",
      });
      break;
    }
    case "wait":
    case "done":
      // These are orchestration actions handled by the agent engine. The
      // engine never passes them to the browser executor.
      return;
  }
}
