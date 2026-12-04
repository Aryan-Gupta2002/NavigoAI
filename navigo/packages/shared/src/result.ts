export type AgentErrorCode =
  | "INVALID_GOAL"
  | "LLM_CONFIG_MISSING"
  | "LLM_AUTH_FAILED"
  | "LLM_RATE_LIMITED"
  | "LLM_TIMEOUT"
  | "LLM_REQUEST_FAILED"
  | "LLM_RESPONSE_INVALID"
  | "ACTION_INVALID"
  | "ACTION_FAILED"
  | "AUTHORIZATION_DENIED"
  | "OBSERVATION_FAILED"
  | "REPEATED_ACTION_LOOP"
  | "CANCELLED"
  | "EXECUTION_TIMEOUT"
  | "MAX_STEPS_EXCEEDED"
  | "STALE_ELEMENT"
  | "TARGET_NOT_FOUND"
  | "CONDITION_TIMEOUT"
  | "BROWSER_CLOSED"
  | "NETWORK_BLOCKED"
  | "UNEXPECTED_ERROR";

export interface AgentErrorInfo {
  code: AgentErrorCode;
  message: string;
  recoverable: boolean;
}

export type AgentStatus =
  | "completed"
  | "failed"
  | "cancelled"
  | "timeout"
  | "max_steps";

export type AgentFailureStatus = Extract<
  AgentStatus,
  "failed" | "timeout" | "max_steps"
>;

export interface AgentUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface AgentObservationSummary {
  title: string;
  url: string | null;
  elementCount: number;
  truncated: boolean;
}

/**
 * Structured, terminal execution result. `completion.reportedByModel` reflects
 * a model `done` decision; `completion.verified` is always false because
 * real-world outcomes are not independently verified.
 */
export interface AgentResult {
  status: AgentStatus;
  success: boolean;
  goal: string;
  message: string;
  decisionSteps: number;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  waitingMs: number;
  model: string;
  completion: {
    reportedByModel: boolean;
    verified: boolean;
  };
  lastObservation: AgentObservationSummary | null;
  usage?: AgentUsage;
  error?: AgentErrorInfo;
}

/**
 * Structured, recoverable browser/DOM failure. Messages must remain safe to
 * surface (no credentials, headers or raw page HTML).
 */
export class ActionExecutionError extends Error {
  readonly code: AgentErrorCode;
  readonly recoverable: boolean;

  constructor(
    code: AgentErrorCode,
    message: string,
    recoverable = true,
  ) {
    super(message);
    this.name = "ActionExecutionError";
    this.code = code;
    this.recoverable = recoverable;
  }
}
