import type {
  BackendEventDraft,
  BackendEventEnvelope,
  PublicTaskRecord,
  TaskStreamReset,
} from "@repo/shared";
import type { TaskRepository } from "./repository.js";

export interface EventSubscription {
  events: BackendEventEnvelope[];
  reset: TaskStreamReset | null;
  latestSequence: number;
  activate(lastSentSequence: number): void;
  close(): void;
}

interface Subscriber {
  active: boolean;
  closed: boolean;
  lastSent: number;
  pending: BackendEventEnvelope[];
  deliver(event: BackendEventEnvelope): void;
  close(): void;
}

const EVENT_BUFFER_SIZE = 500;

/** Persists ordered events and provides race-free replay followed by live delivery. */
export class EventHub {
  private readonly sequences = new Map<string, number>();
  private readonly buffers = new Map<string, BackendEventEnvelope[]>();
  private readonly subscribers = new Map<string, Set<Subscriber>>();
  private readonly publishChains = new Map<string, Promise<unknown>>();

  constructor(private readonly repository: TaskRepository) {}

  async publish(taskId: string, draft: BackendEventDraft): Promise<BackendEventEnvelope> {
    return this.publishWith(taskId, draft, (event) => this.repository.appendEvent(event));
  }

  async publishWith(
    taskId: string,
    draft: BackendEventDraft,
    persist: (event: BackendEventEnvelope) => Promise<void>,
  ): Promise<BackendEventEnvelope> {
    const previous = this.publishChains.get(taskId) ?? Promise.resolve();
    const next = previous.then(async () => {
      if (!this.sequences.has(taskId)) {
        const existing = await this.repository.listEvents(taskId);
        this.sequences.set(taskId, existing.at(-1)?.sequence ?? 0);
        this.buffers.set(taskId, existing.slice(-EVENT_BUFFER_SIZE));
      }
      const event: BackendEventEnvelope = {
        taskId,
        sequence: (this.sequences.get(taskId) ?? 0) + 1,
        timestamp: draft.timestamp,
        type: draft.type,
        payload: draft.payload,
      } as BackendEventEnvelope;
      await persist(event);
      this.sequences.set(taskId, event.sequence);
      const buffer = this.buffers.get(taskId) ?? [];
      buffer.push(event);
      if (buffer.length > EVENT_BUFFER_SIZE) buffer.splice(0, buffer.length - EVENT_BUFFER_SIZE);
      this.buffers.set(taskId, buffer);
      for (const subscriber of this.subscribers.get(taskId) ?? []) {
        subscriber.deliver(event);
      }
      return event;
    });
    this.publishChains.set(taskId, next.catch(() => {}));
    return next;
  }

  async subscribe(
    task: PublicTaskRecord,
    requestedCursor: number,
    deliver: (event: BackendEventEnvelope) => void,
  ): Promise<EventSubscription> {
    const subscriber: Subscriber = {
      active: false,
      closed: false,
      lastSent: requestedCursor,
      pending: [],
      deliver: (event) => {
        if (subscriber.closed || event.sequence <= subscriber.lastSent) return;
        if (!subscriber.active) {
          if (subscriber.pending.length >= EVENT_BUFFER_SIZE) {
            subscriber.close();
            return;
          }
          subscriber.pending.push(event);
          return;
        }
        subscriber.lastSent = event.sequence;
        deliver(event);
      },
      close: () => {
        if (subscriber.closed) return;
        subscriber.closed = true;
        this.subscribers.get(task.id)?.delete(subscriber);
      },
    };
    const set = this.subscribers.get(task.id) ?? new Set<Subscriber>();
    set.add(subscriber);
    this.subscribers.set(task.id, set);

    try {
      const persisted = await this.repository.listEvents(task.id);
      const events = persisted.slice(-EVENT_BUFFER_SIZE);
      const firstSequence = events[0]?.sequence ?? 0;
      const latestSequence = events.at(-1)?.sequence ?? 0;
      const terminal = task.status === "completed" || task.status === "failed" || task.status === "cancelled";
      const terminalSequence = events.find((event) => event.type === "task.terminal")?.sequence ?? latestSequence;
      const reset = events.length > 0 && requestedCursor < firstSequence - 1
        ? {
            type: "stream.reset" as const,
            taskId: task.id,
            timestamp: new Date().toISOString(),
            latestSequence,
            task,
          }
        : null;
      return {
        events: reset ? [] : events.filter((event) => event.sequence > requestedCursor),
        reset,
        latestSequence: terminal ? terminalSequence : latestSequence,
        activate: (lastSentSequence) => {
          subscriber.lastSent = Math.max(subscriber.lastSent, lastSentSequence);
          subscriber.active = true;
          for (const event of subscriber.pending.sort((a, b) => a.sequence - b.sequence)) {
            if (!subscriber.closed && event.sequence > subscriber.lastSent) {
              subscriber.lastSent = event.sequence;
              deliver(event);
            }
          }
          subscriber.pending = [];
        },
        close: () => subscriber.close(),
      };
    } catch (error) {
      subscriber.close();
      throw error;
    }
  }

  currentSequence(taskId: string): number {
    return this.sequences.get(taskId) ?? 0;
  }

  async latestSequence(taskId: string): Promise<number> {
    const known = this.sequences.get(taskId);
    if (known !== undefined) return known;
    const events = await this.repository.listEvents(taskId);
    const latest = events.at(-1)?.sequence ?? 0;
    this.sequences.set(taskId, latest);
    this.buffers.set(taskId, events.slice(-EVENT_BUFFER_SIZE));
    return latest;
  }

  /** Releases all in-memory state for a task that has been evicted from history. */
  forget(taskId: string): void {
    this.sequences.delete(taskId);
    this.buffers.delete(taskId);
    this.publishChains.delete(taskId);
    const subscribers = this.subscribers.get(taskId);
    if (!subscribers) return;
    this.subscribers.delete(taskId);
    for (const subscriber of subscribers) subscriber.close();
  }
}
