export {
  INTERACTIVE_SELECTOR,
  SEMANTIC_TEXT_SELECTOR,
  SKIP_TEXT_SELECTOR,
} from "./constants.js";
export { extractDOM } from "./extract-dom.js";
export {
  ElementTargetRegistry,
  validateTarget,
  resolveValidatedTarget,
  isIndexedAction,
} from "./registry.js";
export type {
  TargetResolution,
  TargetResolutionSuccess,
  TargetSnapshot,
  TargetValidationResult,
  TargetValidationSuccess,
  TargetValidationFailure,
} from "./registry.js";
export type {
  ElementIdentity,
  ElementTarget,
  ExtractDomOptions,
  ExtractedDOM,
  FrameExtraction,
} from "./types.js";
export * from "@repo/shared";
