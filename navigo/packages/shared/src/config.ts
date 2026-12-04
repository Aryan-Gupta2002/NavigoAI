export const DEFAULT_LLM_MODEL = "gpt-6-luna";
export const DEFAULT_LLM_REQUEST_TIMEOUT_MS = 60_000;
export const DEFAULT_LLM_MAX_RETRIES = 2;

export interface ExecutionLimits {
  /** Maximum number of decisions requested from the model. */
  maxDecisionSteps: number;
  /** Maximum wall-clock duration of an entire execution. */
  maxDurationMs: number;
  /** Maximum duration of a single model-directed wait. */
  maxWaitMs: number;
  /** Timeout for a single LLM HTTP request. */
  llmRequestTimeoutMs: number;
  /** Additional retries after the first failed LLM request. */
  llmMaxRetries: number;
  /** Timeout applied to a single browser action. */
  actionTimeoutMs: number;
  /** Timeout applied to a single DOM observation. */
  observationTimeoutMs: number;
  /** Soft maximum size (characters) of the serialized LLM context. */
  maxContextChars: number;
  /** Number of recent action/outcome records retained. */
  maxHistorySteps: number;
  /** Consecutive equivalent actions that trigger loop feedback. */
  repeatedActionThreshold: number;
  /** Consecutive blocked loops before the execution fails. */
  maxRepeatedActionBlocks: number;
  /** Maximum interactive elements included in one observation. */
  maxObservedElements: number;
  /** Maximum characters of extracted page text. */
  maxPageTextChars: number;
  /** Maximum characters per ordinary element text field. */
  maxElementTextChars: number;
  /** Maximum options extracted from a native select control. */
  maxSelectOptions: number;
  /** Practical maximum for one scroll action, in pixels. */
  maxScrollAmountPx: number;
  /** Maximum bounded post-action DOM settling window. */
  maxSettleMs: number;
  /** Polling interval used by condition waiting. */
  waitPollIntervalMs: number;
  /** Minimum interval between screenshot captures. */
  screenshotMinIntervalMs: number;
  /** Maximum accepted screenshot byte size. */
  screenshotMaxBytes: number;
  /** Timeout applied to a single screenshot capture. */
  screenshotTimeoutMs: number;
  /** Maximum time the agent awaits the screenshot callback. */
  screenshotCallbackTimeoutMs: number;
}

export const DEFAULT_EXECUTION_LIMITS: Readonly<ExecutionLimits> = {
  maxDecisionSteps: 20,
  maxDurationMs: 10 * 60 * 1000,
  maxWaitMs: 5 * 60 * 1000,
  llmRequestTimeoutMs: DEFAULT_LLM_REQUEST_TIMEOUT_MS,
  llmMaxRetries: DEFAULT_LLM_MAX_RETRIES,
  actionTimeoutMs: 30_000,
  observationTimeoutMs: 15_000,
  maxContextChars: 60_000,
  maxHistorySteps: 8,
  repeatedActionThreshold: 3,
  maxRepeatedActionBlocks: 2,
  maxObservedElements: 200,
  maxPageTextChars: 12_000,
  maxElementTextChars: 300,
  maxSelectOptions: 50,
  maxScrollAmountPx: 5_000,
  maxSettleMs: 1_500,
  waitPollIntervalMs: 250,
  screenshotMinIntervalMs: 1_000,
  screenshotMaxBytes: 2 * 1024 * 1024,
  screenshotTimeoutMs: 3_000,
  screenshotCallbackTimeoutMs: 5_000,
};

