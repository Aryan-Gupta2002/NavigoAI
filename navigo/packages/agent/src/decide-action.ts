import type {
  ChatCompletionMessageParam,
} from "openai/resources/chat/completions";
import {
  DEFAULT_LLM_MODEL,
  parseAction,
  type Action,
  type AgentUsage,
} from "@repo/shared";
import { sleep } from "./async.js";
import {
  getOpenAiClient,
  resolveLlmConfig,
  type AgentLlmConfig,
} from "./client.js";
import {
  AgentExecutionError,
  InvalidActionError,
  describeError,
} from "./errors.js";

/**
 * Hand-written strict JSON schema. It intentionally keeps the flat
 * nullable-fields shape already supported by the configured provider instead
 * of assuming arbitrary Zod-generated JSON Schema is accepted.
 */
export const BROWSER_ACTION_JSON_SCHEMA = {
  type: "object",
  properties: {
    type: {
      type: "string",
      enum: [
        "click",
        "type",
        "press",
        "navigate",
        "wait",
        "wait_for",
        "scroll",
        "select",
        "hover",
        "done",
      ],
    },
    index: { type: ["integer", "null"] },
    text: { type: ["string", "null"] },
    key: { type: ["string", "null"] },
    url: { type: ["string", "null"] },
    message: { type: ["string", "null"] },
    durationMs: { type: ["integer", "null"] },
    reason: { type: ["string", "null"] },
    direction: {
      type: ["string", "null"],
      enum: ["up", "down", "left", "right", null],
    },
    amount: { type: ["integer", "null"] },
    value: { type: ["string", "null"] },
    label: { type: ["string", "null"] },
    condition: {
      type: ["string", "null"],
      enum: [
        "element_visible",
        "element_hidden",
        "text_visible",
        "url_contains",
        "dom_ready",
        null,
      ],
    },
    timeoutMs: { type: ["integer", "null"] },
  },
  required: [
    "type",
    "index",
    "text",
    "key",
    "url",
    "message",
    "durationMs",
    "reason",
    "direction",
    "amount",
    "value",
    "label",
    "condition",
    "timeoutMs",
  ],
  additionalProperties: false,
} as const;

export interface DecisionRequest {
  messages: ChatCompletionMessageParam[];
  model: string;
  signal: AbortSignal;
  timeoutMs: number;
  /** Zero-based retry attempt number. */
  attempt: number;
}

export interface DecisionResponse {
  content: string | null;
  refusal: string | null;
  finishReason: string | null;
  usage?: AgentUsage;
}

export type DecisionRequester = (
  request: DecisionRequest,
) => Promise<DecisionResponse>;

export type LlmDiagnosticPhase =
  | "request_start"
  | "request_success"
  | "request_error"
  | "retry";

export interface LlmDiagnostic {
  phase: LlmDiagnosticPhase;
  step: number | null;
  attempt: number;
  messageCount: number;
  payloadChars: number;
  durationMs?: number;
  status?: number;
  errorCode?: string;
  retryInMs?: number;
  errorMessage?: string;
}

export interface DecideActionOptions {
  model?: string;
  signal: AbortSignal;
  timeoutMs: number;
  maxRetries: number;
  remainingMs: number;
  requester?: DecisionRequester;
  llm?: Partial<AgentLlmConfig>;
  step?: number;
  onDiagnostic?: (diagnostic: LlmDiagnostic) => void;
  now?: () => number;
}

export interface DecisionResult {
  action: Action;
  attempts: number;
  durationMs: number;
  finishReason: string | null;
  usage?: AgentUsage;
}

function mapUsage(
  usage:
    | {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
      }
    | null
    | undefined,
): AgentUsage | undefined {
  if (!usage) {
    return undefined;
  }

  const mapped: AgentUsage = {};
  if (typeof usage.prompt_tokens === "number") {
    mapped.promptTokens = usage.prompt_tokens;
  }
  if (typeof usage.completion_tokens === "number") {
    mapped.completionTokens = usage.completion_tokens;
  }
  if (typeof usage.total_tokens === "number") {
    mapped.totalTokens = usage.total_tokens;
  }

  return Object.keys(mapped).length > 0 ? mapped : undefined;
}

