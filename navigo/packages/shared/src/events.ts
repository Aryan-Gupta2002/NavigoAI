import type { Action, ActionSummary, WaitCondition } from "./action.js";
import type { AgentErrorInfo, AgentFailureStatus } from "./result.js";

export type AgentEventType =
  | "execution_started"
  | "observation"
  | "decision_requested"
  | "decision_received"
  | "action_started"
  | "action_succeeded"
  | "action_failed"
  | "waiting_started"
  | "waiting_completed"
  | "recoverable_error"
  | "execution_completed"
  | "execution_failed"
  | "execution_cancelled";

interface AgentEventBase {
  /** Monotonically increasing within a single execution, starting at 1. */
  sequence: number;
  timestamp: string;
  /** Decision step this event belongs to, or null before the first decision. */
  step: number | null;
}

export interface ExecutionStartedEvent extends AgentEventBase {
  type: "execution_started";
  goal: string;
  model: string;
  maxDecisionSteps: number;
  maxDurationMs: number;
}

export interface ObservationEvent extends AgentEventBase {
  type: "observation";
  title: string;
  url: string | null;
  elementCount: number;
  truncated: boolean;
  pageTextLength?: number;
  frameCount?: number;
}

export interface DecisionRequestedEvent extends AgentEventBase {
  type: "decision_requested";
  messageCount: number;
  payloadChars: number;
  model: string;
}

export interface DecisionReceivedEvent extends AgentEventBase {
  type: "decision_received";
  durationMs: number;
  attempts: number;
  finishReason: string | null;
  action: ActionSummary;
}

export interface ActionStartedEvent extends AgentEventBase {
  type: "action_started";
  action: ActionSummary;
}

export interface ActionSucceededEvent extends AgentEventBase {
  type: "action_succeeded";
  action: ActionSummary;
  durationMs: number;
}

export interface ActionFailedEvent extends AgentEventBase {
  type: "action_failed";
  action: ActionSummary;
  error: AgentErrorInfo;
  durationMs: number;
}

/**
 * Event-safe description of a condition wait. Text and URL targets are
 * represented by lengths so page content is not duplicated into events.
 */
export interface WaitConditionSummary {
  condition: WaitCondition;
  index: number | null;
  textLength: number | null;
  urlLength: number | null;
  timeoutMs: number;
}

export interface WaitingStartedEvent extends AgentEventBase {
  type: "waiting_started";
  /** Effective duration after clamping to the remaining budget. */
  durationMs: number;
  /** Duration originally requested by the model. */
  requestedDurationMs: number;
  reason: string | null;
  /** Present only for condition-based waits. */
  condition?: WaitConditionSummary;
}

export interface WaitingCompletedEvent extends AgentEventBase {
  type: "waiting_completed";
  durationMs: number;
  reason: string | null;
  /** Present only for condition-based waits that were satisfied. */
  condition?: WaitConditionSummary;
  satisfied?: boolean;
}

export interface RecoverableErrorEvent extends AgentEventBase {
  type: "recoverable_error";
  error: AgentErrorInfo;
  action: ActionSummary | null;
}

export interface ExecutionCompletedEvent extends AgentEventBase {
  type: "execution_completed";
  status: "completed";
  message: string;
  decisionSteps: number;
  durationMs: number;
}

export interface ExecutionFailedEvent extends AgentEventBase {
  type: "execution_failed";
  status: AgentFailureStatus;
  error: AgentErrorInfo;
  decisionSteps: number;
  durationMs: number;
}

export interface ExecutionCancelledEvent extends AgentEventBase {
  type: "execution_cancelled";
  status: "cancelled";
  decisionSteps: number;
  durationMs: number;
}

export type AgentEvent =
  | ExecutionStartedEvent
  | ObservationEvent
  | DecisionRequestedEvent
  | DecisionReceivedEvent
  | ActionStartedEvent
  | ActionSucceededEvent
  | ActionFailedEvent
  | WaitingStartedEvent
  | WaitingCompletedEvent
  | RecoverableErrorEvent
  | ExecutionCompletedEvent
  | ExecutionFailedEvent
  | ExecutionCancelledEvent;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

/** Event body supplied by the engine; the emitter adds sequence/timestamp. */
export type AgentEventPayload = DistributiveOmit<
  AgentEvent,
  "sequence" | "timestamp"
>;

export const TERMINAL_EVENT_TYPES: ReadonlySet<AgentEventType> = new Set([
  "execution_completed",
  "execution_failed",
  "execution_cancelled",
]);

export function isTerminalEventType(type: AgentEventType): boolean {
  return TERMINAL_EVENT_TYPES.has(type);
}

export type AgentEventHandler = (event: AgentEvent) => void;

export type AuthorizationDecision =
  | { approved: true }
  | { approved: false; reason?: string };

export interface AuthorizationRequest {
  goal: string;
  step: number;
  action: Action;
  /** True only when the engine's current consequential-action policy requires user approval. */
  requiresApproval: boolean;
}

/**
 * Integration boundary for the future backend approval workflow. When absent
 * the engine applies conservative heuristics and refuses clearly consequential
 * actions rather than fabricating approval.
 */
export type AuthorizationHandler = (
  request: AuthorizationRequest,
) => Promise<AuthorizationDecision> | AuthorizationDecision;