function positiveInteger(value: number, fallback: number): number {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function nonNegativeInteger(value: number, fallback: number): number {
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

/**
 * Merge caller overrides with defaults and sanitize individual values. The
 * engine uses this instead of scattering hardcoded limits through the loop.
 */
export function resolveExecutionLimits(
  overrides?: Partial<ExecutionLimits>,
): ExecutionLimits {
  const defaults = DEFAULT_EXECUTION_LIMITS;
  return {
    maxDecisionSteps: positiveInteger(
      overrides?.maxDecisionSteps ?? defaults.maxDecisionSteps,
      defaults.maxDecisionSteps,
    ),
    maxDurationMs: positiveInteger(
      overrides?.maxDurationMs ?? defaults.maxDurationMs,
      defaults.maxDurationMs,
    ),
    maxWaitMs: positiveInteger(
      overrides?.maxWaitMs ?? defaults.maxWaitMs,
      defaults.maxWaitMs,
    ),
    llmRequestTimeoutMs: positiveInteger(
      overrides?.llmRequestTimeoutMs ?? defaults.llmRequestTimeoutMs,
      defaults.llmRequestTimeoutMs,
    ),
    llmMaxRetries: nonNegativeInteger(
      overrides?.llmMaxRetries ?? defaults.llmMaxRetries,
      defaults.llmMaxRetries,
    ),
    actionTimeoutMs: positiveInteger(
      overrides?.actionTimeoutMs ?? defaults.actionTimeoutMs,
      defaults.actionTimeoutMs,
    ),
    observationTimeoutMs: positiveInteger(
      overrides?.observationTimeoutMs ?? defaults.observationTimeoutMs,
      defaults.observationTimeoutMs,
    ),
    maxContextChars: positiveInteger(
      overrides?.maxContextChars ?? defaults.maxContextChars,
      defaults.maxContextChars,
    ),
    maxHistorySteps: positiveInteger(
      overrides?.maxHistorySteps ?? defaults.maxHistorySteps,
      defaults.maxHistorySteps,
    ),
    repeatedActionThreshold: positiveInteger(
      overrides?.repeatedActionThreshold ?? defaults.repeatedActionThreshold,
      defaults.repeatedActionThreshold,
    ),
    maxRepeatedActionBlocks: positiveInteger(
      overrides?.maxRepeatedActionBlocks ?? defaults.maxRepeatedActionBlocks,
      defaults.maxRepeatedActionBlocks,
    ),
    maxObservedElements: positiveInteger(
      overrides?.maxObservedElements ?? defaults.maxObservedElements,
      defaults.maxObservedElements,
    ),
    maxPageTextChars: positiveInteger(
      overrides?.maxPageTextChars ?? defaults.maxPageTextChars,
      defaults.maxPageTextChars,
    ),
    maxElementTextChars: positiveInteger(
      overrides?.maxElementTextChars ?? defaults.maxElementTextChars,
      defaults.maxElementTextChars,
    ),
    maxSelectOptions: positiveInteger(
      overrides?.maxSelectOptions ?? defaults.maxSelectOptions,
      defaults.maxSelectOptions,
    ),
    maxScrollAmountPx: positiveInteger(
      overrides?.maxScrollAmountPx ?? defaults.maxScrollAmountPx,
      defaults.maxScrollAmountPx,
    ),
    maxSettleMs: nonNegativeInteger(
      overrides?.maxSettleMs ?? defaults.maxSettleMs,
      defaults.maxSettleMs,
    ),
    waitPollIntervalMs: positiveInteger(
      overrides?.waitPollIntervalMs ?? defaults.waitPollIntervalMs,
      defaults.waitPollIntervalMs,
    ),
    screenshotMinIntervalMs: nonNegativeInteger(
      overrides?.screenshotMinIntervalMs ?? defaults.screenshotMinIntervalMs,
      defaults.screenshotMinIntervalMs,
    ),
    screenshotMaxBytes: positiveInteger(
      overrides?.screenshotMaxBytes ?? defaults.screenshotMaxBytes,
      defaults.screenshotMaxBytes,
    ),
    screenshotTimeoutMs: positiveInteger(
      overrides?.screenshotTimeoutMs ?? defaults.screenshotTimeoutMs,
      defaults.screenshotTimeoutMs,
    ),
    screenshotCallbackTimeoutMs: positiveInteger(
      overrides?.screenshotCallbackTimeoutMs ??
        defaults.screenshotCallbackTimeoutMs,
      defaults.screenshotCallbackTimeoutMs,
    ),
  };
}
