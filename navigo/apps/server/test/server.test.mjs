import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import { createServer as createNetServer } from "node:net";
import { rm, mkdir, stat } from "node:fs/promises";
import path from "node:path";

import { BrowserSession, DEFAULT_NETWORK_POLICY } from "@repo/browser";
import { runAgent } from "@repo/agent";
import { InMemoryTaskRepository } from "../dist/memory-repository.js";
import { EventHub } from "../dist/event-hub.js";
import { ScreenshotStore } from "../dist/screenshot-store.js";
import { TaskManager } from "../dist/task-manager.js";
import { loadServerConfig } from "../dist/config.js";
import { createServerApp } from "../dist/app.js";
import { startServer } from "../dist/server.js";
import {
  createTaskInputSchema,
  listTasksInputSchema,
  resolveApprovalInputSchema,
  taskIdSchema,
} from "@repo/shared";

const silentLogger = {};
const JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  0xff, 0xd9,
]);

function makeServerConfig(port, overrides = {}) {
  return loadServerConfig({
    SERVER_HOST: "127.0.0.1",
    SERVER_PORT: String(port),
    SERVER_ALLOWED_ORIGINS: "http://localhost:3000,http://127.0.0.1:3000",
    SERVER_BROWSER_HEADLESS: "true",
    SERVER_APPROVAL_TIMEOUT_MS: "2000",
    SERVER_SCREENSHOT_DIR: `runtime/screenshots-test-${randomUUID()}`,
    ...overrides,
  });
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function makeClock(start = Date.parse("2026-01-01T00:00:00.000Z")) {
  let current = start;
  return () => new Date((current += 1000));
}

function createFakeSession(options = {}) {
  const state = { started: false, closed: false, page: {} };
  return {
    state,
    start: async () => {
      options.onStart?.();
      if (options.startError) throw options.startError;
      if (options.startGate) await options.startGate;
      state.started = true;
    },
    getPage: () => state.page,
    close: async () => {
      options.onCloseStart?.();
      if (options.closeGate) await options.closeGate;
      state.closed = true;
    },
  };
}

function makeAgentResult(overrides = {}) {
  const now = new Date().toISOString();
  return {
    status: "completed",
    success: true,
    goal: "goal",
    message: "Done",
    decisionSteps: 1,
    startedAt: now,
    finishedAt: now,
    durationMs: 1,
    waitingMs: 0,
    model: "deterministic-test",
    completion: { reportedByModel: true, verified: false },
    lastObservation: null,
    ...overrides,
  };
}

function makeFakeAgent(options = {}) {
  const calls = {
    events: [],
    screenshots: [],
    authorizations: [],
    started: 0,
    finished: 0,
  };
  const run = async (_page, goal, agentOptions = {}) => {
    const config = typeof options.select === "function" ? options.select(goal) : options;
    calls.started += 1;
    const startedAt = new Date().toISOString();
    let sequence = 0;
    const emit = (event) => {
      sequence += 1;
      const full = {
        sequence,
        timestamp: new Date().toISOString(),
        step: event.step ?? 0,
        ...event,
      };
      calls.events.push(full);
      agentOptions.onEvent?.(full);
    };
    const signal = agentOptions.signal;
    const aborted = new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      signal?.addEventListener("abort", resolve, { once: true });
    });

    emit({
      type: "execution_started",
      goal,
      model: "deterministic-test",
      maxDecisionSteps: 1,
      maxDurationMs: 1000,
    });
    for (const event of config.events ?? []) emit(event);
    if (config.onStart) await config.onStart({ agentOptions, calls });

    if (config.action) {
      const decision = await agentOptions.authorizeAction?.({
        goal,
        step: 1,
        action: config.action,
        requiresApproval: config.requiresApproval ?? true,
      });
      calls.authorizations.push(decision);
      if (!decision || decision.approved !== true) {
        const reason = decision?.reason ?? "The proposed action was not authorized.";
        emit({
          type: "recoverable_error",
          error: { code: "AUTHORIZATION_DENIED", message: reason, recoverable: true },
          action: null,
        });
        return makeAgentResult({
          status: "failed",
          success: false,
          goal,
          message: reason,
          startedAt,
          finishedAt: new Date().toISOString(),
          error: { code: "AUTHORIZATION_DENIED", message: reason, recoverable: true },
        });
      }
    }

    if (config.screenshot) {
      const count = typeof config.screenshot === "number" ? config.screenshot : 1;
      for (let index = 0; index < count; index += 1) {
        const bytes = config.screenshotBytes ?? JPEG_BYTES;
        const metadata = {
          id: `shot-${index}`,
          step: 1,
          capturedAt: new Date().toISOString(),
          mimeType: "image/jpeg",
          byteLength: bytes.byteLength,
          width: 8,
          height: 8,
        };
        await agentOptions.onScreenshot?.({ metadata, bytes });
        calls.screenshots.push(metadata);
      }
    }

    if (config.hold) await Promise.race([config.hold, aborted]);
    if (config.waitForAbort) await aborted;

    if (signal?.aborted && !config.ignoreAbort) {
      emit({ type: "execution_cancelled", status: "cancelled", decisionSteps: 1, durationMs: 1 });
      return makeAgentResult({
        status: "cancelled",
        success: false,
        goal,
        message: "Task was cancelled.",
        startedAt,
        finishedAt: new Date().toISOString(),
        error: { code: "CANCELLED", message: "Task was cancelled.", recoverable: false },
      });
    }

    emit({
      type: "execution_completed",
      status: "completed",
      message: "Done",
      decisionSteps: 1,
      durationMs: 1,
    });
    calls.finished += 1;
    return makeAgentResult({
      goal,
      startedAt,
      finishedAt: new Date().toISOString(),
      ...(config.result ?? {}),
    });
  };
  return { run, calls };
}

function createHarness(port, overrides = {}) {
  const repository = overrides.repository ?? new InMemoryTaskRepository();
  const config = overrides.config ?? makeServerConfig(port);
  const sessions = [];
  const agent = overrides.agent ?? makeFakeAgent(overrides.agentOptions ?? {});
  const manager = new TaskManager({
    repository,
    config,
    createSession:
      overrides.createSession ??
      (() => {
        const session = createFakeSession(overrides.sessionOptions ?? {});
        sessions.push(session);
        return session;
      }),
    runAgent: overrides.runAgent ?? agent.run,
    ...(overrides.now ? { now: overrides.now } : {}),
  });
  return { manager, repository, config, sessions, agent };
}

async function withHarness(port, overrides, fn) {
  if (typeof overrides === "function") {
    fn = overrides;
    overrides = {};
  }
  const harness = createHarness(port, overrides);
  await harness.manager.initialize();
  try {
    return await fn(harness);
  } finally {
    await harness.manager.shutdown(3000).catch(() => {});
    await rm(harness.config.screenshotDirectory, { recursive: true, force: true }).catch(() => {});
  }
}

async function waitFor(predicate, label, timeout = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function waitForTaskStatus(manager, taskId, expected, timeout = 5000) {
  const wanted = Array.isArray(expected) ? expected : [expected];
  return waitFor(
    async () => {
      const task = await manager.getTask(taskId);
      return wanted.includes(task.status) ? task : null;
    },
    `task ${taskId} to reach ${wanted.join("|")}`,
    timeout,
  );
}

async function fileExists(filePath) {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function getFreePort() {
  const server = createNetServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function withHttpApp(harness, fn) {
  const appConfig = { ...harness.config };
  const app = createServerApp({ taskManager: harness.manager, config: appConfig });
  const server = createServer(app);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  appConfig.port = server.address().port;
  const baseUrl = `http://127.0.0.1:${appConfig.port}`;
  try {
    return await fn(baseUrl);
  } finally {
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections?.();
    await closed;
  }
}

function parseSseFrame(frame) {
  const lines = frame.split("\n");
  let id;
  let event;
  let data = "";
  for (const line of lines) {
    if (line.startsWith("id:")) id = Number(line.slice(3).trim());
    else if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data += line.slice(5).trim();
  }
  if (!event && !data) return null;
  return { id, event, data: data ? JSON.parse(data) : null };
}

function parseSseText(text) {
  return text
    .split("\n\n")
    .map(parseSseFrame)
    .filter(Boolean);
}

function openSse(url, headers = {}) {
  const controller = new AbortController();
  const events = [];
  const ready = (async () => {
    const response = await fetch(url, { headers, signal: controller.signal });
    if (!response.ok || !response.body) return response;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    void (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let index;
          while ((index = buffer.indexOf("\n\n")) >= 0) {
            const frame = buffer.slice(0, index);
            buffer = buffer.slice(index + 2);
            const parsed = parseSseFrame(frame);
            if (parsed) events.push(parsed);
          }
        }
      } catch {
        // The test closes the stream intentionally.
      }
    })();
    return response;
  })();
  return { ready, events, close: () => controller.abort() };
}

