/**
 * Full task lifecycle owned by the future backend. The agent only runs during
 * `running` and may surface `awaiting_approval` through its authorization
 * boundary; queueing and persistence are deliberately out of scope.
 */
export const TASK_LIFECYCLE_STATES = [
  "queued",
  "running",
  "awaiting_approval",
  "completed",
  "failed",
  "cancelled",
] as const;

export type TaskLifecycleState = (typeof TASK_LIFECYCLE_STATES)[number];
