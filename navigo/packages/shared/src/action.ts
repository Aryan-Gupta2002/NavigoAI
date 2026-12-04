import { z } from "zod";

/**
 * Absolute safety ceiling for a single wait. The engine applies the smaller,
 * configurable `maxWaitMs` limit on top of this. This value exists so a
 * malformed or malicious model response can never request an unbounded wait.
 */
export const ABSOLUTE_MAX_WAIT_MS = 10 * 60 * 1000;

export function isAllowedNavigationUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

export function redactUrl(value: string): string {
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return value.split("?")[0] ?? value;
  }
}

const indexSchema = z.number().int().nonnegative();
const navigationUrlSchema = z
  .string()
  .trim()
  .min(1)
  .refine(isAllowedNavigationUrl, {
    message: "navigate requires an absolute http(s) URL",
  });
const waitDurationSchema = z
  .number()
  .int()
  .positive()
  .max(ABSOLUTE_MAX_WAIT_MS, {
    message: `durationMs must be <= ${ABSOLUTE_MAX_WAIT_MS}`,
  });

export const clickActionSchema = z.object({
  type: z.literal("click"),
  index: indexSchema,
});

export const typeActionSchema = z.object({
  type: z.literal("type"),
  index: indexSchema,
  // An empty string is allowed because typing "" is a legitimate way to
  // clear an input field. A missing/null text is not allowed.
  text: z.string().max(10_000),
});

export const pressActionSchema = z.object({
  type: z.literal("press"),
  index: indexSchema,
  key: z.string().trim().min(1).max(64),
});

export const navigateActionSchema = z.object({
  type: z.literal("navigate"),
  url: navigationUrlSchema,
});

export const waitActionSchema = z.object({
  type: z.literal("wait"),
  durationMs: waitDurationSchema,
  reason: z.string().trim().min(1).max(500).optional(),
});

// Phase 2 integration point: condition-based waiting (selector, navigation,
// page state) will be added as a separate action variant only after the browser
// layer actually implements it. It is intentionally not advertised to the LLM
// in Phase 1.

export const doneActionSchema = z.object({
  type: z.literal("done"),
  message: z.string().trim().min(1).max(4_000),
});

export const actionSchema = z.discriminatedUnion("type", [
  clickActionSchema,
  typeActionSchema,
  pressActionSchema,
  navigateActionSchema,
  waitActionSchema,
  doneActionSchema,
]);

export type Action = z.infer<typeof actionSchema>;
export type ClickAction = z.infer<typeof clickActionSchema>;
export type TypeAction = z.infer<typeof typeActionSchema>;
export type PressAction = z.infer<typeof pressActionSchema>;
export type NavigateAction = z.infer<typeof navigateActionSchema>;
export type WaitAction = z.infer<typeof waitActionSchema>;
export type DoneAction = z.infer<typeof doneActionSchema>;

/** Actions that the browser executor can actually perform. */
export type ExecutableAction = Exclude<Action, WaitAction | DoneAction>;

const rawActionSchema = z.object({
  type: z.string(),
  index: z.number().nullable().optional(),
  text: z.string().nullable().optional(),
  key: z.string().nullable().optional(),
  url: z.string().nullable().optional(),
  message: z.string().nullable().optional(),
  durationMs: z.number().nullable().optional(),
  reason: z.string().nullable().optional(),
});

export type ActionValidationResult =
  | { ok: true; action: Action }
  | { ok: false; code: "INVALID_ACTION"; message: string };

function invalid(message: string): ActionValidationResult {
  return { ok: false, code: "INVALID_ACTION", message };
}

function firstIssueMessage(
  result: z.ZodSafeParseResult<Action>,
): string {
  if (result.success) {
    return "";
  }
  const issue = result.error.issues[0];
  return issue?.message ?? "Invalid action";
}

/**
 * Validate an untrusted, model-provided action before it can reach the browser.
 * The raw shape mirrors the provider's strict JSON schema: every field is
 * present, unused fields are `null`, and type-specific requirements are
 * enforced here rather than trusted from the model.
 */
