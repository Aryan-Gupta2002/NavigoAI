import express, { type NextFunction, type Request, type Response } from "express";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { taskIdSchema } from "@repo/shared";
import { TRPCError } from "@trpc/server";
import { createAppRouter } from "./router.js";
import { TaskManager } from "./task-manager.js";
import type { ServerConfig } from "./types.js";

export interface ServerAppOptions {
  taskManager: TaskManager;
  config: ServerConfig;
  onSseConnection?: (close: () => void) => void;
}

const SSE_CONNECTIONS_PER_TASK = 5;

function requestOriginAllowed(request: Request, config: ServerConfig): boolean {
  const origin = request.get("origin");
  if (origin && !config.allowedOrigins.includes(origin)) return false;

  const rawHost = request.get("host");
  if (!rawHost) return false;
  let parsed: URL;
  try {
    parsed = new URL(`http://${rawHost}`);
  } catch {
    return false;
  }
  const port = parsed.port ? Number(parsed.port) : 80;
  const allowedHosts = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
  if (config.host !== "0.0.0.0" && config.host !== "::") allowedHosts.add(config.host.toLowerCase());
  return allowedHosts.has(parsed.hostname.toLowerCase()) && port === config.port;
}

function corsAndHost(config: ServerConfig) {
  return (request: Request, response: Response, next: NextFunction): void => {
    if (!requestOriginAllowed(request, config)) {
      response.status(403).json({ error: "Forbidden origin or Host." });
      return;
    }
    const origin = request.get("origin");
    if (origin) {
      response.setHeader("Access-Control-Allow-Origin", origin);
      response.setHeader("Vary", "Origin");
      response.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
      response.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Last-Event-ID");
    }
    if (request.method === "OPTIONS") {
      response.status(204).end();
      return;
    }
    next();
  };
}

function writeSse(response: Response, type: string, data: unknown, id?: number): boolean {
  const encoded = JSON.stringify(data);
  const frame = `${id === undefined ? "" : `id: ${id}\n`}event: ${type}\ndata: ${encoded}\n\n`;
  return response.write(frame);
}

function parseCursor(value: string | undefined): number | null {
  if (value === undefined) return null;
  if (!/^\d+$/.test(value)) return null;
  const cursor = Number(value);
  return Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : null;
}

