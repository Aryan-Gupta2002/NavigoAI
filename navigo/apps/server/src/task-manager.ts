import { randomUUID } from "node:crypto";
import { BrowserSession, DEFAULT_NETWORK_POLICY } from "@repo/browser";
import { runAgent as defaultRunAgent } from "@repo/agent";
import {
  summarizeAction,
  type AgentEvent,
  type AgentResult,
  type BackendEventDraft,
  type PendingApproval,
  type PublicTaskRecord,
  type ScreenshotReference,
  type TaskPublicError,
  type TaskStatus,
} from "@repo/shared";
import type { TaskRepository } from "./repository.js";
import { EventHub } from "./event-hub.js";
import { ScreenshotStore } from "./screenshot-store.js";
import type { BrowserSessionOwner, TaskManagerOptions } from "./types.js";

const TERMINAL = new Set<TaskStatus>(["completed", "failed", "cancelled"]);
const TRANSITIONS: Record<TaskStatus, ReadonlySet<TaskStatus>> = {
  queued: new Set(["running", "failed", "cancelled"]),
  running: new Set(["awaiting_approval", "completed", "failed", "cancelled"]),
  awaiting_approval: new Set(["running", "failed", "cancelled"]),
  completed: new Set(),
  failed: new Set(),
  cancelled: new Set(),
};

export class TaskManagerError extends Error {
  constructor(
    readonly code: "NOT_FOUND" | "CONFLICT" | "BAD_REQUEST" | "UNAVAILABLE",
    message: string,
  ) {
    super(message);
    this.name = "TaskManagerError";
  }
}

interface ApprovalWait {
  pending: PendingApproval;
  resolve: (approved: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
  settled: boolean;
}

interface Runtime {
  taskId: string;
  controller: AbortController;
  session: BrowserSessionOwner | null;
  sessionReady: boolean;
  completion: Promise<void>;
  approval: ApprovalWait | null;
  terminalPublished: boolean;
  publicationError: boolean;
}

export interface TaskPage<T> {
  tasks: T[];
  total: number;
  offset: number;
  limit: number;
}

export class TaskManager {
  readonly events: EventHub;
  readonly screenshots: ScreenshotStore;
  private active: Runtime | null = null;
  private accepting = true;
  private readonly now: () => Date;
  private readonly createSession: () => BrowserSessionOwner;
  private readonly runAgent: NonNullable<TaskManagerOptions["runAgent"]>;
  private readonly mutationChains = new Map<string, Promise<unknown>>();

  constructor(private readonly options: TaskManagerOptions) {
    this.now = options.now ?? (() => new Date());
    this.createSession = options.createSession ?? (() => new BrowserSession({
      headless: options.config.browserHeadless,
      networkPolicy: DEFAULT_NETWORK_POLICY,
    }));
    this.runAgent = options.runAgent ?? defaultRunAgent;
    this.events = new EventHub(options.repository);
    options.repository.onTaskEvicted?.(async (taskId) => {
      this.events.forget(taskId);
      this.mutationChains.delete(taskId);
      await this.screenshots.removeTaskArtifacts(taskId);
    });
    this.screenshots = new ScreenshotStore(
      options.config.screenshotDirectory,
      options.repository,
      async (reference) => this.recordScreenshot(reference),
    );
  }

  async initialize(): Promise<void> {
    await this.screenshots.initialize();
  }

  async createTask(goal: string): Promise<PublicTaskRecord> {
    if (!this.accepting) throw new TaskManagerError("UNAVAILABLE", "Server is shutting down.");
    const normalized = goal.trim();
    if (!normalized || normalized.length > 10_000) {
      throw new TaskManagerError("BAD_REQUEST", "Goal must contain 1 to 10000 characters.");
    }
    if (this.active) throw new TaskManagerError("CONFLICT", "Another task is already active.");

    const createdAt = this.now().toISOString();
    const task: PublicTaskRecord = {
      id: randomUUID(),
      goal: normalized,
      status: "queued",
      createdAt,
      startedAt: null,
      completedAt: null,
      result: null,
      error: null,
      pendingApproval: null,
      latestScreenshot: null,
    };
    const runtime: Runtime = {
      taskId: task.id,
      controller: new AbortController(),
      session: null,
      sessionReady: false,
      completion: Promise.resolve(),
      approval: null,
      terminalPublished: false,
      publicationError: false,
    };
    // Reserve synchronously before the first asynchronous persistence operation.
    this.active = runtime;
    try {
      await this.events.publishWith(
        task.id,
        { type: "task.status", timestamp: createdAt, payload: { status: "queued" } },
        (event) => this.options.repository.createTaskWithEvent(task, event),
      );
      runtime.completion = this.execute(runtime).catch(async () => {
        await this.finalizeFailure(runtime, "UNEXPECTED_ERROR", "Task execution failed.");
      });
      void runtime.completion.catch(() => {});
      return task;
    } catch (error) {
      this.active = null;
      throw error;
    }
  }

