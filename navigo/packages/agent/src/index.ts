/**
 * Side-effect-free package entry point.
 *
 * Importing `@repo/agent` must not read `process.argv`, launch a browser,
 * start a task, make an LLM request or require provider credentials. Those
 * concerns live in `cli.ts` and in the caller that owns the browser lifecycle.
 */
export { runAgent } from "./run-agent.js";
export type {
  AgentLogger,
  AgentOperationContext,
  AgentOptions,
  ActionExecutor,
  ObservationProvider,
} from "./run-agent.js";
export type { AgentObservation } from "./context.js";

export {
  BROWSER_ACTION_JSON_SCHEMA,
  createOpenAiDecisionRequester,
  decideAction,
} from "./decide-action.js";
export type {
  DecideActionOptions,
  DecisionRequest,
  DecisionRequester,
  DecisionResponse,
  DecisionResult,
  LlmDiagnostic,
} from "./decide-action.js";

export { AgentExecutionError, InvalidActionError } from "./errors.js";
export type { AgentLlmConfig } from "./client.js";
export { SYSTEM_PROMPT } from "./systemPrompt.js";

export * from "@repo/shared";
