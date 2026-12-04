import type { Page } from "playwright";
import {
  ActionExecutionError,
  type AgentScreenshot,
  type ScreenshotArtifact,
} from "@repo/shared";

export interface ScreenshotOptions {
  step?: number;
  quality?: number;
  maxBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

let screenshotCounter = 0;

/**
 * Capture the current viewport as a bounded JPEG. Screenshot bytes are only
 * returned to the caller; they are never logged or placed in agent events.
 */
export async function captureScreenshot(
  page: Page,
  options: ScreenshotOptions = {},
): Promise<AgentScreenshot> {
  if (options.signal?.aborted) {
    throw new ActionExecutionError("CANCELLED", "Screenshot was cancelled.");
  }

  if (page.isClosed()) {
    throw new ActionExecutionError(
      "BROWSER_CLOSED",
      "Cannot capture a screenshot because the page is closed.",
    );
  }

  const quality = options.quality ?? 70;
  const maxBytes = options.maxBytes ?? 2 * 1024 * 1024;
  const timeoutMs = options.timeoutMs ?? 3_000;

  const bytes = await page.screenshot({
    type: "jpeg",
    quality,
    fullPage: false,
    animations: "disabled",
    caret: "hide",
    timeout: timeoutMs,
  });

  if (options.signal?.aborted) {
    throw new ActionExecutionError("CANCELLED", "Screenshot was cancelled.");
  }

  if (bytes.byteLength > maxBytes) {
    throw new ActionExecutionError(
      "ACTION_FAILED",
      `Screenshot exceeded the maximum size of ${maxBytes} bytes.`,
    );
  }

  const viewport = page.viewportSize();
  screenshotCounter += 1;

  const metadata: ScreenshotArtifact = {
    id: `shot-${Date.now().toString(36)}-${screenshotCounter.toString(36)}`,
    step: options.step ?? 0,
    capturedAt: new Date().toISOString(),
    mimeType: "image/jpeg",
    byteLength: bytes.byteLength,
    ...(viewport ? { width: viewport.width, height: viewport.height } : {}),
  };

  return {
    metadata,
    bytes: new Uint8Array(bytes),
  };
}
