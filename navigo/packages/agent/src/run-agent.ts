import type { Page } from "playwright";
import { extractDOM } from "@repo/dom";
import { executeAction } from "@repo/browser";
import {
  DEFAULT_LLM_MODEL,
  actionSignature,
  redactUrl,
  resolveExecutionLimits,
  summarizeAction,
  type Action,
  type AgentEvent,
  type AgentEventPayload,
  type AgentErrorCode,
  type AgentErrorInfo,
  type AgentFailureStatus,
  type AgentResult,
  type AgentStatus,
  type AgentUsage,
  type AuthorizationHandler,
  type ExecutableAction,
  type ExecutionLimits,
} from "@repo/shared";
import { raceWithTimeout, sleep } from "./async.js";
import { resolveLlmConfig, type AgentLlmConfig } from "./client.js";
import {
  buildConversation,
  formatActionForHistory,
  observationFingerprint,
  type AgentObservation,
  type StepRecord,
} from "./context.js";
import {
  createOpenAiDecisionRequester,
  decideAction,
  type DecisionRequester,
  type LlmDiagnostic,
} from "./decide-action.js";
import {
  AgentExecutionError,
  InvalidActionError,
  describeError,
  toAgentErrorInfo,
} from "./errors.js";
import { SYSTEM_PROMPT } from "./systemPrompt.js";

export interface AgentLogger {
  debug?(message: string, meta?: Record<string, unknown>): void;
  info?(message: string, meta?: Record<string, unknown>): void;
  warn?(message: string, meta?: Record<string, unknown>): void;
  error?(message: string, meta?: Record<string, unknown>): void;
}

export interface AgentOperationContext {
  signal: AbortSignal;
  timeoutMs: number;
}

export type ObservationProvider = (
  page: Page,
  context: AgentOperationContext,
) => Promise<AgentObservation>;

export type ActionExecutor = (
  page: Page,
  action: ExecutableAction,
  context: AgentOperationContext,
) => Promise<void>;

export interface AgentOptions {
  /** Cancels the execution. Caller-owned browser must be closed separately. */
  signal?: AbortSignal;
  onEvent?: (event: AgentEvent) => void;
  limits?: Partial<ExecutionLimits>;
  llm?: Partial<AgentLlmConfig>;
  /** Injection point for deterministic tests or custom providers. */
  requester?: DecisionRequester;
  /** Injection point for deterministic tests or a custom observation layer. */
  observe?: ObservationProvider;
  /** Injection point for deterministic tests or a custom action executor. */
  execute?: ActionExecutor;
  /** Optional authorization gate for consequential actions. */
  authorizeAction?: AuthorizationHandler;
  logger?: AgentLogger;
  /** Clock override used by tests. */
  now?: () => number;
}

const defaultLogger: AgentLogger = {
  debug(message, meta) {
    if (meta) {
      console.error(`[agent] ${message}`, meta);
    } else {
      console.error(`[agent] ${message}`);
    }
  },
  warn(message, meta) {
    if (meta) {
      console.error(`[agent] ${message}`, meta);
    } else {
      console.error(`[agent] ${message}`);
    }
  },
  error(message, meta) {
    if (meta) {
      console.error(`[agent] ${message}`, meta);
    } else {
      console.error(`[agent] ${message}`);
    }
  },
};

const defaultObserve: ObservationProvider = async (page, context) => {
  const outcome = await raceWithTimeout(
    (async () => {
      const dom = await extractDOM(page);
      let url: string | null = null;
      try {
        url = page.url();
      } catch {
        url = null;
      }
      return { ...dom, url };
    })(),
    context.timeoutMs,
    context.signal,
  );

  if (outcome.status === "aborted") {
    throw new AgentExecutionError(
      "CANCELLED",
      "Execution was cancelled during observation.",
    );
  }

  if (outcome.status === "timeout") {
    throw new AgentExecutionError(
      "OBSERVATION_FAILED",
      `Observation timed out after ${context.timeoutMs} ms.`,
      { retryable: true },
    );
  }

  return outcome.value;
};

