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
    /** Indices actually included in the observation sent to the model. */
    includedIndices: number[];
  };
}

/**
 * Fingerprint of meaningful page state. Volatile metadata such as the snapshot
 * id, frame ids and capture timestamps is deliberately excluded so repeated
 * action detection is not defeated by a new observation wrapper.
 */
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
  feed("|");
  feed(observation.pageText ?? "");
  feed("|");
  feed(String(observation.scroll?.x ?? 0));
  feed(":");
  feed(String(observation.scroll?.y ?? 0));
  feed(":");
  feed(String(observation.scroll?.documentHeight ?? 0));

  for (const element of observation.elements) {
    feed("|");
    feed(String(element.index));
    feed(element.tag);
    feed(element.role ?? "");
    feed(element.text ?? "");
    feed(element.accessibleName ?? "");
    feed(element.value ?? "");
    feed(element.href ?? "");
    feed(element.checked === undefined ? "" : String(element.checked));
    feed(element.selected === undefined ? "" : String(element.selected));
    feed(element.expanded === undefined ? "" : String(element.expanded));
    feed(element.disabled ? "disabled" : "");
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

interface TrimmedObservation {
  text: string;
  truncated: boolean;
  includedElements: number;
  includedIndices: number[];
}

function trimObservation(
  observation: AgentObservation,
  maxChars: number,
): TrimmedObservation {
  const total = observation.elements.length;
  const originalPageText = observation.pageText ?? "";

  const base = {
    title: observation.title,
    url: observation.url ?? null,
    totalElements: total,
    truncated: false,
    omittedElementCount: 0,
    pageText: originalPageText,
    scroll: observation.scroll ?? null,
    elements: [] as AgentObservation["elements"],
  };

  let minimal = JSON.stringify(base);

  // If the page text alone is too large, reduce it before dropping elements.
  if (minimal.length >= maxChars) {
    const emptyPageTextSize = JSON.stringify({
      ...base,
      pageText: "",
    }).length;
    const available = Math.max(0, maxChars - emptyPageTextSize - 64);
    base.pageText = originalPageText.slice(0, available);
    minimal = JSON.stringify(base);
  }

  if (minimal.length >= maxChars) {
    base.pageText = "";
    base.truncated = total > 0;
    base.omittedElementCount = total;
    return {
      text: JSON.stringify(base),
      truncated: base.truncated,
      includedElements: 0,
      includedIndices: [],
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
  base.truncated =
    included.length < total || base.pageText.length < originalPageText.length;
  base.omittedElementCount = total - included.length;

  return {
    text: JSON.stringify(base),
    truncated: base.truncated,
    includedElements: included.length,
    includedIndices: included.map((element) => element.index),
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
      ? "NOTE: Only part of the observation was included to fit the context budget. Element indices are unchanged from the real page."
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
      includedIndices: trimmed.includedIndices,
    },
  };
}
