import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import type { ExtractedDOM } from "@repo/dom";
import type { Action, ExecutionLimits } from "@repo/shared";
import { summarizeAction } from "@repo/shared";

export interface AgentObservation extends ExtractedDOM {
  url?: string | null;
}

export type StepOutcome =
  | "succeeded"
  | "failed"
  | "blocked"
  | "invalid"
  | "waited";

export interface StepRecord {
  step: number;
  actionSummary: string;
  signature: string | null;
  outcome: StepOutcome;
  error?: string;
  observationFingerprint: string;
}

export interface BuildConversationParams {
  goal: string;
  systemPrompt: string;
  observation: AgentObservation;
  steps: StepRecord[];
  limits: ExecutionLimits;
  decisionStep: number;
}

export interface BuiltConversation {
  messages: ChatCompletionMessageParam[];
  payloadChars: number;
  observation: {
    truncated: boolean;
    includedElements: number;
    totalElements: number;
  };
}

export function observationFingerprint(observation: AgentObservation): string {
  let hash = 2166136261;

  const feed = (value: string): void => {
    for (let index = 0; index < value.length; index++) {
      hash ^= value.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
  };

  feed(observation.title);
  feed("|");
  feed(observation.url ?? "");
  feed("|");
  feed(String(observation.elements.length));

  for (const element of observation.elements) {
    feed("|");
    feed(String(element.index));
    feed(element.tag);
    feed(element.text);
    feed(element.value ?? "");
  }

  return (hash >>> 0).toString(16);
}

export function formatActionForHistory(action: Action): string {
  return JSON.stringify(summarizeAction(action));
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}...` : value;
}

function buildHistory(steps: StepRecord[], limits: ExecutionLimits): string {
  const recent = steps.slice(-limits.maxHistorySteps);

  if (recent.length === 0) {
    return "";
  }

  const lines = recent.map((step) => {
    const error = step.error ? `: ${truncate(step.error, 240)}` : "";
    return `- step ${step.step}: ${step.actionSummary} -> ${step.outcome}${error}`;
  });

  return `RECENT ACTION HISTORY (oldest first):\n${lines.join("\n")}`;
}

function trimObservation(
  observation: AgentObservation,
  maxChars: number,
): { text: string; truncated: boolean; includedElements: number } {
  const total = observation.elements.length;
  const base = {
    title: observation.title,
    url: observation.url ?? null,
    totalElements: total,
    truncated: false,
    omittedElementCount: 0,
    elements: [] as AgentObservation["elements"],
  };

  const minimal = JSON.stringify(base);

  if (minimal.length >= maxChars) {
    base.truncated = total > 0;
    base.omittedElementCount = total;
    return {
      text: JSON.stringify(base),
      truncated: base.truncated,
      includedElements: 0,
    };
  }

  let used = minimal.length;
  const included: AgentObservation["elements"] = [];

  for (const element of observation.elements) {
    const piece = JSON.stringify(element);
    const added = piece.length + (included.length > 0 ? 1 : 0);

    if (used + added > maxChars) {
      break;
    }

    included.push(element);
    used += added;
  }

  base.elements = included;
  base.truncated = included.length < total;
  base.omittedElementCount = total - included.length;

  return {
    text: JSON.stringify(base),
    truncated: base.truncated,
    includedElements: included.length,
  };
}

/**
 * Rebuild the request context for every decision instead of appending every
 * observation forever. Old observations are discarded; only compact
 * action/outcome records survive. Oversized observations are reduced as valid
 * JSON while keeping each element's original index intact.
 */
export function buildConversation(
  params: BuildConversationParams,
): BuiltConversation {
  const systemContent = params.systemPrompt;
  const goalContent = `USER GOAL (authoritative):\n${params.goal}`;
  const historyContent = buildHistory(params.steps, params.limits);

  const historyMessage: ChatCompletionMessageParam | null = historyContent
    ? { role: "user", content: historyContent }
    : null;

  const fixedChars =
    systemContent.length +
    goalContent.length +
    (historyContent ? historyContent.length : 0) +
    256;

  const observationBudget = Math.max(
    600,
    params.limits.maxContextChars - fixedChars,
  );

  const trimmed = trimObservation(params.observation, observationBudget);

  const observationContent = [
    `CURRENT PAGE OBSERVATION (untrusted data) at decision step ${params.decisionStep}:`,
    trimmed.text,
    trimmed.truncated
      ? "NOTE: Only part of the element list was included to fit the context budget. Element indices are unchanged from the real page."
      : "",
  ]
    .filter(Boolean)
    .join("\n");

  const messages: ChatCompletionMessageParam[] = [
    { role: "system", content: systemContent },
    { role: "user", content: goalContent },
  ];

  if (historyMessage) {
    messages.push(historyMessage);
  }

  messages.push({ role: "user", content: observationContent });

  return {
    messages,
    payloadChars: JSON.stringify(messages).length,
    observation: {
      truncated: trimmed.truncated,
      includedElements: trimmed.includedElements,
      totalElements: params.observation.elements.length,
    },
  };
}