const defaultExecute: ActionExecutor = async (page, action, context) => {
  const outcome = await raceWithTimeout(
    executeAction(page, action, { timeoutMs: context.timeoutMs }),
    context.timeoutMs + 1_000,
    context.signal,
  );

  if (outcome.status === "aborted") {
    throw new AgentExecutionError(
      "CANCELLED",
      "Execution was cancelled during action execution.",
    );
  }

  if (outcome.status === "timeout") {
    throw new AgentExecutionError(
      "ACTION_FAILED",
      `Action timed out after ${context.timeoutMs} ms.`,
      { retryable: true },
    );
  }
};

type StopReason = "cancelled" | "timeout";

/**
 * Owns the overall deadline and combines it with the caller's cancellation
 * signal. Timeout and user cancellation share one AbortSignal but remain
 * distinguishable so the terminal result is accurate.
 */
class ExecutionGuard {
  private readonly controller = new AbortController();
  private readonly now: () => number;
  private readonly deadlineAt: number;
  private readonly external: AbortSignal | undefined;
  private readonly onExternalAbort: (() => void) | undefined;
  private readonly timer: ReturnType<typeof setTimeout>;
  private stopReason: StopReason | undefined;

  constructor(
    external: AbortSignal | undefined,
    maxDurationMs: number,
    now: () => number,
  ) {
    this.now = now;
    this.deadlineAt = now() + maxDurationMs;
    this.external = external;

    this.timer = setTimeout(() => {
      this.stop("timeout");
    }, maxDurationMs);
    this.timer.unref?.();

    if (external) {
      if (external.aborted) {
        this.stop("cancelled");
        this.onExternalAbort = undefined;
      } else {
        this.onExternalAbort = (): void => {
          this.stop("cancelled");
        };
        external.addEventListener("abort", this.onExternalAbort, {
          once: true,
        });
      }
    }
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get reason(): StopReason | undefined {
    return this.stopReason;
  }

  remainingMs(): number {
    return Math.max(0, this.deadlineAt - this.now());
  }

  check(): StopReason | undefined {
    if (this.stopReason) {
      return this.stopReason;
    }

    if (this.remainingMs() <= 0) {
      this.stop("timeout");
      return this.stopReason;
    }

    return undefined;
  }

  private stop(reason: StopReason): void {
    if (this.stopReason) {
      return;
    }
    this.stopReason = reason;
    this.controller.abort();
  }

  dispose(): void {
    clearTimeout(this.timer);
    if (this.external && this.onExternalAbort) {
      this.external.removeEventListener("abort", this.onExternalAbort);
    }
  }
}

class ExecutionEventEmitter {
  private sequence = 0;
  private terminated = false;

  constructor(
    private readonly handler: ((event: AgentEvent) => void) | undefined,
    private readonly logger: AgentLogger,
    private readonly now: () => number,
  ) {}