/**
 * Build the default provider requester. Configuration is resolved on first
 * request, so importing the agent or running with an injected requester never
 * requires credentials.
 */
export function createOpenAiDecisionRequester(
  overrides?: Partial<AgentLlmConfig>,
): DecisionRequester {
  return async (request) => {
    const config = resolveLlmConfig({
      ...overrides,
      model: request.model,
      requestTimeoutMs: request.timeoutMs,
    });
    const client = await getOpenAiClient(config);

    const response = await client.chat.completions.create(
      {
        model: request.model,
        messages: request.messages,
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "browser_action",
            strict: true,
            schema: BROWSER_ACTION_JSON_SCHEMA,
          },
        },
      },
      {
        signal: request.signal,
        timeout: request.timeoutMs,
        maxRetries: 0,
      },
    );

    const choice = response.choices[0];
    const message = choice?.message;

    return {
      content: message?.content ?? null,
      refusal:
        (message as { refusal?: string | null } | undefined)?.refusal ?? null,
      finishReason: choice?.finish_reason ?? null,
      usage: mapUsage(response.usage),
    };
  };
}

function getStatus(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
}

function isTimeoutError(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  if (typeof name === "string" && /timeout/i.test(name)) {
    return true;
  }
  return /\btimed?\s*out\b/i.test(describeError(error));
}

function isTransientError(error: unknown): boolean {
  const status = getStatus(error);

  if (status !== undefined) {
    if (status === 408 || status === 409 || status === 429) {
      return true;
    }
    if (status >= 500) {
      return true;
    }
    return false;
  }

  if (isTimeoutError(error)) {
    return true;
  }

  const name = (error as { name?: unknown } | null)?.name;
  if (
    typeof name === "string" &&
    /(APIConnectionError|InternalServerError|RateLimitError)/.test(name)
  ) {
    return true;
  }

  const code = (error as { code?: unknown } | null)?.code;
  return (
    typeof code === "string" &&
    /(ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN)/.test(code)
  );
}

function toProviderError(error: unknown): AgentExecutionError {
  const status = getStatus(error);
  const message = describeError(error) || "LLM request failed.";

  if (isTimeoutError(error)) {
    return new AgentExecutionError("LLM_TIMEOUT", message, {
      retryable: true,
      status,
      cause: error,
    });
  }

  if (status === 401 || status === 403) {
    return new AgentExecutionError(
      "LLM_AUTH_FAILED",
      `LLM authentication failed (HTTP ${status}).`,
      { retryable: false, status, cause: error },
    );
  }

  if (status === 429) {
    return new AgentExecutionError("LLM_RATE_LIMITED", message, {
      retryable: true,
      status,
      cause: error,
    });
  }

  if (status !== undefined && status >= 400 && status < 500) {
    return new AgentExecutionError(
      "LLM_REQUEST_FAILED",
      `LLM request was rejected (HTTP ${status}).`,
      { retryable: false, status, cause: error },
    );
  }

  if (isTransientError(error)) {
    return new AgentExecutionError("LLM_REQUEST_FAILED", message, {
      retryable: true,
      status,
      cause: error,
    });
  }

  return new AgentExecutionError("LLM_REQUEST_FAILED", message, {
    retryable: false,
    status,
    cause: error,
  });
}

function backoffDelay(attempt: number): number {
  return Math.min(4_000, 500 * 2 ** attempt);
}

function payloadChars(messages: ChatCompletionMessageParam[]): number {
  try {
    return JSON.stringify(messages).length;
  } catch {
    return 0;
  }
}

