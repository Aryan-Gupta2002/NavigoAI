import type { BackendEventEnvelope, PublicTaskRecord } from "@repo/shared";
import type {
  StoredApproval,
  StoredScreenshot,
  TaskRepository,
} from "./repository.js";

const MAX_TERMINAL_TASKS = 100;
const MAX_EVENTS_PER_TASK = 500;

/** Single-process in-memory implementation. History is intentionally volatile. */
export class InMemoryTaskRepository implements TaskRepository {
  private readonly tasks = new Map<string, PublicTaskRecord>();
  private readonly events = new Map<string, BackendEventEnvelope[]>();
  private readonly approvals = new Map<string, StoredApproval>();
  private readonly screenshots = new Map<string, StoredScreenshot>();
  private readonly evictionListeners = new Set<(taskId: string) => void>();

  onTaskEvicted(listener: (taskId: string) => void): void {
    this.evictionListeners.add(listener);
  }

  async createTask(task: PublicTaskRecord): Promise<void> {
    if (this.tasks.has(task.id)) throw new Error("Task ID already exists");
    this.tasks.set(task.id, structuredClone(task));
  }

  async createTaskWithEvent(task: PublicTaskRecord, event: BackendEventEnvelope): Promise<void> {
    if (this.tasks.has(task.id)) throw new Error("Task ID already exists");
    const existing = this.events.get(task.id) ?? [];
    if (existing.some((item) => item.sequence === event.sequence)) {
      throw new Error("Event sequence already exists");
    }
    this.tasks.set(task.id, structuredClone(task));
    this.appendEventUnchecked(task.id, event);
  }

  async getTask(taskId: string): Promise<PublicTaskRecord | null> {
    const task = this.tasks.get(taskId);
    return task ? structuredClone(task) : null;
  }

  async updateTask(task: PublicTaskRecord): Promise<void> {
    if (!this.tasks.has(task.id)) throw new Error("Task does not exist");
    this.tasks.set(task.id, structuredClone(task));
    await this.evictTerminalHistory();
  }

  async updateTaskWithEvent(task: PublicTaskRecord, event: BackendEventEnvelope): Promise<void> {
    if (!this.tasks.has(task.id)) throw new Error("Task does not exist");
    const existing = this.events.get(task.id) ?? [];
    if (existing.some((item) => item.sequence === event.sequence)) {
      throw new Error("Event sequence already exists");
    }
    this.tasks.set(task.id, structuredClone(task));
    this.appendEventUnchecked(task.id, event);
    await this.evictTerminalHistory();
  }

  async listTasks(offset: number, limit: number): Promise<{
    tasks: PublicTaskRecord[];
    total: number;
  }> {
    const ordered = [...this.tasks.values()].sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    );
    return {
      tasks: structuredClone(ordered.slice(offset, offset + limit)),
      total: ordered.length,
    };
  }

  async appendEvent(event: BackendEventEnvelope): Promise<void> {
    const current = this.events.get(event.taskId) ?? [];
    if (current.some((item) => item.sequence === event.sequence)) {
      throw new Error("Event sequence already exists");
    }
    this.appendEventUnchecked(event.taskId, event);
  }

  private appendEventUnchecked(taskId: string, event: BackendEventEnvelope): void {
    const current = this.events.get(taskId) ?? [];
    current.push(structuredClone(event));
    if (current.length > MAX_EVENTS_PER_TASK) {
      current.splice(0, current.length - MAX_EVENTS_PER_TASK);
    }
    this.events.set(taskId, current);
  }

  async listEvents(taskId: string): Promise<BackendEventEnvelope[]> {
    return structuredClone(this.events.get(taskId) ?? []);
  }

  async deleteTask(taskId: string): Promise<void> {
    this.tasks.delete(taskId);
    this.events.delete(taskId);
    for (const [key, value] of this.approvals) {
      if (value.taskId === taskId) this.approvals.delete(key);
    }
    // Notify before discarding screenshot metadata so listeners can resolve
    // physical artifact names while the records are still available.
    let reclamationFailed = false;
    for (const listener of this.evictionListeners) {
      try {
        await listener(taskId);
      } catch {
        reclamationFailed = true;
      }
    }
    // Retain metadata when external cleanup failed so orphaned bytes remain
    // visible to storage accounting and can be retried by pruneMissingTasks.
    if (!reclamationFailed) {
      for (const [key, value] of this.screenshots) {
        if (value.reference.taskId === taskId) this.screenshots.delete(key);
      }
    }
  }

  async putApproval(record: StoredApproval): Promise<void> {
    this.approvals.set(this.approvalKey(record.taskId, record.approval.approvalId), structuredClone(record));
  }

  async getApproval(taskId: string, approvalId: string): Promise<StoredApproval | null> {
    const value = this.approvals.get(this.approvalKey(taskId, approvalId));
    return value ? structuredClone(value) : null;
  }

  async resolveApproval(
    taskId: string,
    approvalId: string,
    approved: boolean,
    resolvedAt: string,
  ): Promise<boolean> {
    const key = this.approvalKey(taskId, approvalId);
    const stored = this.approvals.get(key);
    if (!stored || stored.resolvedAt !== null) return false;
    this.approvals.set(key, { ...stored, approved, resolvedAt });
    return true;
  }

  async putScreenshot(record: StoredScreenshot): Promise<void> {
    this.screenshots.set(this.screenshotKey(record.reference.taskId, record.reference.screenshotId), structuredClone(record));
  }

  async getScreenshot(taskId: string, screenshotId: string): Promise<StoredScreenshot | null> {
    const value = this.screenshots.get(this.screenshotKey(taskId, screenshotId));
    return value ? structuredClone(value) : null;
  }

  async listScreenshots(): Promise<StoredScreenshot[]> {
    return structuredClone([...this.screenshots.values()]);
  }

  async deleteScreenshot(taskId: string, screenshotId: string): Promise<void> {
    this.screenshots.delete(this.screenshotKey(taskId, screenshotId));
  }

  private approvalKey(taskId: string, approvalId: string): string {
    return `${taskId}:${approvalId}`;
  }

  private screenshotKey(taskId: string, screenshotId: string): string {
    return `${taskId}:${screenshotId}`;
  }

  private async evictTerminalHistory(): Promise<void> {
    const terminal = [...this.tasks.values()]
      .filter((task) => ["completed", "failed", "cancelled"].includes(task.status))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    while (terminal.length > MAX_TERMINAL_TASKS) {
      const evicted = terminal.shift();
      if (evicted) await this.deleteTask(evicted.id);
    }
  }
}
