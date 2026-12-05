import type {
  BackendEventEnvelope,
  PendingApproval,
  PublicTaskRecord,
  ScreenshotReference,
} from "@repo/shared";

export interface StoredApproval {
  taskId: string;
  approval: PendingApproval;
  resolvedAt: string | null;
  approved: boolean | null;
}

export interface StoredScreenshot {
  reference: ScreenshotReference;
  fileName: string;
}

/**
 * Async, database-independent persistence boundary. Phase 4 should implement
 * these operations with PostgreSQL transactions/constraints, ordered event
 * sequence uniqueness, and atomic task lifecycle plus event writes.
 */
export interface TaskRepository {
  createTask(task: PublicTaskRecord): Promise<void>;
  /** Atomically creates the task and initial sequence-ordered event. */
  createTaskWithEvent(task: PublicTaskRecord, event: BackendEventEnvelope): Promise<void>;
  getTask(taskId: string): Promise<PublicTaskRecord | null>;
  updateTask(task: PublicTaskRecord): Promise<void>;
  /** Atomically persists a lifecycle snapshot and its status event. */
  updateTaskWithEvent(task: PublicTaskRecord, event: BackendEventEnvelope): Promise<void>;
  listTasks(offset: number, limit: number): Promise<{
    tasks: PublicTaskRecord[];
    total: number;
  }>;
  appendEvent(event: BackendEventEnvelope): Promise<void>;
  listEvents(taskId: string): Promise<BackendEventEnvelope[]>;
  deleteTask(taskId: string): Promise<void>;
  putApproval(record: StoredApproval): Promise<void>;
  getApproval(taskId: string, approvalId: string): Promise<StoredApproval | null>;
  resolveApproval(
    taskId: string,
    approvalId: string,
    approved: boolean,
    resolvedAt: string,
  ): Promise<boolean>;
  putScreenshot(record: StoredScreenshot): Promise<void>;
  getScreenshot(
    taskId: string,
    screenshotId: string,
  ): Promise<StoredScreenshot | null>;
  listScreenshots(): Promise<StoredScreenshot[]>;
  deleteScreenshot(taskId: string, screenshotId: string): Promise<void>;
  /**
   * Optional notification used to release in-memory indexes and reclaim
   * external artifacts when a task and its retained history are deleted.
   * Listeners run before screenshot metadata is discarded so they can resolve
   * physical file names. Database implementations may omit this.
   */
  onTaskEvicted?(listener: (taskId: string) => void | Promise<void>): void;
}
