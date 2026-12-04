import type { Page } from "playwright";

export interface SynchronizeOptions {
  signal?: AbortSignal;
  /** Maximum additional settling window. This is a ceiling, not a fixed sleep. */
  maxSettleMs?: number;
  /** Per-poll operation timeout. */
  timeoutMs?: number;
}

function abortableSleep(
  ms: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function domSignature(page: Page): Promise<string | null> {
  try {
    return await page.evaluate(() => {
      const body = document.body;
      const textLength = body
        ? (body as HTMLElement).innerText.length
        : 0;
      return [
        document.readyState,
        document.querySelectorAll("*").length,
        textLength,
        window.scrollX,
        window.scrollY,
      ].join("|");
    });
  } catch {
    return null;
  }
}

/**
 * Bounded post-action synchronization. It waits for document readiness and
 * then stops as soon as the DOM signature is stable for two polls. It never
 * waits for network idle and never becomes a mandatory fixed sleep.
 */
export async function synchronizePage(
  page: Page,
  options: SynchronizeOptions = {},
): Promise<void> {
  if (options.signal?.aborted || page.isClosed()) {
    return;
  }

  const maxSettleMs = options.maxSettleMs ?? 1_500;
  const timeoutMs = options.timeoutMs ?? 5_000;
  const pollMs = 100;

  try {
    await page.waitForLoadState("domcontentloaded", {
      timeout: Math.min(timeoutMs, Math.max(250, maxSettleMs)),
    });
  } catch {
    // A navigation may still be in flight or the page may have been replaced.
  }

  if (maxSettleMs <= 0 || options.signal?.aborted || page.isClosed()) {
    return;
  }

  const started = Date.now();
  let previous: string | null = null;
  let stablePolls = 0;

  while (Date.now() - started < maxSettleMs) {
    if (options.signal?.aborted || page.isClosed()) {
      return;
    }

    const signature = await domSignature(page);
    if (signature !== null && signature === previous) {
      stablePolls += 1;
      if (stablePolls >= 2) {
        return;
      }
    } else {
      stablePolls = 0;
    }
    previous = signature;

    await abortableSleep(pollMs, options.signal);
  }
}
