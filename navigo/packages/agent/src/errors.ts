import {
  ActionExecutionError,
  type AgentErrorCode,
  type AgentErrorInfo,
} from "@repo/shared";

export interface AgentExecutionErrorOptions {
  retryable?: boolean;
  status?: number;
  cause?: unknown;
}

/**
 * Internal structured error. Messages are safe to surface: they must never
 * include API keys, headers or full request payloads.
 */
export class AgentExecutionError extends Error {
  readonly code: AgentErrorCode;
  readonly retryable: boolean;
  readonly status?: number;

  constructor(
    code: AgentErrorCode,
    message: string,
    options: AgentExecutionErrorOptions = {},
  ) {
    super(message, { cause: options.cause });
    this.name = "AgentExecutionError";
    this.code = code;
    this.retryable = options.retryable ?? false;
    if (options.status !== undefined) {
      this.status = options.status;
    }
  }
}

export class InvalidActionError extends AgentExecutionError {
  constructor(message: string) {
    super("ACTION_INVALID", message, { retryable: false });
    this.name = "InvalidActionError";
  }
}

export function describeError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const firstLine = raw.split("\n")[0]?.trim() ?? "";
  return firstLine.length > 500 ? `${firstLine.slice(0, 500)}...` : firstLine;
}

export function toAgentErrorInfo(
  error: unknown,
  fallbackCode: AgentErrorCode = "UNEXPECTED_ERROR",
  recoverable = false,
): AgentErrorInfo {
  if (error instanceof AgentExecutionError) {
    return {
      code: error.code,
      message: describeError(error),
      recoverable,
    };
  }

  if (error instanceof ActionExecutionError) {
    return {
      code: error.code,
      message: describeError(error),
      recoverable: error.recoverable,
    };
  }

  return {
    code: fallbackCode,
    message: describeError(error) || "Unknown error",
    recoverable,
  };
}