async function fetchStatus(url, init) {
  const response = await fetch(url, init);
  await response.text();
  return response.status;
}

function rawGetStatus(baseUrl, path, headers = {}) {
  const url = new URL(path, baseUrl);
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers,
      },
      (response) => {
        response.resume();
        response.on("end", () => resolve(response.statusCode));
      },
    );
    request.on("error", reject);
    request.end();
  });
}

async function trpcMutation(baseUrl, path, input) {
  const response = await fetch(`${baseUrl}/api/trpc/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  return { status: response.status, body: await response.json() };
}

async function trpcQuery(baseUrl, path, input) {
  const query = encodeURIComponent(JSON.stringify(input));
  const response = await fetch(`${baseUrl}/api/trpc/${path}?input=${query}`);
  return { status: response.status, body: await response.json() };
}

async function waitForHttpTask(baseUrl, taskId, expected, timeout = 5000) {
  const wanted = Array.isArray(expected) ? expected : [expected];
  return waitFor(
    async () => {
      const response = await trpcQuery(baseUrl, "task.get", { taskId });
      const task = response.body.result?.data;
      return task && wanted.includes(task.status) ? task : null;
    },
    `HTTP task ${taskId} to reach ${wanted.join("|")}`,
    timeout,
  );
}

function makeTaskRecord(overrides = {}) {
  return {
    id: randomUUID(),
    goal: "repository task",
    status: "queued",
    createdAt: new Date().toISOString(),
    startedAt: null,
    completedAt: null,
    result: null,
    error: null,
    pendingApproval: null,
    latestScreenshot: null,
    ...overrides,
  };
}

function makeEvent(taskId, sequence, type = "task.status", payload = { status: "running" }) {
  return { taskId, sequence, timestamp: new Date().toISOString(), type, payload };
}

function observation(overrides = {}) {
  return {
    title: "Test Page",
    url: "https://example.com/",
    elements: [
      {
        index: 0,
        tag: "button",
        text: "Button 0",
        accessibleName: "Button 0",
        value: null,
        href: null,
        type: null,
        placeholder: null,
        ariaLabel: null,
      },
    ],
    pageText: "Test page text",
    scroll: {
      x: 0,
      y: 0,
      viewportWidth: 800,
      viewportHeight: 600,
      documentWidth: 800,
      documentHeight: 1200,
      canScrollUp: false,
      canScrollDown: true,
    },
    registry: { size: 1, get: () => null, dispose: async () => {} },
    ...overrides,
  };
}

function makeMockRequester(responses) {
  const requests = [];
  let index = 0;
  async function request(req) {
    requests.push(req);
    const response = responses[Math.min(index, responses.length - 1)];
    index += 1;
    if (response && typeof response === "object" && "throw" in response) {
      throw response.throw;
    }
    return {
      content: typeof response === "string" ? response : JSON.stringify(response),
      refusal: null,
      finishReason: "stop",
    };
  }
  return {
    request,
    get calls() {
      return index;
    },
    requests,
  };
}

const makeMockObserve = (value) => async () => value;
const makeMockExecute = () => async () => {};

describe("Shared validation contracts", () => {
  test("schemas validate task, pagination and approval inputs", () => {
    assert.equal(createTaskInputSchema.parse({ goal: "  hi  " }).goal, "hi");
    assert.throws(() => createTaskInputSchema.parse({ goal: "" }));
    assert.throws(() => createTaskInputSchema.parse({ goal: "x".repeat(10_001) }));
    assert.equal(listTasksInputSchema.parse({}).limit, 20);
    assert.throws(() => listTasksInputSchema.parse({ limit: 101 }));
    assert.ok(taskIdSchema.safeParse(randomUUID()).success);
    assert.equal(taskIdSchema.safeParse("not-a-uuid").success, false);
    assert.throws(() =>
      resolveApprovalInputSchema.parse({
        taskId: randomUUID(),
        approvalId: randomUUID(),
        approved: "yes",
      }),
    );
  });
});

describe("Task lifecycle", () => {
  test("valid task creation", async () => {
    await withHarness(5001, {}, async ({ manager }) => {
      const task = await manager.createTask("Test goal");
      assert.equal(task.goal, "Test goal");
      assert.equal(task.status, "queued");
      assert.ok(task.id);
      assert.ok(task.createdAt);
      assert.equal(task.startedAt, null);
      assert.equal(task.completedAt, null);
      assert.equal(task.result, null);
      assert.equal(task.error, null);
      assert.equal(task.pendingApproval, null);
      assert.equal(task.latestScreenshot, null);
      const final = await waitForTaskStatus(manager, task.id, "completed");
      assert.equal(final.status, "completed");
    });
  });

  test("invalid goal rejection - empty, whitespace and too long", async () => {
    await withHarness(5002, {}, async ({ manager }) => {
      await assert.rejects(
        manager.createTask(""),
        (error) => error.code === "BAD_REQUEST" && error.message.includes("1 to 10000"),
      );
      await assert.rejects(
        manager.createTask("   "),
        (error) => error.code === "BAD_REQUEST" && error.message.includes("1 to 10000"),
      );
      await assert.rejects(
        manager.createTask("x".repeat(10_001)),
        (error) => error.code === "BAD_REQUEST" && error.message.includes("1 to 10000"),
      );
    });
  });

  test("one-active-task enforcement", async () => {
    await withHarness(5005, { agentOptions: { waitForAbort: true } }, async ({ manager }) => {
      const first = await manager.createTask("First task");
      await waitForTaskStatus(manager, first.id, "running");
      await assert.rejects(
        manager.createTask("Second task"),
        (error) => error.code === "CONFLICT" && error.message.includes("already active"),
      );
      await manager.cancelTask(first.id);
      await waitForTaskStatus(manager, first.id, "cancelled");
    });
  });

  test("task execution continues independently of initiating request", async () => {
    const hold = deferred();
    await withHarness(5006, { agentOptions: { hold: hold.promise } }, async ({ manager }) => {
      const task = await manager.createTask("Independent execution test");
      assert.equal(task.status, "queued");
      await waitForTaskStatus(manager, task.id, "running");
      hold.resolve();
      const final = await waitForTaskStatus(manager, task.id, "completed");
      assert.equal(final.status, "completed");
    });
  });

  test("successful completion and structured result preservation", async () => {
    const finishedAt = new Date(Date.now() - 1000).toISOString();
    const agent = makeFakeAgent({ result: { finishedAt, message: "Done" } });
    await withHarness(5007, { runAgent: agent.run }, async ({ manager }) => {
      const task = await manager.createTask("Complete task");
      const final = await waitForTaskStatus(manager, task.id, "completed");
      assert.equal(final.result.status, "completed");
      assert.equal(final.result.success, true);
      assert.equal(final.result.message, "Done");
      assert.equal(final.result.finishedAt, finishedAt);
      assert.ok(final.completedAt);
      assert.ok(Date.parse(final.completedAt) >= Date.parse(final.result.finishedAt));
    });
  });

  test("agent failure handling", async () => {
    const agent = makeFakeAgent({
      result: {
        status: "failed",
        success: false,
        message: "LLM failed",
        error: { code: "LLM_REQUEST_FAILED", message: "LLM failed", recoverable: true },
      },
    });
    await withHarness(5009, { runAgent: agent.run }, async ({ manager }) => {
      const task = await manager.createTask("Failing task");
      const final = await waitForTaskStatus(manager, task.id, "failed");
      assert.equal(final.status, "failed");
      assert.equal(final.error.code, "LLM_REQUEST_FAILED");
      assert.ok(final.result);
    });
  });

  test("browser initialization failure handling", async () => {
    await withHarness(
      5011,
      {
        createSession: () => {
          throw new Error("Browser failed to start");
        },
      },
      async ({ manager }) => {
        const task = await manager.createTask("Browser fail task");
        const final = await waitForTaskStatus(manager, task.id, "failed");
        assert.equal(final.error.code, "BROWSER_INITIALIZATION_FAILED");
      },
    );
  });

  test("terminal-state immutability", async () => {
    await withHarness(5013, {}, async ({ manager }) => {
      const first = await manager.createTask("Terminal immutability");
      const completed = await waitForTaskStatus(manager, first.id, "completed");
      const snapshot = JSON.stringify(completed);

      const second = await manager.createTask("New task after cleanup");
      await waitForTaskStatus(manager, second.id, "completed");

      const firstAgain = await manager.getTask(first.id);
      assert.equal(JSON.stringify(firstAgain), snapshot);
      assert.equal((await manager.cancelTask(first.id)).status, "completed");
      await assert.rejects(
        manager.resolveApproval(first.id, randomUUID(), true),
        (error) => error.code === "CONFLICT",
      );
    });
  });

  test("history retrieval, newest-first ordering and bounded pagination", async () => {
    await withHarness(5015, { now: makeClock() }, async ({ manager }) => {
      for (let index = 1; index <= 3; index += 1) {
        const task = await manager.createTask(`Task ${index}`);
        await waitForTaskStatus(manager, task.id, "completed");
      }

      const page1 = await manager.listTasks(0, 2);
      assert.equal(page1.tasks.length, 2);
      assert.equal(page1.total, 3);
      assert.equal(page1.offset, 0);
      assert.equal(page1.limit, 2);
      assert.ok(page1.tasks[0].createdAt > page1.tasks[1].createdAt);

      const page2 = await manager.listTasks(2, 2);
      assert.equal(page2.tasks.length, 1);
      assert.equal(page2.total, 3);
      assert.equal(page2.offset, 2);
      assert.equal(page2.limit, 2);

      const oversized = await manager.listTasks(0, 150);
      assert.equal(oversized.limit, 100);
      assert.equal(oversized.tasks.length, 3);
    });
  });
});

describe("Cancellation and cleanup", () => {
  test("cancellation during execution", async () => {
    await withHarness(5017, { agentOptions: { waitForAbort: true } }, async ({ manager, sessions }) => {
      const task = await manager.createTask("Cancel during execution");
      await waitForTaskStatus(manager, task.id, "running");
      await manager.cancelTask(task.id);
      const cancelled = await waitForTaskStatus(manager, task.id, "cancelled");
      assert.equal(cancelled.error.code, "CANCELLED");
      await waitFor(() => sessions.every((session) => session.state.closed), "session close");
    });
  });

  test("cancellation during browser initialization", async () => {
    const startGate = deferred();
    await withHarness(
      5019,
      { sessionOptions: { startGate: startGate.promise } },
      async ({ manager, sessions }) => {
        const task = await manager.createTask("Cancel during init");
        await waitFor(() => sessions.length === 1, "session creation");
        await manager.cancelTask(task.id);
        startGate.resolve();
        const final = await waitForTaskStatus(manager, task.id, "cancelled");
        assert.equal(final.status, "cancelled");
        await waitFor(() => sessions[0].state.closed, "session close");
      },
    );
  });

  test("cancellation while awaiting approval", async () => {
    const agent = makeFakeAgent({
      action: { type: "click", index: 0 },
      requiresApproval: true,
    });
    await withHarness(5021, { runAgent: agent.run }, async ({ manager, repository }) => {
      const task = await manager.createTask("Delete account");
      const waiting = await waitForTaskStatus(manager, task.id, "awaiting_approval");
      assert.ok(waiting.pendingApproval);
      const approvalId = waiting.pendingApproval.approvalId;

      await manager.cancelTask(task.id);
      const cancelled = await waitForTaskStatus(manager, task.id, "cancelled");
      assert.equal(cancelled.pendingApproval, null);
      assert.equal(agent.calls.authorizations.at(-1).approved, false);

      const stored = await repository.getApproval(task.id, approvalId);
      assert.ok(stored.resolvedAt);
      assert.equal(stored.approved, false);
    });
  });

  test("idempotent repeated cancellation", async () => {
    await withHarness(5023, { agentOptions: { waitForAbort: true } }, async ({ manager }) => {
      const task = await manager.createTask("Idempotent cancel");
      await waitForTaskStatus(manager, task.id, "running");
      await manager.cancelTask(task.id);
      const first = await waitForTaskStatus(manager, task.id, "cancelled");
      const second = await manager.cancelTask(task.id);
      const third = await manager.cancelTask(task.id);
      assert.equal(first.status, "cancelled");
      assert.equal(second.status, "cancelled");
      assert.equal(third.status, "cancelled");
      assert.equal(first.id, second.id);
      assert.equal(second.id, third.id);
    });
  });

  test("browser cleanup on completion, failure and cancellation", async () => {
    await withHarness(5025, {}, async ({ manager, sessions }) => {
      const task = await manager.createTask("Cleanup completion");
      await waitForTaskStatus(manager, task.id, "completed");
      assert.equal(sessions.at(-1).state.closed, true);
    });

    const failing = makeFakeAgent({
      result: { status: "failed", success: false, message: "failed" },
    });
    await withHarness(5026, { runAgent: failing.run }, async ({ manager, sessions }) => {
      const task = await manager.createTask("Cleanup failure");
      await waitForTaskStatus(manager, task.id, "failed");
      assert.equal(sessions.at(-1).state.closed, true);
    });

    await withHarness(5027, { agentOptions: { waitForAbort: true } }, async ({ manager, sessions }) => {
      const task = await manager.createTask("Cleanup cancellation");
      await waitForTaskStatus(manager, task.id, "running");
      await manager.cancelTask(task.id);
      await waitForTaskStatus(manager, task.id, "cancelled");
      assert.equal(sessions.at(-1).state.closed, true);
    });
  });

  test("active slot released only after cleanup", async () => {
    const closeStarted = deferred();
    const closeGate = deferred();
    await withHarness(
      5028,
      {
        sessionOptions: {
          closeGate: closeGate.promise,
          onCloseStart: () => closeStarted.resolve(),
        },
      },
      async ({ manager }) => {
        const task = await manager.createTask("Slot release test");
        await waitForTaskStatus(manager, task.id, "running");
        await closeStarted.promise;
        await assert.rejects(
          manager.createTask("Too soon"),
          (error) => error.code === "CONFLICT",
        );
        closeGate.resolve();
        const final = await waitForTaskStatus(manager, task.id, "completed");
        assert.equal(final.status, "completed");
        const next = await manager.createTask("Allowed now");
        await waitForTaskStatus(manager, next.id, "completed");
      },
    );
  });

  test("no unhandled background rejection", async () => {
    const unhandled = [];
    const listener = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", listener);
    try {
      await withHarness(
        5029,
        {
          runAgent: async () => {
            throw new Error("Unhandled test error");
          },
        },
        async ({ manager }) => {
          const task = await manager.createTask("Rejection test");
          const final = await waitForTaskStatus(manager, task.id, "failed");
          assert.equal(final.status, "failed");
          assert.ok(final.error);
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(unhandled.length, 0);
    } finally {
      process.off("unhandledRejection", listener);
    }
  });

  test("cancellation accepted before terminal is not overwritten by a completed result", async () => {
    const hold = deferred();
    const agent = makeFakeAgent({ hold: hold.promise, ignoreAbort: true });
    await withHarness(5031, { runAgent: agent.run }, async ({ manager }) => {
      const task = await manager.createTask("Cancel wins");
      await waitForTaskStatus(manager, task.id, "running");
      await manager.cancelTask(task.id);
      hold.resolve();
      const final = await waitForTaskStatus(manager, task.id, "cancelled");
      assert.equal(final.status, "cancelled");
      assert.equal(final.result.status, "cancelled");
    });
  });
});

describe("SSE events", () => {
  test("real agent events forwarded through backend event envelope", async () => {
    const agent = makeFakeAgent({
      events: [
        {
          type: "observation",
          title: "Test Page",
          url: "https://example.com/",
          elementCount: 1,
          truncated: false,
        },
        {
          type: "decision_received",
          durationMs: 1,
          attempts: 1,
          finishReason: "stop",
          action: { type: "click", index: 0 },
        },
      ],
    });
    await withHarness(5033, { runAgent: agent.run }, async ({ manager, repository }) => {
      const task = await manager.createTask("Event forwarding");
      await waitForTaskStatus(manager, task.id, "completed");
      const events = await repository.listEvents(task.id);
      const agentEvents = events.filter((event) => event.type === "agent.event");
      const types = agentEvents.map((event) => event.payload.event.type);
      assert.ok(types.includes("observation"));
      assert.ok(types.includes("decision_received"));
      assert.ok(types.includes("execution_completed"));
      for (const event of events) {
        assert.ok(event.sequence > 0);
        assert.ok(event.timestamp);
      }
    });
  });

  test("monotonic event sequence numbers", async () => {
    const agent = makeFakeAgent({
      events: [
        { type: "observation", title: "A", url: null, elementCount: 1, truncated: false },
        { type: "waiting_started", durationMs: 1, requestedDurationMs: 1, reason: null },
      ],
    });
    await withHarness(5034, { runAgent: agent.run }, async ({ manager, repository }) => {
      const task = await manager.createTask("Sequence test");
      await waitForTaskStatus(manager, task.id, "completed");
      const events = await repository.listEvents(task.id);
      assert.ok(events.length > 1);
      for (let index = 0; index < events.length; index += 1) {
        assert.equal(events[index].sequence, index + 1);
      }
    });
  });

  test("correct event replay and reconnection without missing retained events", async () => {
    const hold = deferred();
    const agent = makeFakeAgent({
      hold: hold.promise,
      events: [{ type: "observation", title: "Replay", url: null, elementCount: 1, truncated: false }],
    });
    await withHarness(5035, { runAgent: agent.run }, async (harness) => {
      await withHttpApp(harness, async (baseUrl) => {
        const task = await harness.manager.createTask("Replay test");
        await waitForTaskStatus(harness.manager, task.id, "running");

        const first = openSse(`${baseUrl}/api/tasks/${task.id}/events?after=0`);
        assert.equal((await first.ready).status, 200);
        await waitFor(() => first.events.length > 0, "first replay");
        const last = first.events.at(-1).id;
        first.close();

        const second = openSse(`${baseUrl}/api/tasks/${task.id}/events?after=0`, {
          "Last-Event-ID": String(last),
        });
        assert.equal((await second.ready).status, 200);

        hold.resolve();
        await waitForTaskStatus(harness.manager, task.id, "completed");
        await waitFor(
          () => second.events.some((event) => event.event === "task.terminal"),
          "terminal delivery",
        );
        assert.ok(second.events.length > 0);
        assert.ok(second.events.every((event) => event.id > last));
        const ids = second.events.map((event) => event.id);
        for (let index = 1; index < ids.length; index += 1) {
          assert.equal(ids[index], ids[index - 1] + 1);
        }
        second.close();
      });
    });
  });

  test("documented reset behavior when replay history is unavailable", async () => {
    const hold = deferred();
    await withHarness(5037, { agentOptions: { hold: hold.promise } }, async (harness) => {
      const task = await harness.manager.createTask("Reset test");
      await waitForTaskStatus(harness.manager, task.id, "running");
      for (let index = 0; index < 510; index += 1) {
        await harness.manager.events.publish(task.id, {
          type: "task.status",
          timestamp: new Date().toISOString(),
          payload: { status: "running" },
        });
      }

      await withHttpApp(harness, async (baseUrl) => {
        const sse = openSse(`${baseUrl}/api/tasks/${task.id}/events?after=0`);
        assert.equal((await sse.ready).status, 200);
        const reset = await waitFor(
          () => sse.events.find((event) => event.event === "stream.reset"),
          "stream reset",
        );
        assert.equal(reset.data.type, "stream.reset");
        assert.ok(reset.data.task);
        assert.ok(reset.data.latestSequence > 0);
        sse.close();
      });

      hold.resolve();
      await waitForTaskStatus(harness.manager, task.id, "completed");
    });
  });

  test("client disconnect does not cancel execution", async () => {
    const hold = deferred();
    const agent = makeFakeAgent({
      hold: hold.promise,
      events: [{ type: "observation", title: "Disconnect", url: null, elementCount: 1, truncated: false }],
    });
    await withHarness(5039, { runAgent: agent.run }, async (harness) => {
      const task = await harness.manager.createTask("Disconnect test");
      await waitForTaskStatus(harness.manager, task.id, "running");
      await withHttpApp(harness, async (baseUrl) => {
        const sse = openSse(`${baseUrl}/api/tasks/${task.id}/events?after=0`);
        assert.equal((await sse.ready).status, 200);
        await waitFor(() => sse.events.length > 0, "events before disconnect");
        sse.close();
      });
      hold.resolve();
      const final = await waitForTaskStatus(harness.manager, task.id, "completed");
      assert.equal(final.status, "completed");
    });
  });

  test("terminal event delivery and connection cleanup", async () => {
    await withHarness(5041, {}, async (harness) => {
      const task = await harness.manager.createTask("Terminal event test");
      await waitForTaskStatus(harness.manager, task.id, "completed");
      await withHttpApp(harness, async (baseUrl) => {
        const response = await fetch(`${baseUrl}/api/tasks/${task.id}/events?after=0`);
        assert.equal(response.status, 200);
        const events = parseSseText(await response.text());
        const terminal = events.find((event) => event.event === "task.terminal");
        assert.ok(terminal);
        assert.equal(terminal.data.payload.status, "completed");

        const latest = await harness.manager.events.latestSequence(task.id);
        assert.equal(
          await fetchStatus(`${baseUrl}/api/tasks/${task.id}/events?after=${latest}`),
          204,
        );
        assert.equal(
          await fetchStatus(`${baseUrl}/api/tasks/${task.id}/events?after=${latest + 5}`),
          204,
        );
      });
    });
  });

  test("terminal snapshot and terminal event persist atomically for reconnects", async () => {
    class ObservingRepository extends InMemoryTaskRepository {
      constructor() {
        super();
        this.nonAtomicTerminalWrites = [];
        this.atomicTerminalWrites = [];
      }

      async updateTask(task) {
        if (["completed", "failed", "cancelled"].includes(task.status)) {
          this.nonAtomicTerminalWrites.push(task.id);
        }
        return super.updateTask(task);
      }

      async updateTaskWithEvent(task, event) {
        if (["completed", "failed", "cancelled"].includes(task.status)) {
          this.atomicTerminalWrites.push({ task, event });
        }
        return super.updateTaskWithEvent(task, event);
      }
    }

    const repository = new ObservingRepository();
    await withHarness(5085, { repository }, async (harness) => {
      const task = await harness.manager.createTask("Terminal atomicity");
      const final = await waitForTaskStatus(harness.manager, task.id, "completed");

      assert.equal(repository.nonAtomicTerminalWrites.length, 0);
      assert.equal(repository.atomicTerminalWrites.length, 1);
      const [atomic] = repository.atomicTerminalWrites;
      assert.equal(atomic.task.id, task.id);
      assert.equal(atomic.task.status, "completed");
      assert.equal(atomic.event.type, "task.terminal");
      assert.equal(atomic.event.payload.status, "completed");
      assert.deepEqual(atomic.event.payload.result, final.result);
      assert.deepEqual(atomic.event.payload.error, final.error);

      const events = await harness.repository.listEvents(task.id);
      const terminalEvents = events.filter((event) => event.type === "task.terminal");
      assert.equal(terminalEvents.length, 1);
      const latest = await harness.manager.events.latestSequence(task.id);
      assert.equal(terminalEvents[0].sequence, latest);

      await withHttpApp(harness, async (baseUrl) => {
        assert.equal(
          await fetchStatus(`${baseUrl}/api/tasks/${task.id}/events?after=${latest}`),
          204,
        );

        const partial = await fetch(
          `${baseUrl}/api/tasks/${task.id}/events?after=${latest - 1}`,
        );
        assert.equal(partial.status, 200);
        const partialFrames = parseSseText(await partial.text());
        assert.equal(partialFrames.length, 1);
        assert.equal(partialFrames[0].event, "task.terminal");
        assert.equal(partialFrames[0].data.payload.status, "completed");

        const full = await fetch(`${baseUrl}/api/tasks/${task.id}/events?after=0`);
        assert.equal(full.status, 200);
        const fullFrames = parseSseText(await full.text());
        assert.equal(
          fullFrames.filter((frame) => frame.event === "task.terminal").length,
          1,
        );
      });
    });
  });

  test("five-connection limit per task", async () => {
    const hold = deferred();
    await withHarness(5043, { agentOptions: { hold: hold.promise } }, async (harness) => {
      const task = await harness.manager.createTask("Connection limit");
      await waitForTaskStatus(harness.manager, task.id, "running");
      await withHttpApp(harness, async (baseUrl) => {
        const clients = [];
        try {
          for (let index = 0; index < 5; index += 1) {
            const sse = openSse(`${baseUrl}/api/tasks/${task.id}/events?after=0`);
            const response = await sse.ready;
            assert.equal(response.status, 200);
            clients.push(sse);
          }
          assert.equal(
            await fetchStatus(`${baseUrl}/api/tasks/${task.id}/events?after=0`),
            429,
          );
        } finally {
          for (const client of clients) client.close();
        }
      });
      hold.resolve();
      await waitForTaskStatus(harness.manager, task.id, "completed");
    });
  });

  test("cursor validation and Last-Event-ID precedence", async () => {
    const hold = deferred();
    await withHarness(5045, { agentOptions: { hold: hold.promise } }, async (harness) => {
      const task = await harness.manager.createTask("Cursor validation");
      await waitForTaskStatus(harness.manager, task.id, "running");
      const latest = await harness.manager.events.latestSequence(task.id);
      await withHttpApp(harness, async (baseUrl) => {
        assert.equal(await fetchStatus(`${baseUrl}/api/tasks/${task.id}/events?after=-1`), 400);
        assert.equal(await fetchStatus(`${baseUrl}/api/tasks/${task.id}/events?after=abc`), 400);
        assert.equal(
          await fetchStatus(`${baseUrl}/api/tasks/${task.id}/events?after=${latest + 10}`),
          400,
        );

        const sse = openSse(`${baseUrl}/api/tasks/${task.id}/events?after=0`, {
          "Last-Event-ID": String(latest),
        });
        assert.equal((await sse.ready).status, 200);
        hold.resolve();
        await waitForTaskStatus(harness.manager, task.id, "completed");
        await waitFor(() => sse.events.length > 0, "precedence replay");
        assert.ok(sse.events.every((event) => event.id > latest));
        sse.close();
      });
      hold.resolve();
      await waitForTaskStatus(harness.manager, task.id, "completed");
    });
  });
});

describe("Approval workflow", () => {
  const approvalAction = { type: "click", index: 0 };

  test("pending approval state and event publication", async () => {
    const agent = makeFakeAgent({ action: approvalAction, requiresApproval: true });
    await withHarness(5047, { runAgent: agent.run }, async ({ manager, repository }) => {
      const task = await manager.createTask("Delete account");
      const waiting = await waitForTaskStatus(manager, task.id, "awaiting_approval");
      assert.ok(waiting.pendingApproval);
      assert.equal(waiting.pendingApproval.taskId, task.id);
      assert.equal(waiting.pendingApproval.action.type, "click");
      assert.ok(waiting.pendingApproval.expiresAt);

      const stored = await repository.getApproval(task.id, waiting.pendingApproval.approvalId);
      assert.ok(stored);
      assert.equal(stored.resolvedAt, null);
      const events = await repository.listEvents(task.id);
      assert.ok(events.some((event) => event.type === "approval.requested"));

      await manager.cancelTask(task.id);
      await waitForTaskStatus(manager, task.id, "cancelled");
    });
  });

  test("action remains blocked until explicit approval", async () => {
    const agent = makeFakeAgent({ action: approvalAction, requiresApproval: true });
    await withHarness(5049, { runAgent: agent.run }, async ({ manager }) => {
      const task = await manager.createTask("Delete account");
      const waiting = await waitForTaskStatus(manager, task.id, "awaiting_approval");
      assert.equal(agent.calls.authorizations.length, 0);

      const resolved = await manager.resolveApproval(
        task.id,
        waiting.pendingApproval.approvalId,
        true,
      );
      assert.ok(["awaiting_approval", "running", "completed"].includes(resolved.status));
      const final = await waitForTaskStatus(manager, task.id, "completed");
      assert.equal(final.status, "completed");
      assert.equal(agent.calls.authorizations.at(-1).approved, true);
    });
  });

  test("explicit rejection", async () => {
    const agent = makeFakeAgent({ action: approvalAction, requiresApproval: true });
    await withHarness(5051, { runAgent: agent.run }, async ({ manager, repository }) => {
      const task = await manager.createTask("Delete account");
      const waiting = await waitForTaskStatus(manager, task.id, "awaiting_approval");
      await manager.resolveApproval(task.id, waiting.pendingApproval.approvalId, false);
      const final = await waitForTaskStatus(manager, task.id, ["failed", "completed", "cancelled"]);
      assert.equal(final.status, "failed");
      assert.equal(final.error.code, "AUTHORIZATION_DENIED");
      assert.equal(agent.calls.authorizations.at(-1).approved, false);
      const events = await repository.listEvents(task.id);
      assert.ok(
        events.some(
          (event) => event.type === "approval.resolved" && event.payload.approved === false,
        ),
      );
    });
  });

  test("approval timeout", async () => {
    const config = { ...makeServerConfig(5053), approvalTimeoutMs: 100 };
    const agent = makeFakeAgent({ action: approvalAction, requiresApproval: true });
    await withHarness(5053, { config, runAgent: agent.run }, async ({ manager, repository }) => {
      const task = await manager.createTask("Delete account");
      const waiting = await waitForTaskStatus(manager, task.id, "awaiting_approval");
      const final = await waitForTaskStatus(manager, task.id, ["failed", "cancelled"]);
      assert.ok(["failed", "cancelled"].includes(final.status));
      assert.equal(agent.calls.authorizations.at(-1).approved, false);

      const stored = await repository.getApproval(task.id, waiting.pendingApproval.approvalId);
      assert.ok(stored.resolvedAt);
      assert.equal(stored.approved, false);
      await assert.rejects(
        manager.resolveApproval(task.id, waiting.pendingApproval.approvalId, true),
        (error) => error.code === "CONFLICT",
      );
    });
  });

  test("invalid, stale, duplicate and mismatched approval rejection", async () => {
    const agent = makeFakeAgent({ action: approvalAction, requiresApproval: true });
    await withHarness(5055, { runAgent: agent.run }, async ({ manager }) => {
      const task = await manager.createTask("Approval validation");
      const waiting = await waitForTaskStatus(manager, task.id, "awaiting_approval");
      const approvalId = waiting.pendingApproval.approvalId;

      await assert.rejects(
        manager.resolveApproval(randomUUID(), approvalId, true),
        (error) => error.code === "NOT_FOUND",
      );
      await assert.rejects(
        manager.resolveApproval(task.id, randomUUID(), true),
        (error) => error.code === "CONFLICT",
      );
      await manager.resolveApproval(task.id, approvalId, true);
      await assert.rejects(
        manager.resolveApproval(task.id, approvalId, false),
        (error) => error.code === "CONFLICT",
      );
      await waitForTaskStatus(manager, task.id, "completed");
    });
  });

  test("approval expiration during resolution denies the action", async () => {
    let nowMs = Date.parse("2026-01-01T00:00:00.000Z");
    const now = () => new Date(nowMs);
    const gate = deferred();
    let gateOnce = true;
    class GatedApprovalRepository extends InMemoryTaskRepository {
      async getApproval(taskId, approvalId) {
        const record = await super.getApproval(taskId, approvalId);
        if (gateOnce) {
          gateOnce = false;
          await gate.promise;
        }
        return record;
      }
    }
    const repository = new GatedApprovalRepository();
    const config = { ...makeServerConfig(5081), approvalTimeoutMs: 5000 };
    const agent = makeFakeAgent({ action: approvalAction, requiresApproval: true });
    await withHarness(
      5081,
      { repository, config, runAgent: agent.run, now },
      async ({ manager }) => {
        const task = await manager.createTask("Expiring approval");
        const waiting = await waitForTaskStatus(manager, task.id, "awaiting_approval");
        const approvalId = waiting.pendingApproval.approvalId;

        const resolution = manager.resolveApproval(task.id, approvalId, true).then(
          () => ({ approved: true }),
          (error) => ({ approved: false, error }),
        );
        await waitFor(() => gateOnce === false, "approval read gate");
        nowMs += 6000;
        gate.resolve();

        const outcome = await resolution;
        assert.equal(outcome.approved, false);
        assert.equal(outcome.error.code, "CONFLICT");

        const stored = await repository.getApproval(task.id, approvalId);
        assert.ok(stored.resolvedAt);
        assert.equal(stored.approved, false);
        const events = await repository.listEvents(task.id);
        assert.ok(
          events.some(
            (event) => event.type === "approval.resolved" && event.payload.approved === false,
          ),
        );
        const final = await waitForTaskStatus(manager, task.id, ["failed", "cancelled"]);
        assert.notEqual(final.status, "completed");
        await waitFor(
          () => agent.calls.authorizations.length > 0,
          "authorization decision",
        );
        assert.equal(agent.calls.authorizations.at(-1).approved, false);
      },
    );
  });

  test("cancellation during approval resolution denies the action", async () => {
    const gate = deferred();
    let gateOnce = true;
    class GatedApprovalRepository extends InMemoryTaskRepository {
      async getApproval(taskId, approvalId) {
        const record = await super.getApproval(taskId, approvalId);
        if (gateOnce) {
          gateOnce = false;
          await gate.promise;
        }
        return record;
      }
    }
    const repository = new GatedApprovalRepository();
    const agent = makeFakeAgent({ action: approvalAction, requiresApproval: true });
    await withHarness(5083, { repository, runAgent: agent.run }, async ({ manager }) => {
      const task = await manager.createTask("Cancelled approval");
      const waiting = await waitForTaskStatus(manager, task.id, "awaiting_approval");
      const approvalId = waiting.pendingApproval.approvalId;

      const resolution = manager.resolveApproval(task.id, approvalId, true).then(
        () => ({ approved: true }),
        (error) => ({ approved: false, error }),
      );
      await waitFor(() => gateOnce === false, "approval read gate");
      await manager.cancelTask(task.id);
      gate.resolve();

      const outcome = await resolution;
      assert.equal(outcome.approved, false);
      assert.equal(outcome.error.code, "CONFLICT");

      const final = await waitForTaskStatus(manager, task.id, "cancelled");
      assert.equal(final.status, "cancelled");
      await waitFor(
        () => agent.calls.authorizations.length > 0,
        "authorization decision",
      );
      assert.equal(agent.calls.authorizations.at(-1).approved, false);
      const stored = await repository.getApproval(task.id, approvalId);
      assert.ok(stored.resolvedAt);
      assert.equal(stored.approved, false);
    });
  });

  test("non-consequential actions do not request approval", async () => {
    const agent = makeFakeAgent({ action: approvalAction, requiresApproval: false });
    await withHarness(5057, { runAgent: agent.run }, async ({ manager, repository }) => {
      const task = await manager.createTask("Benign click");
      const final = await waitForTaskStatus(manager, task.id, "completed");
      assert.equal(final.status, "completed");
      assert.equal(agent.calls.authorizations.length, 1);
      assert.equal(agent.calls.authorizations[0].approved, true);
      const events = await repository.listEvents(task.id);
      assert.equal(events.some((event) => event.type === "approval.requested"), false);
    });
  });
});

describe("Screenshots and security", () => {
  test("screenshot reference published after successful storage and retrievable over HTTP", async () => {
    const agent = makeFakeAgent({ screenshot: true });
    await withHarness(5059, { runAgent: agent.run }, async (harness) => {
      const task = await harness.manager.createTask("Screenshot test");
      const final = await waitForTaskStatus(harness.manager, task.id, "completed");
      assert.ok(final.latestScreenshot);
      assert.equal(final.latestScreenshot.mimeType, "image/jpeg");
      assert.ok(final.latestScreenshot.retrievalUrl.startsWith("/api/tasks/"));
      assert.equal("bytes" in final.latestScreenshot, false);

      const stored = await harness.repository.listScreenshots();
      assert.equal(stored.length, 1);
      const events = await harness.repository.listEvents(task.id);
      assert.ok(events.some((event) => event.type === "screenshot.available"));
      assert.doesNotMatch(JSON.stringify({ task: final, events }), /"bytes"/);

      await withHttpApp(harness, async (baseUrl) => {
        const response = await fetch(`${baseUrl}${final.latestScreenshot.retrievalUrl}`);
        assert.equal(response.status, 200);
        const bytes = Buffer.from(await response.arrayBuffer());
        assert.deepEqual(bytes, Buffer.from(JPEG_BYTES));
      });
    });
  });

  test("bounded per-task artifact retention", async () => {
    const agent = makeFakeAgent({ screenshot: 25 });
    await withHarness(5061, { runAgent: agent.run }, async (harness) => {
      const task = await harness.manager.createTask("Retention test");
      await waitForTaskStatus(harness.manager, task.id, "completed");
      const stored = await harness.repository.listScreenshots();
      assert.equal(stored.length, 20);
      assert.equal(agent.calls.screenshots.length, 25);
    });
  });

  test("task-history eviction removes physical screenshot artifacts", async () => {
    const agent = makeFakeAgent({ screenshot: true });
    await withHarness(5079, { runAgent: agent.run }, async (harness) => {
      let firstId;
      let firstFile;
      for (let index = 0; index < 101; index += 1) {
        const task = await harness.manager.createTask(`Eviction ${index}`);
        await waitForTaskStatus(harness.manager, task.id, "completed");
        if (index === 0) {
          firstId = task.id;
          const record = (await harness.repository.listScreenshots()).find(
            (item) => item.reference.taskId === firstId,
          );
          assert.ok(record);
          firstFile = path.join(harness.config.screenshotDirectory, record.fileName);
          assert.equal(await fileExists(firstFile), true);
        }
      }

      await waitFor(
        async () => (await harness.repository.getTask(firstId)) === null,
        "evicted task removal",
      );
      await waitFor(async () => !(await fileExists(firstFile)), "evicted artifact deletion");

      const remaining = await harness.repository.listScreenshots();
      assert.equal(remaining.length, 100);
      assert.ok(remaining.every((record) => record.reference.taskId !== firstId));
      for (const record of remaining) {
        assert.ok(await harness.repository.getTask(record.reference.taskId));
      }
    });
  });

  test("failed artifact deletion retains metadata for storage accounting", async () => {
    const repository = new InMemoryTaskRepository();
    const task = makeTaskRecord();
    await repository.createTask(task);
    const directory = `runtime/screenshots-unlink-${randomUUID()}`;
    const store = new ScreenshotStore(directory, repository, async () => {});
    const screenshotId = randomUUID();
    const fileName = `${task.id}-${screenshotId}.jpg`;
    await repository.putScreenshot({
      reference: {
        taskId: task.id,
        screenshotId,
        capturedAt: new Date().toISOString(),
        mimeType: "image/jpeg",
        byteLength: 10,
        retrievalUrl: `/api/tasks/${task.id}/screenshots/${screenshotId}`,
      },
      fileName,
    });
    // A directory at the artifact path makes unlink fail with a non-ENOENT
    // error on both Windows and POSIX.
    await mkdir(path.join(directory, fileName), { recursive: true });
    try {
      await assert.rejects(store.removeTaskArtifacts(task.id), /Unable to remove/);
      const stored = await repository.listScreenshots();
      assert.equal(stored.length, 1);
      assert.equal(stored[0].reference.screenshotId, screenshotId);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("oversized screenshots are rejected without creating references", async () => {
    const agent = makeFakeAgent({
      screenshot: true,
      screenshotBytes: Buffer.alloc(2 * 1024 * 1024 + 1),
    });
    await withHarness(5063, { runAgent: agent.run }, async (harness) => {
      const task = await harness.manager.createTask("Oversized screenshot");
      const final = await waitForTaskStatus(harness.manager, task.id, "completed");
      assert.equal(final.latestScreenshot, null);
      assert.equal((await harness.repository.listScreenshots()).length, 0);
    });
  });

  test("screenshot storage failure handled safely", async () => {
    class FailingScreenshotRepository extends InMemoryTaskRepository {
      async putScreenshot() {
        throw new Error("Storage failed");
      }
    }
    const unhandled = [];
    const listener = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", listener);
    try {
      const repository = new FailingScreenshotRepository();
      const agent = makeFakeAgent({ screenshot: true });
      await withHarness(5065, { repository, runAgent: agent.run }, async (harness) => {
        const task = await harness.manager.createTask("Storage fail test");
        const final = await waitForTaskStatus(harness.manager, task.id, "completed");
        assert.equal(final.status, "completed");
        assert.equal(final.latestScreenshot, null);
        assert.equal((await harness.repository.listScreenshots()).length, 0);
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(unhandled.length, 0);
    } finally {
      process.off("unhandledRejection", listener);
    }
  });

  test("unknown artifact and path-traversal rejection", async () => {
    await withHarness(5067, {}, async (harness) => {
      await withHttpApp(harness, async (baseUrl) => {
        assert.equal(
          await fetchStatus(`${baseUrl}/api/tasks/${randomUUID()}/screenshots/${randomUUID()}`),
          404,
        );
        assert.equal(
          await fetchStatus(`${baseUrl}/api/tasks/not-a-uuid/screenshots/${randomUUID()}`),
          400,
        );
        assert.equal(
          await fetchStatus(`${baseUrl}/api/tasks/${randomUUID()}/screenshots/not-a-uuid`),
          400,
        );
        assert.equal(
          await fetchStatus(
            `${baseUrl}/api/tasks/${randomUUID()}/screenshots/%2e%2e%2f%2e%2e%2fetc%2fpasswd`,
          ),
          400,
        );
      });
    });
  });

  test("restricted-origin and Host validation", async () => {
    await withHarness(5069, {}, async (harness) => {
      await withHttpApp(harness, async (baseUrl) => {
        assert.equal(
          await fetchStatus(`${baseUrl}/health`, { headers: { Origin: "http://evil.com" } }),
          403,
        );
        assert.equal(
          await rawGetStatus(baseUrl, "/health", { Host: "evil.com" }),
          403,
        );
        assert.equal(
          await fetchStatus(`${baseUrl}/health`, {
            headers: { Origin: "http://localhost:3000" },
          }),
          200,
        );
        assert.equal(await fetchStatus(`${baseUrl}/health`), 200);
      });
    });
  });

  test("public responses do not expose internal runtime objects or credentials", async () => {
    const agent = makeFakeAgent({ screenshot: true });
    await withHarness(5071, { runAgent: agent.run }, async (harness) => {
      const task = await harness.manager.createTask("Response test");
      const final = await waitForTaskStatus(harness.manager, task.id, "completed");
      const events = await harness.repository.listEvents(task.id);
      const json = JSON.stringify({ task: final, events });
      assert.doesNotMatch(json, /AbortController/);
      assert.doesNotMatch(json, /controller/);
      assert.doesNotMatch(json, /session/);
      assert.doesNotMatch(json, /BrowserSession/);
      assert.doesNotMatch(json, /EXPERIENTIAL_LAB/);
    });
  });

  test("request body limit and invalid JSON handling", async () => {
    await withHarness(5073, {}, async (harness) => {
      await withHttpApp(harness, async (baseUrl) => {
        const tooLarge = await fetch(`${baseUrl}/api/trpc/task.create`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ goal: "x".repeat(70_000) }),
        });
        assert.equal(tooLarge.status, 413);
        await tooLarge.text();

        const invalid = await fetch(`${baseUrl}/api/trpc/task.create`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{not-json",
        });
        assert.equal(invalid.status, 400);
        await invalid.text();
      });
    });
  });
});

describe("Repository persistence", () => {
  test("task creation, retrieval, updates and duplicate protection", async () => {
    const repository = new InMemoryTaskRepository();
    const task = makeTaskRecord();
    await repository.createTask(task);
    assert.deepEqual(await repository.getTask(task.id), task);
    await assert.rejects(repository.createTask(task), /already exists/);

    const updated = { ...task, status: "running", startedAt: new Date().toISOString() };
    await repository.updateTask(updated);
    assert.deepEqual(await repository.getTask(task.id), updated);
    await assert.rejects(
      repository.updateTask({ ...updated, id: randomUUID() }),
      /does not exist/,
    );
  });

  test("ordered events and atomic task plus event writes", async () => {
    const repository = new InMemoryTaskRepository();
    const task = makeTaskRecord();
    await repository.createTask(task);
    const first = makeEvent(task.id, 1);
    const second = makeEvent(task.id, 2);
    await repository.appendEvent(first);
    await repository.appendEvent(second);
    assert.deepEqual(
      (await repository.listEvents(task.id)).map((event) => event.sequence),
      [1, 2],
    );
    await assert.rejects(repository.appendEvent(second), /already exists/);

    const before = await repository.getTask(task.id);
    const changed = { ...before, status: "running" };
    await assert.rejects(
      repository.updateTaskWithEvent(changed, second),
      /already exists/,
    );
    assert.deepEqual(await repository.getTask(task.id), before);

    const withEvent = makeTaskRecord();
    const event = makeEvent(withEvent.id, 1);
    await repository.createTaskWithEvent(withEvent, event);
    assert.deepEqual(await repository.listEvents(withEvent.id), [event]);
  });

  test("task history pagination is newest-first", async () => {
    const repository = new InMemoryTaskRepository();
    const base = Date.parse("2026-01-01T00:00:00.000Z");
    for (let index = 0; index < 5; index += 1) {
      const task = makeTaskRecord({
        createdAt: new Date(base + index * 1000).toISOString(),
      });
      await repository.createTask(task);
    }
    const page = await repository.listTasks(0, 3);
    assert.equal(page.total, 5);
    assert.equal(page.tasks.length, 3);
    assert.ok(page.tasks[0].createdAt > page.tasks[1].createdAt);
    assert.ok(page.tasks[1].createdAt > page.tasks[2].createdAt);
  });

  test("approval records are single-use", async () => {
    const repository = new InMemoryTaskRepository();
    const task = makeTaskRecord();
    await repository.createTask(task);
    const approvalId = randomUUID();
    const now = new Date().toISOString();
    const record = {
      taskId: task.id,
      approval: {
        taskId: task.id,
        approvalId,
        step: 1,
        action: { type: "click", index: 0 },
        createdAt: now,
        expiresAt: now,
      },
      resolvedAt: null,
      approved: null,
    };
    await repository.putApproval(record);
    assert.deepEqual(await repository.getApproval(task.id, approvalId), record);
    assert.equal(await repository.resolveApproval(task.id, approvalId, true, now), true);
    assert.equal(await repository.resolveApproval(task.id, approvalId, false, now), false);
    const stored = await repository.getApproval(task.id, approvalId);
    assert.equal(stored.approved, true);
    assert.equal(stored.resolvedAt, now);
  });

  test("screenshot metadata storage and deletion", async () => {
    const repository = new InMemoryTaskRepository();
    const task = makeTaskRecord();
    await repository.createTask(task);
    const screenshotId = randomUUID();
    const record = {
      reference: {
        taskId: task.id,
        screenshotId,
        capturedAt: new Date().toISOString(),
        mimeType: "image/jpeg",
        byteLength: 10,
        retrievalUrl: `/api/tasks/${task.id}/screenshots/${screenshotId}`,
      },
      fileName: `${task.id}-${screenshotId}.jpg`,
    };
    await repository.putScreenshot(record);
    assert.deepEqual(await repository.getScreenshot(task.id, screenshotId), record);
    assert.equal((await repository.listScreenshots()).length, 1);
    await repository.deleteScreenshot(task.id, screenshotId);
    assert.equal(await repository.getScreenshot(task.id, screenshotId), null);
  });

  test("bounded terminal retention cleans associated records", async () => {
    const repository = new InMemoryTaskRepository();
    const evicted = [];
    repository.onTaskEvicted((taskId) => evicted.push(taskId));
    const base = Date.parse("2026-01-01T00:00:00.000Z");
    let firstId;
    for (let index = 0; index < 105; index += 1) {
      const createdAt = new Date(base + index * 1000).toISOString();
      const task = makeTaskRecord({
        createdAt,
        status: "completed",
        completedAt: createdAt,
      });
      if (index === 0) {
        firstId = task.id;
      }
      await repository.createTask(task);
      if (index === 0) {
        await repository.appendEvent(makeEvent(task.id, 1));
        await repository.putScreenshot({
          reference: {
            taskId: task.id,
            screenshotId: randomUUID(),
            capturedAt: createdAt,
            mimeType: "image/jpeg",
            byteLength: 10,
            retrievalUrl: "/x",
          },
          fileName: `${task.id}-${randomUUID()}.jpg`,
        });
      }
      await repository.updateTask(task);
    }

    const page = await repository.listTasks(0, 200);
    assert.equal(page.total, 100);
    assert.equal(await repository.getTask(firstId), null);
    assert.equal((await repository.listEvents(firstId)).length, 0);
    assert.equal((await repository.listScreenshots()).length, 0);
    assert.ok(evicted.includes(firstId));
  });

  test("EventHub forgets evicted task state", async () => {
    const repository = new InMemoryTaskRepository();
    const events = new EventHub(repository);
    repository.onTaskEvicted((taskId) => events.forget(taskId));
    const task = makeTaskRecord();
    await repository.createTask(task);
    await events.publish(task.id, {
      type: "task.status",
      timestamp: new Date().toISOString(),
      payload: { status: "queued" },
    });
    assert.equal(events.currentSequence(task.id), 1);
    await repository.deleteTask(task.id);
    assert.equal(events.currentSequence(task.id), 0);
    assert.equal(await events.latestSequence(task.id), 0);
  });

  test("TaskManager releases EventHub state on repository eviction", async () => {
    await withHarness(5075, {}, async (harness) => {
      const task = await harness.manager.createTask("Forget state");
      await waitForTaskStatus(harness.manager, task.id, "completed");
      assert.ok(harness.manager.events.currentSequence(task.id) > 0);
      await harness.repository.deleteTask(task.id);
      assert.equal(harness.manager.events.currentSequence(task.id), 0);
    });
  });
});

describe("HTTP integration smoke", () => {
  test("health, tRPC, SSE, screenshot, cancellation and shutdown", async () => {
    const port = await getFreePort();
    const config = loadServerConfig({
      SERVER_HOST: "127.0.0.1",
      SERVER_PORT: String(port),
      SERVER_ALLOWED_ORIGINS: "http://localhost:3000",
      SERVER_BROWSER_HEADLESS: "true",
      SERVER_APPROVAL_TIMEOUT_MS: "1000",
      SERVER_SCREENSHOT_DIR: `runtime/screenshots-smoke-${randomUUID()}`,
    });
    const agent = makeFakeAgent({
      select: (goal) =>
        goal.includes("cancel")
          ? { waitForAbort: true }
          : {
              screenshot: true,
              events: [
                {
                  type: "observation",
                  title: "Smoke",
                  url: "https://example.com/",
                  elementCount: 1,
                  truncated: false,
                },
              ],
            },
    });
    const running = await startServer(config, {
      createSession: () => createFakeSession(),
      runAgent: agent.run,
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      assert.equal(await fetchStatus(`${baseUrl}/health`), 200);

      const created = await trpcMutation(baseUrl, "task.create", { goal: "HTTP smoke" });
      assert.equal(created.status, 200);
      const task = created.body.result.data;
      assert.equal(task.status, "queued");

      const completed = await waitForHttpTask(baseUrl, task.id, ["completed"]);
      assert.equal(completed.status, "completed");
      assert.ok(completed.latestScreenshot);

      const got = await trpcQuery(baseUrl, "task.get", { taskId: task.id });
      assert.equal(got.body.result.data.id, task.id);
      const list = await trpcQuery(baseUrl, "task.list", { limit: 10, offset: 0 });
      assert.ok(list.body.result.data.total >= 1);

      const replayResponse = await fetch(`${baseUrl}/api/tasks/${task.id}/events?after=0`);
      assert.equal(replayResponse.status, 200);
      const replay = parseSseText(await replayResponse.text());
      assert.ok(replay.some((event) => event.event === "agent.event"));
      assert.ok(replay.some((event) => event.event === "task.terminal"));

      const screenshotResponse = await fetch(
        `${baseUrl}${completed.latestScreenshot.retrievalUrl}`,
      );
      assert.equal(screenshotResponse.status, 200);
      const screenshotBytes = Buffer.from(await screenshotResponse.arrayBuffer());
      assert.deepEqual(screenshotBytes, Buffer.from(JPEG_BYTES));

      const cancelCreated = await trpcMutation(baseUrl, "task.create", {
        goal: "HTTP cancel",
      });
      const cancelTask = cancelCreated.body.result.data;
      const sse = openSse(`${baseUrl}/api/tasks/${cancelTask.id}/events?after=0`);
      assert.equal((await sse.ready).status, 200);
      await waitFor(() => sse.events.length > 0, "live SSE events");
      await trpcMutation(baseUrl, "task.cancel", { taskId: cancelTask.id });
      await waitFor(
        () => sse.events.some((event) => event.event === "task.terminal"),
        "live terminal event",
        10000,
      );
      const cancelled = await waitForHttpTask(baseUrl, cancelTask.id, ["cancelled"]);
      assert.equal(cancelled.status, "cancelled");
      sse.close();

      const invalid = await trpcMutation(baseUrl, "task.create", { goal: "" });
      assert.equal(invalid.status, 400);
      assert.equal(invalid.body.error.data.code, "BAD_REQUEST");
    } finally {
      await running.close();
      await rm(config.screenshotDirectory, { recursive: true, force: true }).catch(() => {});
    }
    await assert.rejects(fetch(`${baseUrl}/health`));
  });

  test("production startup and health without a provider-dependent task", async () => {
    const port = await getFreePort();
    const config = loadServerConfig({
      SERVER_HOST: "127.0.0.1",
      SERVER_PORT: String(port),
      SERVER_ALLOWED_ORIGINS: "http://localhost:3000",
      SERVER_BROWSER_HEADLESS: "true",
      SERVER_SCREENSHOT_DIR: `runtime/screenshots-startup-${randomUUID()}`,
    });
    const running = await startServer(config);
    try {
      assert.equal(await fetchStatus(`http://127.0.0.1:${port}/health`), 200);
    } finally {
      await running.close();
      await rm(config.screenshotDirectory, { recursive: true, force: true }).catch(() => {});
    }
  });
});

