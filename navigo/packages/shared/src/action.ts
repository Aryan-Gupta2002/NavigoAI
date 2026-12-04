import { z } from "zod";

/**
 * Absolute safety ceiling for a single wait. The engine applies the smaller,
 * configurable `maxWaitMs` limit on top of this. This value exists so a
 * malformed or malicious model response can never request an unbounded wait.
 */
export const ABSOLUTE_MAX_WAIT_MS = 10 * 60 * 1000;

/** Practical ceiling for a single scroll action, in pixels. */
export const ABSOLUTE_MAX_SCROLL_AMOUNT = 5_000;

export function isAllowedNavigationUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return false;
    }
    // Embedded credentials are never accepted from model-directed navigation.
    if (url.username !== "" || url.password !== "") {
      return false;
    }
    return true;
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
    message: "navigate requires an absolute http(s) URL without credentials",
  });
const waitDurationSchema = z
  .number()
  .int()
  .positive()
  .max(ABSOLUTE_MAX_WAIT_MS, {
    message: `durationMs must be <= ${ABSOLUTE_MAX_WAIT_MS}`,
  });

export const scrollDirectionSchema = z.enum(["up", "down", "left", "right"]);
export type ScrollDirection = z.infer<typeof scrollDirectionSchema>;

export const waitConditionSchema = z.enum([
  "element_visible",
  "element_hidden",
  "text_visible",
  "url_contains",
  "dom_ready",
]);
export type WaitCondition = z.infer<typeof waitConditionSchema>;

const scrollAmountSchema = z
  .number()
  .int()
  .positive()
  .max(ABSOLUTE_MAX_SCROLL_AMOUNT, {
    message: `amount must be <= ${ABSOLUTE_MAX_SCROLL_AMOUNT}`,
  });