function parseResponse(response: DecisionResponse): Action {
  if (response.refusal != null && response.refusal.trim() !== "") {
    throw new InvalidActionError(
      "The model refused to provide a browser action.",
    );
  }

  if (response.finishReason === "length") {
    throw new InvalidActionError("The model response was truncated.");
  }

  if (response.finishReason === "content_filter") {
    throw new InvalidActionError(
      "The model response was blocked by a content filter.",
    );
  }

  const content = response.content;

  if (content == null || content.trim() === "") {
    throw new InvalidActionError("The model returned an empty response.");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new InvalidActionError("The model returned malformed JSON.");
  }

  const validation = parseAction(parsed);

  if (!validation.ok) {
    throw new InvalidActionError(validation.message);
  }

  return validation.action;
}

/**
 * Request a decision from the model with a single bounded retry loop. Retries
 * are disabled for authentication, invalid-request and schema/content errors,
 * and every attempt respects cancellation and the remaining execution budget.
 */
export async function decideAction(
  messages: ChatCompletionMessageParam[],
  options: DecideActionOptions,
): Promise<DecisionResult> {
  const now = options.now ?? Date.now;
  const requester =
    options.requester ?? createOpenAiDecisionRequester(options.llm);
  const model = options.model ?? options.llm?.model ?? DEFAULT_LLM_MODEL;
  const chars = payloadChars(messages);
  const startedAt = now();
  const maxAttempts = options.maxRetries + 1;

  let lastError: AgentExecutionError | undefined;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (options.signal.aborted) {
      throw new AgentExecutionError("CANCELLED", "Execution was cancelled.");
    }

    const remaining = options.remainingMs - (now() - startedAt);
    if (remaining <= 0) {
      throw new AgentExecutionError(
        "EXECUTION_TIMEOUT",
        "The overall execution deadline was reached before the LLM request.",
      );
    }

    const timeoutMs = Math.min(options.timeoutMs, remaining);
    const attemptStarted = now();

    options.onDiagnostic?.({
      phase: "request_start",
      step: options.step ?? null,
      attempt,
      messageCount: messages.length,
      payloadChars: chars,
    });

    try {
      const response = await requester({
        messages,
        model,
        signal: options.signal,
        timeoutMs,
        attempt,
      });

      const action = parseResponse(response);
      const durationMs = now() - attemptStarted;

      options.onDiagnostic?.({
        phase: "request_success",
        step: options.step ?? null,
        attempt,
        messageCount: messages.length,
        payloadChars: chars,
        durationMs,
      });

      return {
        action,
        attempts: attempt + 1,
        durationMs: now() - startedAt,
        finishReason: response.finishReason,
        usage: response.usage,
      };
    } catch (error) {
      if (options.signal.aborted) {
        throw new AgentExecutionError("CANCELLED", "Execution was cancelled.");
      }

      if (error instanceof InvalidActionError) {
        throw error;
      }

      const providerError =
        error instanceof AgentExecutionError
          ? error
          : toProviderError(error);
      lastError = providerError;

      const durationMs = now() - attemptStarted;

      options.onDiagnostic?.({
        phase: "request_error",
        step: options.step ?? null,
        attempt,
        messageCount: messages.length,
        payloadChars: chars,
        durationMs,
        status: providerError.status,
        errorCode: providerError.code,
        errorMessage: describeError(providerError),
      });

      const isLastAttempt = attempt + 1 >= maxAttempts;

      if (!providerError.retryable || isLastAttempt) {
        throw providerError;
      }

      const delayMs = backoffDelay(attempt);
      const remainingAfterCall = options.remainingMs - (now() - startedAt);

      if (remainingAfterCall <= delayMs) {
        throw new AgentExecutionError(
          "EXECUTION_TIMEOUT",
          "The overall execution deadline was reached before an LLM retry.",
          { cause: providerError },
        );
      }

      options.onDiagnostic?.({
        phase: "retry",
        step: options.step ?? null,
        attempt,
        messageCount: messages.length,
        payloadChars: chars,
        status: providerError.status,
        errorCode: providerError.code,
        retryInMs: delayMs,
      });

      const waited = await sleep(delayMs, options.signal);

      if (waited === "aborted") {
        throw new AgentExecutionError("CANCELLED", "Execution was cancelled.");
      }
    }
  }

  throw (
    lastError ??
    new AgentExecutionError("LLM_REQUEST_FAILED", "LLM request failed.")
  );
}