  emit(payload: AgentEventPayload): void {
    if (this.terminated) {
      return;
    }

    const isTerminal =
      payload.type === "execution_completed" ||
      payload.type === "execution_failed" ||
      payload.type === "execution_cancelled";

    if (isTerminal) {
      this.terminated = true;
    }

    const event = {
      ...payload,
      sequence: ++this.sequence,
      timestamp: new Date(this.now()).toISOString(),
    } as AgentEvent;

    if (!this.handler) {
      return;
    }

    try {
      this.handler(event);
    } catch (error) {
      this.logger.warn?.("onEvent callback threw; execution continues.", {
        error: describeError(error),
      });
    }
  }
}

function addUsage(
  target: AgentUsage | undefined,
  next: AgentUsage | undefined,
): AgentUsage | undefined {
  if (!next) {
    return target;
  }

  const result: AgentUsage = { ...target };
  if (typeof next.promptTokens === "number") {
    result.promptTokens = (result.promptTokens ?? 0) + next.promptTokens;
  }
  if (typeof next.completionTokens === "number") {
    result.completionTokens =
      (result.completionTokens ?? 0) + next.completionTokens;
  }
  if (typeof next.totalTokens === "number") {
    result.totalTokens = (result.totalTokens ?? 0) + next.totalTokens;
  }
  return result;
}

function isLoopProne(action: Action): action is ExecutableAction {
  return (
    action.type === "click" ||
    action.type === "type" ||
    action.type === "press" ||
    action.type === "navigate"
  );
}

function countEquivalentRecentSteps(
  history: StepRecord[],
  signature: string,
  fingerprint: string,
): number {
  let count = 0;

  for (let index = history.length - 1; index >= 0; index--) {
    const step = history[index];
    if (!step) {
      break;
    }

    if (
      step.signature !== signature ||
      step.observationFingerprint !== fingerprint
    ) {
      break;
    }

    if (
      step.outcome === "succeeded" ||
      step.outcome === "failed" ||
      step.outcome === "blocked"
    ) {
      count++;
    }
  }

  return count;
}

function formatResultContext(
  observation: AgentObservation | undefined,
  truncated: boolean,
): AgentResult["lastObservation"] {
  if (!observation) {
    return null;
  }

  return {
    title: observation.title,
    url: observation.url ? redactUrl(observation.url) : null,
    elementCount: observation.elements.length,
    truncated,
  };
}

/**
 * Execute a browser task against a caller-owned Playwright page.
 *
 * The engine never launches, navigates or closes the browser on its own. It
 * observes the page, requests validated decisions, executes actions, performs
 * explicit waits and always returns a structured result for expected outcomes.
 */
export async function runAgent(
  page: Page,
  goal: string,
  options: AgentOptions = {},
): Promise<AgentResult> {
  const now = options.now ?? Date.now;
  const logger = options.logger ?? defaultLogger;
  const limits = resolveExecutionLimits(options.limits);
  const trimmedGoal = typeof goal === "string" ? goal.trim() : "";

  const startMs = now();
  const startedAt = new Date(startMs).toISOString();

  const observe = options.observe ?? defaultObserve;
  const execute = options.execute ?? defaultExecute;
  const requester =
    options.requester ?? createOpenAiDecisionRequester(options.llm);

  let model = options.llm?.model ?? DEFAULT_LLM_MODEL;
  const guard = new ExecutionGuard(
    options.signal,
    limits.maxDurationMs,
    now,
  );
  const emitter = new ExecutionEventEmitter(options.onEvent, logger, now);

  const history: StepRecord[] = [];
  let decisionSteps = 0;
  let waitingMs = 0;
  let consecutiveBlocks = 0;
  let usage: AgentUsage | undefined;
  let lastObservationContext: AgentObservation | undefined;
  let lastObservationTruncated = false;

  const diagnostic = (info: LlmDiagnostic): void => {
    logger.debug?.("llm request", {
      phase: info.phase,
      step: info.step,
      attempt: info.attempt,
      messageCount: info.messageCount,
      payloadChars: info.payloadChars,
      ...(info.durationMs !== undefined
        ? { durationMs: info.durationMs }
        : {}),
      ...(info.status !== undefined ? { status: info.status } : {}),
      ...(info.errorCode ? { errorCode: info.errorCode } : {}),
      ...(info.retryInMs !== undefined ? { retryInMs: info.retryInMs } : {}),
    });
  };

  const makeResult = (
    status: AgentStatus,
    message: string,
    error?: AgentErrorInfo,
  ): AgentResult => {
    const finishedMs = now();
    return {
      status,
      success: status === "completed",
      goal: trimmedGoal,
      message,
      decisionSteps,
      startedAt,
      finishedAt: new Date(finishedMs).toISOString(),
      durationMs: Math.max(0, finishedMs - startMs),
      waitingMs,
      model,
      completion: {
        reportedByModel: status === "completed",
        verified: false,
      },
      lastObservation:
        lastObservationContext === undefined
          ? null
          : formatResultContext(
              lastObservationContext,
              lastObservationTruncated,
            ),
      ...(usage ? { usage } : {}),
      ...(error ? { error } : {}),
    };
  };

  const finishCompleted = (message: string): AgentResult => {
    const result = makeResult("completed", message);
    emitter.emit({
      type: "execution_completed",
      step: decisionSteps > 0 ? decisionSteps : null,
      status: "completed",
      message,
      decisionSteps,
      durationMs: result.durationMs,
    });
    return result;
  };

  const finishFailed = (
    status: AgentFailureStatus,
    code: AgentErrorCode,
    message: string,
  ): AgentResult => {
    const error: AgentErrorInfo = { code, message, recoverable: false };
    const result = makeResult(status, message, error);
    emitter.emit({
      type: "execution_failed",
      step: decisionSteps > 0 ? decisionSteps : null,
      status,
      error,
      decisionSteps,
      durationMs: result.durationMs,
    });
    return result;
  };

  const finishStopped = (reason: StopReason): AgentResult => {
    if (reason === "timeout") {
      return finishFailed(
        "timeout",
        "EXECUTION_TIMEOUT",
        `Execution exceeded the maximum duration of ${limits.maxDurationMs} ms.`,
      );
    }

    const error: AgentErrorInfo = {
      code: "CANCELLED",
      message: "Execution was cancelled.",
      recoverable: false,
    };
    const result = makeResult("cancelled", "Execution was cancelled.", error);
    emitter.emit({
      type: "execution_cancelled",
      step: decisionSteps > 0 ? decisionSteps : null,
      status: "cancelled",
      decisionSteps,
      durationMs: result.durationMs,
    });
    return result;
  };

  const finishIfStopped = (): AgentResult | undefined => {
    const reason = guard.check();
    return reason ? finishStopped(reason) : undefined;
  };

  try {
    if (trimmedGoal === "") {
      return finishFailed(
        "failed",
        "INVALID_GOAL",
        "A non-empty goal is required.",
      );
    }

    model = resolveLlmConfig(options.llm).model;

    emitter.emit({
      type: "execution_started",
      step: null,
      goal: trimmedGoal,
      model,
      maxDecisionSteps: limits.maxDecisionSteps,
      maxDurationMs: limits.maxDurationMs,
    });

    for (;;) {
      const stoppedAtStart = finishIfStopped();
      if (stoppedAtStart) {
        return stoppedAtStart;
      }

      if (decisionSteps >= limits.maxDecisionSteps) {
        return finishFailed(
          "max_steps",
          "MAX_STEPS_EXCEEDED",
          `Agent exceeded the maximum of ${limits.maxDecisionSteps} decision steps.`,
        );
      }

      const step = decisionSteps + 1;

      let observation: AgentObservation;
      try {
        observation = await observe(page, {
          signal: guard.signal,
          timeoutMs: limits.observationTimeoutMs,
        });
      } catch (error) {
        const stopped = finishIfStopped();
        if (stopped) {
          return stopped;
        }

        return finishFailed(
          "failed",
          "OBSERVATION_FAILED",
          `Failed to observe the page: ${describeError(error)}`,
        );
      }

      lastObservationContext = observation;
      const fingerprint = observationFingerprint(observation);

      const built = buildConversation({
        goal: trimmedGoal,
        systemPrompt: SYSTEM_PROMPT,
        observation,
        steps: history,
        limits,
        decisionStep: step,
      });

      lastObservationTruncated = built.observation.truncated;

      emitter.emit({
        type: "observation",
        step,
        title: observation.title,
        url: observation.url ? redactUrl(observation.url) : null,
        elementCount: observation.elements.length,
        truncated: built.observation.truncated,
      });

      decisionSteps = step;

      emitter.emit({
        type: "decision_requested",
        step,
        messageCount: built.messages.length,
        payloadChars: built.payloadChars,
        model,
      });

      let decision;
      try {
        decision = await decideAction(built.messages, {
          signal: guard.signal,
          timeoutMs: limits.llmRequestTimeoutMs,
          maxRetries: limits.llmMaxRetries,
          remainingMs: guard.remainingMs(),
          requester,
          model,
          step,
          onDiagnostic: diagnostic,
          now,
        });
      } catch (error) {
        const stopped = finishIfStopped();
        if (stopped) {
          return stopped;
        }

        if (error instanceof InvalidActionError) {
          const message = describeError(error);
          history.push({
            step,
            actionSummary: "invalid decision",
            signature: null,
            outcome: "invalid",
            error: message,
            observationFingerprint: fingerprint,
          });
          emitter.emit({
            type: "recoverable_error",
            step,
            error: {
              code: "ACTION_INVALID",
              message,
              recoverable: true,
            },
            action: null,
          });
          continue;
        }

        if (error instanceof AgentExecutionError) {
          if (error.code === "CANCELLED") {
            return finishStopped(guard.reason ?? "cancelled");
          }
          if (error.code === "EXECUTION_TIMEOUT") {
            return finishFailed("timeout", "EXECUTION_TIMEOUT", error.message);
          }
          return finishFailed("failed", error.code, error.message);
        }

        return finishFailed(
          "failed",
          "LLM_REQUEST_FAILED",
          `LLM request failed: ${describeError(error)}`,
        );
      }

      usage = addUsage(usage, decision.usage);

      emitter.emit({
        type: "decision_received",
        step,
        durationMs: decision.durationMs,
        attempts: decision.attempts,
        finishReason: decision.finishReason,
        action: summarizeAction(decision.action),
      });

      const action = decision.action;

      if (action.type === "done") {
        history.push({
          step,
          actionSummary: formatActionForHistory(action),
          signature: actionSignature(action),
          outcome: "succeeded",
          observationFingerprint: fingerprint,
        });
        return finishCompleted(action.message);
      }

      if (action.type === "wait") {
        if (action.durationMs > limits.maxWaitMs) {
          const message = `Requested wait of ${action.durationMs} ms exceeds the maximum of ${limits.maxWaitMs} ms.`;
          history.push({
            step,
            actionSummary: formatActionForHistory(action),
            signature: null,
            outcome: "invalid",
            error: message,
            observationFingerprint: fingerprint,
          });
          emitter.emit({
            type: "recoverable_error",
            step,
            error: {
              code: "ACTION_INVALID",
              message,
              recoverable: true,
            },
            action: summarizeAction(action),
          });
          continue;
        }

        const remaining = guard.remainingMs();
        if (remaining <= 0) {
          return finishStopped("timeout");
        }

        const effectiveWaitMs = Math.min(action.durationMs, remaining);
        const reason = action.reason ?? null;

        emitter.emit({
          type: "waiting_started",
          step,
          durationMs: effectiveWaitMs,
          requestedDurationMs: action.durationMs,
          reason,
        });

        const waitStarted = now();
        const waitOutcome = await sleep(effectiveWaitMs, guard.signal);
        const waitedMs = Math.max(0, now() - waitStarted);
        waitingMs += waitedMs;

        if (waitOutcome === "aborted") {
          // A cancelled/timed-out wait must not report success and must not
          // trigger another LLM request.
          return finishStopped(guard.reason ?? "cancelled");
        }

        emitter.emit({
          type: "waiting_completed",
          step,
          durationMs: waitedMs,
          reason,
        });

        history.push({
          step,
          actionSummary: formatActionForHistory(action),
          signature: null,
          outcome: "waited",
          observationFingerprint: fingerprint,
        });

        continue;
      }

      const signature = actionSignature(action);

      if (
        isLoopProne(action) &&
        countEquivalentRecentSteps(history, signature, fingerprint) >=
          limits.repeatedActionThreshold - 1
      ) {
        const message =
          "A repeated equivalent action was proposed without a meaningful page change. Choose a different action or a recovery strategy.";
        history.push({
          step,
          actionSummary: formatActionForHistory(action),
          signature,
          outcome: "blocked",
          error: message,
          observationFingerprint: fingerprint,
        });
        emitter.emit({
          type: "recoverable_error",
          step,
          error: {
            code: "REPEATED_ACTION_LOOP",
            message,
            recoverable: true,
          },
          action: summarizeAction(action),
        });
        consecutiveBlocks++;

        if (consecutiveBlocks >= limits.maxRepeatedActionBlocks) {
          return finishFailed(
            "failed",
            "REPEATED_ACTION_LOOP",
            "Agent repeatedly proposed the same action without progress.",
          );
        }

        continue;
      }

      consecutiveBlocks = 0;

      if (options.authorizeAction) {
        let approval;
        try {
          approval = await options.authorizeAction({
            goal: trimmedGoal,
            step,
            action,
          });
        } catch (error) {
          const stoppedDuringApproval = finishIfStopped();
          if (stoppedDuringApproval) {
            return stoppedDuringApproval;
          }

          return finishFailed(
            "failed",
            "AUTHORIZATION_DENIED",
            `Authorization check failed: ${describeError(error)}`,
          );
        }

        const stoppedAfterApproval = finishIfStopped();
        if (stoppedAfterApproval) {
          return stoppedAfterApproval;
        }

        if (!approval.approved) {
          const message =
            approval.reason ?? "The proposed action was not authorized.";
          history.push({
            step,
            actionSummary: formatActionForHistory(action),
            signature,
            outcome: "blocked",
            error: message,
            observationFingerprint: fingerprint,
          });
          emitter.emit({
            type: "recoverable_error",
            step,
            error: {
              code: "AUTHORIZATION_DENIED",
              message,
              recoverable: true,
            },
            action: summarizeAction(action),
          });
          continue;
        }
      }

      const executable = action as ExecutableAction;
      const actionSummary = summarizeAction(executable);
      const actionStartedAt = now();

      const stoppedBeforeAction = finishIfStopped();
      if (stoppedBeforeAction) {
        return stoppedBeforeAction;
      }

      emitter.emit({
        type: "action_started",
        step,
        action: actionSummary,
      });

      try {
        await execute(page, executable, {
          signal: guard.signal,
          timeoutMs: limits.actionTimeoutMs,
        });

        const durationMs = Math.max(0, now() - actionStartedAt);

        emitter.emit({
          type: "action_succeeded",
          step,
          action: actionSummary,
          durationMs,
        });

        history.push({
          step,
          actionSummary: formatActionForHistory(executable),
          signature,
          outcome: "succeeded",
          observationFingerprint: fingerprint,
        });
      } catch (error) {
        const stoppedAfterAction = finishIfStopped();
        if (stoppedAfterAction) {
          return stoppedAfterAction;
        }

        const errorInfo = toAgentErrorInfo(error, "ACTION_FAILED", true);
        const durationMs = Math.max(0, now() - actionStartedAt);

        emitter.emit({
          type: "action_failed",
          step,
          action: actionSummary,
          error: errorInfo,
          durationMs,
        });

        history.push({
          step,
          actionSummary: formatActionForHistory(executable),
          signature,
          outcome: "failed",
          error: errorInfo.message,
          observationFingerprint: fingerprint,
        });

        emitter.emit({
          type: "recoverable_error",
          step,
          error: errorInfo,
          action: actionSummary,
        });
      }
    }
  } catch (error) {
    if (error instanceof AgentExecutionError) {
      return finishFailed("failed", error.code, error.message);
    }

    return finishFailed(
      "failed",
      "UNEXPECTED_ERROR",
      `Unexpected execution failure: ${describeError(error)}`,
    );
  } finally {
    guard.dispose();
  }
}