export function parseAction(input: unknown): ActionValidationResult {
  const base = rawActionSchema.safeParse(input);

  if (!base.success) {
    return invalid("Action must be a JSON object with a string type field.");
  }

  const raw = base.data;
  let candidate: unknown;

  switch (raw.type) {
    case "click": {
      if (raw.index == null) {
        return invalid("click requires an integer index.");
      }
      candidate = { type: "click", index: raw.index };
      break;
    }

    case "type": {
      if (raw.index == null) {
        return invalid("type requires an integer index and text.");
      }
      if (raw.text == null) {
        return invalid("type requires non-null text.");
      }
      candidate = { type: "type", index: raw.index, text: raw.text };
      break;
    }

    case "press": {
      if (raw.index == null) {
        return invalid("press requires an integer index and key.");
      }
      if (raw.key == null || raw.key.trim() === "") {
        return invalid("press requires a non-empty key.");
      }
      candidate = { type: "press", index: raw.index, key: raw.key };
      break;
    }

    case "navigate": {
      if (raw.url == null || raw.url.trim() === "") {
        return invalid("navigate requires a URL.");
      }
      candidate = { type: "navigate", url: raw.url };
      break;
    }

    case "wait": {
      if (raw.durationMs == null) {
        return invalid("wait requires a durationMs value.");
      }
      candidate = {
        type: "wait",
        durationMs: raw.durationMs,
        ...(raw.reason != null && raw.reason.trim() !== ""
          ? { reason: raw.reason }
          : {}),
      };
      break;
    }

    case "done": {
      if (raw.message == null || raw.message.trim() === "") {
        return invalid("done requires a non-empty completion message.");
      }
      candidate = { type: "done", message: raw.message };
      break;
    }

    default:
      return invalid(`Unsupported action type "${raw.type}".`);
  }

  const parsed = actionSchema.safeParse(candidate);

  if (!parsed.success) {
    return invalid(firstIssueMessage(parsed));
  }

  return { ok: true, action: parsed.data };
}

export type ActionSummary =
  | { type: "click"; index: number }
  | { type: "type"; index: number; textLength: number }
  | { type: "press"; index: number; key: string }
  | { type: "navigate"; url: string }
  | { type: "wait"; durationMs: number; reason: string | null }
  | { type: "done"; message: string };

/**
 * Event-safe projection of an action. Typed text is replaced by its length and
 * navigation URLs have credentials, query strings and fragments removed.
 */
export function summarizeAction(action: Action): ActionSummary {
  switch (action.type) {
    case "click":
      return { type: "click", index: action.index };
    case "type":
      return {
        type: "type",
        index: action.index,
        textLength: action.text.length,
      };
    case "press":
      return { type: "press", index: action.index, key: action.key };
    case "navigate":
      return { type: "navigate", url: redactUrl(action.url) };
    case "wait":
      return {
        type: "wait",
        durationMs: action.durationMs,
        reason: action.reason ?? null,
      };
    case "done":
      return {
        type: "done",
        message:
          action.message.length > 300
            ? `${action.message.slice(0, 300)}...`
            : action.message,
      };
  }
}

/**
 * Stable signature used by repeated-action detection. It intentionally ignores
 * incidental formatting but keeps values that change the real effect.
 */
export function actionSignature(action: Action): string {
  switch (action.type) {
    case "click":
      return `click:${action.index}`;
    case "type":
      return `type:${action.index}:${action.text}`;
    case "press":
      return `press:${action.index}:${action.key}`;
    case "navigate": {
      try {
        const url = new URL(action.url);
        return `navigate:${url.protocol}//${url.host}${url.pathname}`;
      } catch {
        return `navigate:${action.url}`;
      }
    }
    case "wait":
      return `wait:${action.durationMs}`;
    case "done":
      return `done:${action.message}`;
  }
}