describe("Real browser integration", () => {
  test("real Chromium execution, screenshot capture and cleanup", async () => {
    const requester = makeMockRequester([{ type: "done", message: "Done" }]);
    let closed = false;
    await withHarness(
      5077,
      {
        createSession: () => {
          const session = new BrowserSession({
            headless: true,
            networkPolicy: DEFAULT_NETWORK_POLICY,
          });
          const originalClose = session.close.bind(session);
          session.close = async () => {
            await originalClose();
            closed = true;
          };
          return session;
        },
        runAgent: (page, goal, options) =>
          runAgent(page, goal, {
            ...options,
            logger: silentLogger,
            requester: requester.request,
            observe: makeMockObserve(observation()),
            execute: makeMockExecute(),
            limits: {
              maxDecisionSteps: 2,
              maxDurationMs: 10_000,
              screenshotMinIntervalMs: 0,
            },
          }),
      },
      async ({ manager }) => {
        const task = await manager.createTask("Real browser");
        const final = await waitForTaskStatus(manager, task.id, "completed", 20_000);
        assert.equal(final.status, "completed");
        assert.ok(final.latestScreenshot);
        assert.ok(final.latestScreenshot.byteLength > 0);
        assert.ok((await manager.events.latestSequence(task.id)) > 0);
        assert.equal(closed, true);
      },
    );
  });
});
