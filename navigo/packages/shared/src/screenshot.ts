/**
 * Screenshot metadata is serializable and safe to persist. The binary payload
 * is delivered only through the optional screenshot callback and must never be
 * placed in LLM context, public events or structured terminal results.
 */
export interface ScreenshotArtifact {
  id: string;
  step: number;
  capturedAt: string;
  mimeType: "image/jpeg" | "image/png";
  byteLength: number;
  width?: number;
  height?: number;
}

export interface AgentScreenshot {
  metadata: ScreenshotArtifact;
  bytes: Uint8Array;
}

export type ScreenshotHandler = (
  screenshot: AgentScreenshot,
) => void | Promise<void>;
