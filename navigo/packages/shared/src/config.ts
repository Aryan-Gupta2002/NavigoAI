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
  };
}