const waitTimeoutSchema = z
  .number()
  .int()
  .positive()
  .max(ABSOLUTE_MAX_WAIT_MS, {
    message: `timeoutMs must be <= ${ABSOLUTE_MAX_WAIT_MS}`,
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

export const scrollActionSchema = z.object({
  type: z.literal("scroll"),
  direction: scrollDirectionSchema,
  amount: scrollAmountSchema.optional(),
  index: indexSchema.optional(),
});

export const selectActionSchema = z
  .object({
    type: z.literal("select"),
    index: indexSchema,
    value: z.string().max(1_000).optional(),
    label: z.string().trim().min(1).max(1_000).optional(),
  })
  .refine(
    (action) =>
      (action.value !== undefined ? 1 : 0) +
        (action.label !== undefined ? 1 : 0) ===
      1,
    {
      message: "select requires exactly one of value or label",
    },
  );

export const waitForActionSchema = z
  .object({
    type: z.literal("wait_for"),
    condition: waitConditionSchema,
    index: indexSchema.optional(),
    text: z.string().trim().min(1).max(2_000).optional(),
    url: z.string().trim().min(1).max(2_000).optional(),
    timeoutMs: waitTimeoutSchema,
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .refine(
    (action) => {
      switch (action.condition) {
        case "element_visible":
        case "element_hidden":
          return (
            action.index !== undefined &&
            action.text === undefined &&
            action.url === undefined
          );
        case "text_visible":
          return (
            action.text !== undefined &&
            action.index === undefined &&
            action.url === undefined
          );
        case "url_contains":
          return (
            action.url !== undefined &&
            action.index === undefined &&
            action.text === undefined
          );
        case "dom_ready":
          return (
            action.index === undefined &&
            action.text === undefined &&
            action.url === undefined
          );
      }
    },
    {
      message: "wait_for condition-specific fields are invalid",
    },
  );

export const hoverActionSchema = z.object({
  type: z.literal("hover"),
  index: indexSchema,
});

export const doneActionSchema = z.object({
  type: z.literal("done"),
  message: z.string().trim().min(1).max(4_000),
});

export const actionSchema = z.union([
  clickActionSchema,
  typeActionSchema,
  pressActionSchema,
  navigateActionSchema,
  waitActionSchema,
  scrollActionSchema,
  selectActionSchema,
  waitForActionSchema,
  hoverActionSchema,
  doneActionSchema,
]);

export type Action = z.infer<typeof actionSchema>;
export type ClickAction = z.infer<typeof clickActionSchema>;
export type TypeAction = z.infer<typeof typeActionSchema>;
export type PressAction = z.infer<typeof pressActionSchema>;
export type NavigateAction = z.infer<typeof navigateActionSchema>;
export type WaitAction = z.infer<typeof waitActionSchema>;
export type ScrollAction = z.infer<typeof scrollActionSchema>;
export type SelectAction = z.infer<typeof selectActionSchema>;
export type WaitForAction = z.infer<typeof waitForActionSchema>;
export type HoverAction = z.infer<typeof hoverActionSchema>;
export type DoneAction = z.infer<typeof doneActionSchema>;

/** Actions that the browser executor can actually perform. */
export type ExecutableAction = Exclude<
  Action,
  WaitAction | WaitForAction | DoneAction
>;

/** Actions that reference an element index in the latest observation. */
export type IndexedAction = Extract<
  Action,
  { index: number }
>;

const rawActionSchema = z.object({
  type: z.string(),
  index: z.number().nullable().optional(),
  text: z.string().nullable().optional(),
  key: z.string().nullable().optional(),
  url: z.string().nullable().optional(),
  message: z.string().nullable().optional(),
  durationMs: z.number().nullable().optional(),
  reason: z.string().nullable().optional(),
  direction: z.string().nullable().optional(),
  amount: z.number().nullable().optional(),
  value: z.string().nullable().optional(),
  label: z.string().nullable().optional(),
  condition: z.string().nullable().optional(),
  timeoutMs: z.number().nullable().optional(),
});

export type ActionValidationResult =
  | { ok: true; action: Action }
  | { ok: false; code: "INVALID_ACTION"; message: string };

function invalid(message: string): ActionValidationResult {
  return { ok: false, code: "INVALID_ACTION", message };
}

function firstIssueMessage(result: z.ZodSafeParseResult<Action>): string {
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

    case "scroll": {
      if (raw.direction == null || raw.direction.trim() === "") {
        return invalid("scroll requires a direction.");
      }
      candidate = {
        type: "scroll",
        direction: raw.direction,
        ...(raw.amount != null ? { amount: raw.amount } : {}),
        ...(raw.index != null ? { index: raw.index } : {}),
      };
      break;
    }

    case "select": {
      if (raw.index == null) {
        return invalid("select requires an integer index.");
      }
      const hasValue = raw.value != null;
      const hasLabel = raw.label != null;
      if (hasValue === hasLabel) {
        return invalid("select requires exactly one of value or label.");
      }
      candidate = {
        type: "select",
        index: raw.index,
        ...(hasValue ? { value: raw.value } : { label: raw.label }),
      };
      break;
    }

    case "wait_for": {
      if (raw.condition == null || raw.condition.trim() === "") {
        return invalid("wait_for requires a condition.");
      }
      if (raw.timeoutMs == null) {
        return invalid("wait_for requires a timeoutMs value.");
      }
      candidate = {
        type: "wait_for",
        condition: raw.condition,
        timeoutMs: raw.timeoutMs,
        ...(raw.index != null ? { index: raw.index } : {}),
        ...(raw.text != null ? { text: raw.text } : {}),
        ...(raw.url != null ? { url: raw.url } : {}),
        ...(raw.reason != null && raw.reason.trim() !== ""
          ? { reason: raw.reason }
          : {}),
      };
      break;
    }

    case "hover": {
      if (raw.index == null) {
        return invalid("hover requires an integer index.");
      }
      candidate = { type: "hover", index: raw.index };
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
  | {
      type: "scroll";
      direction: ScrollDirection;
      amount: number | null;
      index: number | null;
    }
  | {
      type: "select";
      index: number;
      valueLength: number | null;
      labelLength: number | null;
    }
  | {
      type: "wait_for";
      condition: WaitCondition;
      index: number | null;
      textLength: number | null;
      urlLength: number | null;
      timeoutMs: number;
      reason: string | null;
    }
  | { type: "hover"; index: number }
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
    case "scroll":
      return {
        type: "scroll",
        direction: action.direction,
        amount: action.amount ?? null,
        index: action.index ?? null,
      };
    case "select":
      return {
        type: "select",
        index: action.index,
        valueLength: action.value === undefined ? null : action.value.length,
        labelLength: action.label === undefined ? null : action.label.length,
      };
    case "wait_for":
      return {
        type: "wait_for",
        condition: action.condition,
        index: action.index ?? null,
        textLength: action.text === undefined ? null : action.text.length,
        urlLength: action.url === undefined ? null : action.url.length,
        timeoutMs: action.timeoutMs,
        reason: action.reason ?? null,
      };
    case "hover":
      return { type: "hover", index: action.index };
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
    case "scroll":
      return `scroll:${action.direction}:${action.amount ?? "viewport"}:${
        action.index ?? "page"
      }`;
    case "select":
      return `select:${action.index}:${
        action.value !== undefined
          ? `value:${action.value}`
          : `label:${action.label ?? ""}`
      }`;
    case "wait_for":
      return `wait_for:${action.condition}:${action.index ?? ""}:${
        action.text ?? ""
      }:${action.url ?? ""}:${action.timeoutMs}`;
    case "hover":
      return `hover:${action.index}`;
    case "done":
      return `done:${action.message}`;
  }
}