  async getTask(taskId: string): Promise<PublicTaskRecord> {
    const task = await this.options.repository.getTask(taskId);
    if (!task) throw new TaskManagerError("NOT_FOUND", "Task was not found.");
    return task;
  }

  async listTasks(offset: number, limit: number): Promise<TaskPage<PublicTaskRecord>> {
    const safeOffset = Math.max(0, Math.trunc(offset));
    const safeLimit = Math.min(100, Math.max(1, Math.trunc(limit)));
    const result = await this.options.repository.listTasks(safeOffset, safeLimit);
    return { ...result, offset: safeOffset, limit: safeLimit };
  }

  async cancelTask(taskId: string): Promise<PublicTaskRecord> {
    const task = await this.getTask(taskId);
    if (TERMINAL.has(task.status)) return task;
    const runtime = this.active?.taskId === taskId ? this.active : null;
    if (!runtime) return task;
    if (!runtime.controller.signal.aborted) runtime.controller.abort();
    void this.rejectPendingApproval(runtime, "Task was cancelled.");
    return (await this.options.repository.getTask(taskId)) ?? task;
  }

  async resolveApproval(taskId: string, approvalId: string, approved: boolean): Promise<PublicTaskRecord> {
    const task = await this.getTask(taskId);
    const runtime = this.active?.taskId === taskId ? this.active : null;
    const wait = runtime?.approval;
    if (!runtime || !wait || task.status !== "awaiting_approval" || wait.pending.approvalId !== approvalId) {
      throw new TaskManagerError("CONFLICT", "Approval is stale, mismatched, or not pending for this task.");
    }

    const initialBlock = this.approvalBlockedReason(runtime, wait, approvalId);
    if (initialBlock) {
      await this.rejectPendingApproval(runtime, initialBlock);
      throw new TaskManagerError("CONFLICT", initialBlock);
    }

    let stored: Awaited<ReturnType<TaskRepository["getApproval"]>>;
    try {
      stored = await this.options.repository.getApproval(taskId, approvalId);
    } catch {
      this.settleApproval(runtime, false);
      throw new TaskManagerError("CONFLICT", "Approval state could not be read.");
    }
    if (!stored || stored.resolvedAt !== null) {
      this.settleApproval(runtime, false);
      throw new TaskManagerError("CONFLICT", "Approval has already been resolved or is unavailable.");
    }

    // Revalidate after the asynchronous read: the request may have expired,
    // been cancelled, or been replaced while the repository was consulted.
    const blockedBeforePersist = this.approvalBlockedReason(runtime, wait, approvalId);
    if (blockedBeforePersist) {
      await this.rejectPendingApproval(runtime, blockedBeforePersist);
      throw new TaskManagerError("CONFLICT", blockedBeforePersist);
    }

    const resolvedAt = this.now().toISOString();
    let updated: boolean;
    try {
      updated = await this.options.repository.resolveApproval(taskId, approvalId, approved, resolvedAt);
    } catch {
      this.settleApproval(runtime, false);
      throw new TaskManagerError("CONFLICT", "Approval state could not be persisted.");
    }
    if (!updated) {
      this.settleApproval(runtime, false);
      throw new TaskManagerError("CONFLICT", "Approval has already been resolved.");
    }

    const blockedAfterPersist = this.approvalBlockedReason(runtime, wait, approvalId);
    if (blockedAfterPersist) {
      this.settleApproval(runtime, false);
      throw new TaskManagerError("CONFLICT", blockedAfterPersist);
    }

    const reason = approved ? null : "User rejected the requested action.";
    try {
      await this.publish(taskId, {
        type: "approval.resolved",
        timestamp: resolvedAt,
        payload: { approvalId, approved, reason },
      });
    } catch {
      this.settleApproval(runtime, false);
      throw new TaskManagerError("CONFLICT", "Approval resolution event could not be published.");
    }

    // Final authorization boundary: authorize only if the same pending
    // approval is still valid immediately before the agent is released.
    const blockedAtBoundary = this.approvalBlockedReason(runtime, wait, approvalId);
    if (blockedAtBoundary) {
      this.settleApproval(runtime, false);
      throw new TaskManagerError("CONFLICT", blockedAtBoundary);
    }
    this.settleApproval(runtime, approved);
    return (await this.options.repository.getTask(taskId)) ?? task;
  }