export function createServerApp({ taskManager, config, onSseConnection }: ServerAppOptions) {
  const app = express();
  const sseConnections = new Map<string, Set<() => void>>();
  app.disable("x-powered-by");
  app.set("trust proxy", false);
  app.use(corsAndHost(config));
  app.use(express.json({ limit: config.requestBodyLimit, strict: true }));

  app.get("/health", (_request, response) => {
    response.json({ status: "ok", timestamp: new Date().toISOString() });
  });

  app.get("/api/tasks/:taskId/events", async (request, response) => {
    const taskId = taskIdSchema.safeParse(request.params.taskId);
    if (!taskId.success) {
      response.status(400).json({ error: "Invalid task ID." });
      return;
    }
    const task = await taskManager.getTask(taskId.data).catch(() => null);
    if (!task) {
      response.status(404).json({ error: "Task was not found." });
      return;
    }

    const headerCursor = request.get("last-event-id");
    const queryCursor = typeof request.query.after === "string" ? request.query.after : undefined;
    const cursor = parseCursor(headerCursor ?? queryCursor ?? "0");
    if (cursor === null) {
      response.status(400).json({ error: "Invalid event cursor." });
      return;
    }

    const terminal = ["completed", "failed", "cancelled"].includes(task.status);
    const latestSequence = await taskManager.events.latestSequence(task.id);
    if (terminal && cursor >= latestSequence) {
      response.status(204).end();
      return;
    }
    if (!terminal && cursor > latestSequence) {
      response.status(400).json({ error: "Event cursor is beyond the latest sequence." });
      return;
    }

    let connections = sseConnections.get(task.id);
    if (!connections) {
      connections = new Set();
      sseConnections.set(task.id, connections);
    }
    if (connections.size >= SSE_CONNECTIONS_PER_TASK) {
      response.status(429).json({ error: "Too many event stream connections for this task." });
      return;
    }
    let closed = false;
    let streaming = false;
    let lastSent = cursor;
    let responseReady = false;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const liveBuffer: import("@repo/shared").BackendEventEnvelope[] = [];
    let subscription: Awaited<ReturnType<typeof taskManager.events.subscribe>> | null = null;
    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      if (heartbeat) clearInterval(heartbeat);
      subscription?.close();
      connections?.delete(cleanup);
      if (connections?.size === 0) sseConnections.delete(task.id);
      if (streaming && !response.writableEnded) response.end();
    };
    // Reserve before any await so parallel connects cannot bypass the limit.
    connections.add(cleanup);

    const deliver = (event: import("@repo/shared").BackendEventEnvelope): void => {
      if (closed) return;
      if (!responseReady) {
        liveBuffer.push(event);
        return;
      }
      const writable = writeSse(response, event.type, event, event.sequence);
      lastSent = event.sequence;
      if (!writable || event.type === "task.terminal") cleanup();
    };
    subscription = await taskManager.events.subscribe(task, cursor, deliver).catch(() => null);
    if (!subscription) {
      closed = true;
      connections.delete(cleanup);
      if (connections.size === 0) sseConnections.delete(task.id);
      response.status(500).json({ error: "Unable to open event stream." });
      return;
    }

    streaming = true;
    response.status(200);
    response.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    response.setHeader("Cache-Control", "no-cache, no-transform");
    response.setHeader("Connection", "keep-alive");
    response.setHeader("X-Accel-Buffering", "no");
    response.flushHeaders();

    onSseConnection?.(cleanup);
    response.on("close", cleanup);

    if (subscription.reset) {
      writeSse(response, "stream.reset", subscription.reset, subscription.reset.latestSequence);
      lastSent = subscription.reset.latestSequence;
    } else {
      for (const event of subscription.events) {
        const writable = writeSse(response, event.type, event, event.sequence);
        lastSent = event.sequence;
        if (!writable || event.type === "task.terminal") {
          cleanup();
          break;
        }
      }
    }
    if (!closed) {
      subscription.activate(lastSent);
      responseReady = true;
      for (const event of liveBuffer.sort((a, b) => a.sequence - b.sequence)) {
        deliver(event);
      }
      liveBuffer.length = 0;
    }

    if (closed) return;
    if (
      terminal &&
      (subscription.reset !== null ||
        subscription.events.some((event) => event.type === "task.terminal"))
    ) {
      cleanup();
      return;
    }
    heartbeat = setInterval(() => {
      if (closed) return;
      if (response.writableEnded || response.destroyed || !response.write(": heartbeat\n\n")) {
        cleanup();
      }
    }, 15_000);
    heartbeat.unref();
  });

  app.get("/api/tasks/:taskId/screenshots/:screenshotId", async (request, response) => {
    const task = taskIdSchema.safeParse(request.params.taskId);
    const screenshot = taskIdSchema.safeParse(request.params.screenshotId);
    if (!task.success || !screenshot.success) {
      response.status(400).json({ error: "Invalid task or screenshot ID." });
      return;
    }
    const artifact = await taskManager.screenshots.get(task.data, screenshot.data);
    if (!artifact) {
      response.status(404).json({ error: "Screenshot artifact was not found or expired." });
      return;
    }
    response.setHeader("Content-Type", artifact.reference.mimeType);
    response.setHeader("Content-Length", artifact.bytes.byteLength);
    response.setHeader("Cache-Control", "private, no-store");
    response.send(artifact.bytes);
  });

  const router = createAppRouter(taskManager);
  app.use("/api/trpc", createExpressMiddleware({
    router,
    createContext: () => ({ taskManager }),
    onError({ error }) {
      if (error.code === "INTERNAL_SERVER_ERROR") {
        console.error("tRPC request failed:", error.message);
      }
    },
  }));

  app.use((error: unknown, _request: Request, response: Response, _next: NextFunction) => {
    if (response.headersSent) return;
    if (
      typeof error === "object" &&
      error !== null &&
      ((error as { type?: string }).type === "entity.too.large" ||
        (error as { status?: number }).status === 413)
    ) {
      response.status(413).json({ error: "Request body is too large." });
      return;
    }
    if (error instanceof SyntaxError) {
      response.status(400).json({ error: "Invalid JSON request body." });
      return;
    }
    if (error instanceof TRPCError) {
      response.status(400).json({ error: error.message });
      return;
    }
    response.status(500).json({ error: "The request could not be completed." });
  });

  return app;
}
