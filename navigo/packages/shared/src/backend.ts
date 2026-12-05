import { z } from "zod";
import type { ActionSummary } from "./action.js";
import type { AgentEvent } from "./events.js";
import type { AgentResult } from "./result.js";
import { TASK_LIFECYCLE_STATES } from "./task.js";

export const taskStatusSchema = z.enum(TASK_LIFECYCLE_STATES);

export type TaskStatus = z.infer<typeof taskStatusSchema>;

export const taskIdSchema = z.string().uuid();

export const createTaskInputSchema = z.object({
  goal: z.string().trim().min(1, "Goal cannot be empty.").max(10_000),
});

export const taskIdInputSchema = z.object({ taskId: taskIdSchema });

export const listTasksInputSchema = z.object({
  limit: z.number().int().min(1).max(100).default(20),
  offset: z.number().int().min(0).max(1_000_000).default(0),
});

export const resolveApprovalInputSchema = z.object({
  taskId: taskIdSchema,
  approvalId: z.string().uuid(),
  approved: z.boolean(),
});

export interface TaskPublicError {
  code: string;
  message: string;
  recoverable?: boolean;
}

export interface PendingApproval {
  taskId: string;
  approvalId: string;
  step: number;
  action: ActionSummary;
  createdAt: string;
  expiresAt: string;
}

export interface ScreenshotReference {
  taskId: string;
  screenshotId: string;
  capturedAt: string;
  mimeType: "image/jpeg";
  byteLength: number;
  width?: number;
  height?: number;
  retrievalUrl: string;
}

export interface PublicTaskRecord {
  id: string;
  goal: string;
  status: TaskStatus;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  result: AgentResult | null;
  error: TaskPublicError | null;
  pendingApproval: PendingApproval | null;
  latestScreenshot: ScreenshotReference | null;
}

export interface BackendEventPayloads {
  "task.status": { status: TaskStatus };
  "agent.event": { event: AgentEvent };
  "approval.requested": { approval: PendingApproval };
  "approval.resolved": {
    approvalId: string;
    approved: boolean;
    reason: string | null;
  };
  "screenshot.available": { screenshot: ScreenshotReference };
  "task.terminal": {
    status: Extract<TaskStatus, "completed" | "failed" | "cancelled">;
    result: AgentResult | null;
    error: TaskPublicError | null;
  };
}

type BackendEventBase = {
  taskId: string;
  sequence: number;
  timestamp: string;
};

export type BackendEventEnvelope = {
  [Type in keyof BackendEventPayloads]: BackendEventBase & {
    type: Type;
    payload: BackendEventPayloads[Type];
  };
}[keyof BackendEventPayloads];

export type BackendEventDraft = {
  [Type in keyof BackendEventPayloads]: {
    type: Type;
    timestamp: string;
    payload: BackendEventPayloads[Type];
  };
}[keyof BackendEventPayloads];

export interface TaskStreamReset {
  type: "stream.reset";
  taskId: string;
  timestamp: string;
  latestSequence: number;
  task: PublicTaskRecord;
}