  private approvalBlockedReason(runtime: Runtime, wait: ApprovalWait, approvalId: string): string | null {
    if (runtime.approval !== wait || wait.settled) return "Approval is no longer pending.";
    if (wait.pending.approvalId !== approvalId) return "Approval does not match the pending request.";
    if (runtime.controller.signal.aborted) return "Task was cancelled.";
    if (Date.parse(wait.pending.expiresAt) <= this.now().getTime()) {
      return "Approval request has expired.";
    }
    return null;
  }

  async shutdown(timeoutMs = 15_000): Promise<void> {
    this.accepting = false;
    const runtime = this.active;
    if (!runtime) return;
    runtime.controller.abort();
    void this.rejectPendingApproval(runtime, "Server is shutting down.");
    if (runtime.sessionReady && runtime.session) {
      await this.withTimeout(runtime.session.close().catch(() => {}), timeoutMs);
    }
    await this.withTimeout(runtime.completion, timeoutMs);
  }

  private async withTimeout(operation: Promise<unknown>, timeoutMs: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    try {
      await Promise.race([operation.then(() => undefined, () => undefined), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async execute(runtime: Runtime): Promise<void> {
    const { taskId } = runtime;
    let result: AgentResult | null = null;
    let terminalStatus: "completed" | "failed" | "cancelled" = "failed";
    let error: TaskPublicError | null = null;
    let browserReady = false;
    try {
      const task = await this.getTask(taskId);
      if (runtime.controller.signal.aborted) {
        terminalStatus = "cancelled";
        error = { code: "CANCELLED", message: "Task was cancelled." };
        return;
      }

      const session = this.createSession();
      runtime.session = session;
      const startup = session.start();
      let startupAbort: (() => void) | undefined;
      const startupCancelled = new Promise<"cancelled">((resolve) => {
        startupAbort = () => resolve("cancelled");
        runtime.controller.signal.addEventListener("abort", startupAbort, { once: true });
      });
      const startupOutcome = await Promise.race([
        startup.then(() => "started" as const),
        startupCancelled,
      ]);
      if (startupAbort) runtime.controller.signal.removeEventListener("abort", startupAbort);
      if (startupOutcome === "cancelled") {
        await startup.catch(() => {});
        await session.close().catch(() => {});
        terminalStatus = "cancelled";
        error = { code: "CANCELLED", message: "Task was cancelled during browser startup." };
        return;
      }
      if (runtime.controller.signal.aborted) {
        terminalStatus = "cancelled";
        error = { code: "CANCELLED", message: "Task was cancelled during browser startup." };
        return;
      }
      browserReady = true;
      runtime.sessionReady = true;
      await this.transition(taskId, "running", { startedAt: this.now().toISOString() });

      result = await this.runAgent(session.getPage(), task.goal, {
        signal: runtime.controller.signal,
        authorizeAction: async (request) => {
          if (runtime.controller.signal.aborted) return { approved: false, reason: "Task cancelled." };
          if (!request.requiresApproval) return { approved: true };
          if (runtime.publicationError) return { approved: false, reason: "Task event persistence failed." };
          return this.requestApproval(runtime, request);
        },
        onEvent: (event) => this.forwardAgentEvent(runtime, event),
        onScreenshot: async (screenshot) => {
          await this.screenshots.accept(taskId, screenshot).catch(() => {});
        },
      });

      if (runtime.controller.signal.aborted || result.status === "cancelled") {
        terminalStatus = "cancelled";
        if (result.status !== "cancelled") {
          result = {
            ...result,
            status: "cancelled",
            success: false,
            message: "Task was cancelled.",
            completion: { reportedByModel: false, verified: false },
            error: { code: "CANCELLED", message: "Task was cancelled.", recoverable: false },
          };
        }
        error = { code: "CANCELLED", message: "Task was cancelled." };
      } else if (result.status === "completed") {
        terminalStatus = "completed";
      } else {
        terminalStatus = "failed";
        error = result.error
          ? { code: result.error.code, message: result.error.message, recoverable: result.error.recoverable }
          : { code: result.status.toUpperCase(), message: result.message };
      }
    } catch (caught) {
      if (runtime.controller.signal.aborted) {
        terminalStatus = "cancelled";
        error = { code: "CANCELLED", message: "Task was cancelled." };
      } else {
        terminalStatus = "failed";
        error = {
          code: browserReady ? "AGENT_EXECUTION_FAILED" : "BROWSER_INITIALIZATION_FAILED",
          message: browserReady ? "Agent execution failed." : "Browser session could not be initialized.",
        };
        void caught;
      }
    } finally {
      if (runtime.session) {
        try {
        await runtime.session.close();
        } catch {
          if (!error) error = { code: "BROWSER_CLEANUP_FAILED", message: "Browser cleanup failed." };
          if (terminalStatus === "completed") terminalStatus = "failed";
        }
        runtime.session = null;
        runtime.sessionReady = false;
      }
      await this.finalize(runtime, terminalStatus, result, error);
      await this.screenshots.pruneMissingTasks().catch(() => {});
    }
  }

  private async requestApproval(
    runtime: Runtime,
    request: Parameters<NonNullable<import("@repo/agent").AgentOptions["authorizeAction"]>>[0],
  ): Promise<{ approved: true } | { approved: false; reason: string }> {
    if (runtime.approval || runtime.controller.signal.aborted) {
      return { approved: false, reason: "An approval is already pending or task was cancelled." };
    }
    const approvalId = randomUUID();
    const createdAt = this.now().toISOString();
    const pending: PendingApproval = {
      taskId: runtime.taskId,
      approvalId,
      step: request.step,
      action: summarizeAction(request.action),
      createdAt,
      expiresAt: new Date(this.now().getTime() + this.options.config.approvalTimeoutMs).toISOString(),
    };
    let resolve!: (approved: boolean) => void;
    const promise = new Promise<boolean>((done) => { resolve = done; });
    const wait: ApprovalWait = {
      pending,
      resolve,
      timer: setTimeout(() => {
        void this.rejectPendingApproval(runtime, "Approval request expired.");
      }, this.options.config.approvalTimeoutMs),
      settled: false,
    };
    runtime.approval = wait;
    try {
      await this.options.repository.putApproval({ taskId: runtime.taskId, approval: pending, resolvedAt: null, approved: null });
      await this.transition(runtime.taskId, "awaiting_approval", { pendingApproval: pending });
      await this.publish(runtime.taskId, { type: "approval.requested", timestamp: createdAt, payload: { approval: pending } });
      let abortHandler: (() => void) | undefined;
      const aborted = new Promise<boolean>((done) => {
        abortHandler = () => done(false);
        runtime.controller.signal.addEventListener("abort", abortHandler, { once: true });
      });
      const approved = await Promise.race([promise, aborted]);
      if (abortHandler) runtime.controller.signal.removeEventListener("abort", abortHandler);
      return approved && !runtime.controller.signal.aborted
        ? { approved: true }
        : { approved: false, reason: runtime.controller.signal.aborted ? "Task cancelled." : "Action was not approved." };
    } catch {
      this.settleApproval(runtime, false);
      return { approved: false, reason: "Approval state could not be persisted." };
    } finally {
      if (runtime.approval === wait) {
        clearTimeout(wait.timer);
        runtime.approval = null;
      }
      if (!runtime.controller.signal.aborted) {
        const current = await this.options.repository.getTask(runtime.taskId).catch(() => null);
        if (current?.status === "awaiting_approval") {
          await this.transition(runtime.taskId, "running", { pendingApproval: null }).catch(() => {});
        }
      }
    }
  }

  private settleApproval(runtime: Runtime, approved: boolean): void {
    const wait = runtime.approval;
    if (!wait || wait.settled) return;
    wait.settled = true;
    clearTimeout(wait.timer);
    wait.resolve(approved);
  }

  private async rejectPendingApproval(runtime: Runtime, reason: string): Promise<void> {
    const wait = runtime.approval;
    if (!wait || wait.settled) return;
    const resolvedAt = this.now().toISOString();
    const updated = await this.options.repository.resolveApproval(
      runtime.taskId,
      wait.pending.approvalId,
      false,
      resolvedAt,
    ).catch(() => false);
    if (updated) {
      await this.publish(runtime.taskId, {
        type: "approval.resolved",
        timestamp: resolvedAt,
        payload: { approvalId: wait.pending.approvalId, approved: false, reason },
      }).catch(() => {});
    }
    this.settleApproval(runtime, false);
  }

  private forwardAgentEvent(runtime: Runtime, event: AgentEvent): void {
    const draft: BackendEventDraft = {
      type: "agent.event",
      timestamp: event.timestamp,
      payload: { event },
    };
    void this.publish(runtime.taskId, draft).catch(() => { runtime.publicationError = true; });
  }

  private async recordScreenshot(reference: ScreenshotReference): Promise<void> {
    await this.mutateTask(
      reference.taskId,
      (task) => ({ ...task, latestScreenshot: reference }),
      { type: "screenshot.available", timestamp: reference.capturedAt, payload: { screenshot: reference } },
    );
  }

  private async transition(
    taskId: string,
    status: TaskStatus,
    patch: Partial<PublicTaskRecord> = {},
  ): Promise<PublicTaskRecord> {
    return this.mutateTask(taskId, (task) => {
      if (task.status !== status && !TRANSITIONS[task.status].has(status)) {
        throw new TaskManagerError("CONFLICT", `Invalid task status transition ${task.status} -> ${status}.`);
      }
      return { ...task, ...patch, status };
    }, {
      type: "task.status",
      timestamp: this.now().toISOString(),
      payload: { status },
    });
  }

  private async mutateTask(
    taskId: string,
    update: (task: PublicTaskRecord) => PublicTaskRecord | Promise<PublicTaskRecord>,
    event?: BackendEventDraft,
  ): Promise<PublicTaskRecord> {
    const previous = this.mutationChains.get(taskId) ?? Promise.resolve();
    const next = previous.then(async () => {
      const task = await this.options.repository.getTask(taskId);
      if (!task) throw new TaskManagerError("NOT_FOUND", "Task was not found.");
      const updated = await update(task);
      if (updated !== task && JSON.stringify(updated) !== JSON.stringify(task)) {
        if (event) {
          await this.events.publishWith(taskId, event, (envelope) =>
            this.options.repository.updateTaskWithEvent(updated, envelope),
          );
        } else {
          await this.options.repository.updateTask(updated);
        }
      }
      return updated;
    });
    this.mutationChains.set(taskId, next.catch(() => {}));
    return next;
  }

  private async finalize(
    runtime: Runtime,
    status: "completed" | "failed" | "cancelled",
    result: AgentResult | null,
    error: TaskPublicError | null,
  ): Promise<void> {
    if (runtime.terminalPublished) return;
    runtime.terminalPublished = true;
    if (runtime.controller.signal.aborted && status !== "cancelled") {
      status = "cancelled";
      error = { code: "CANCELLED", message: "Task was cancelled." };
      if (result) {
        result = {
          ...result,
          status: "cancelled",
          success: false,
          message: "Task was cancelled.",
          completion: { reportedByModel: false, verified: false },
          error: { code: "CANCELLED", message: "Task was cancelled.", recoverable: false },
        };
      }
    }
    this.settleApproval(runtime, false);
    const existing = await this.options.repository.getTask(runtime.taskId).catch(() => null);
    if (!existing) {
      if (this.active === runtime) this.active = null;
      return;
    }
    if (!TERMINAL.has(existing.status)) {
      const completedAt = this.now().toISOString();
      try {
        // Persist the authoritative terminal snapshot and the single
        // task.terminal event atomically so a reconnect can never observe a
        // terminal status without its terminal event (or vice versa).
        await this.mutateTask(runtime.taskId, (task) => {
          if (TERMINAL.has(task.status)) return task;
          return {
            ...task,
            status,
            completedAt,
            pendingApproval: null,
            result,
            error,
          };
        }, {
          type: "task.terminal",
          timestamp: completedAt,
          payload: { status, result, error },
        });
      } catch {
        // Last-resort fail-closed path: persist the terminal snapshot and
        // best-effort publish the single terminal event.
        const latest = await this.options.repository.getTask(runtime.taskId).catch(() => null);
        if (latest && !TERMINAL.has(latest.status)) {
          const fallbackAt = this.now().toISOString();
          await this.options.repository.updateTask({
            ...latest,
            status,
            completedAt: fallbackAt,
            pendingApproval: null,
            result,
            error,
          }).catch(() => {});
          await this.publish(runtime.taskId, {
            type: "task.terminal",
            timestamp: fallbackAt,
            payload: { status, result, error },
          }).catch(() => {});
        }
      }
    }
    if (this.active === runtime) this.active = null;
  }

  private async finalizeFailure(runtime: Runtime, code: string, message: string): Promise<void> {
    if (runtime.session) await runtime.session.close().catch(() => {});
    runtime.session = null;
    await this.finalize(runtime, runtime.controller.signal.aborted ? "cancelled" : "failed", null, { code, message });
  }

  private async publish(taskId: string, draft: BackendEventDraft) {
    const event = await this.events.publish(taskId, draft);
    return event;
  }
}
