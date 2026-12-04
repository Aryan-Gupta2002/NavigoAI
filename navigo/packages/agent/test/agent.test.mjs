import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { runAgent } from "../dist/index.js";
import {
  DEFAULT_EXECUTION_LIMITS,
  parseAction,
  resolveExecutionLimits,
} from "@repo/shared";

const execFileAsync = promisify(execFile);

const silentLogger = {};

function element(index, overrides = {}) {
  return {
    index,
    tag: "button",
    text: `Button ${index}`,
    value: null,
    href: null,
    type: null,
    placeholder: null,
    ariaLabel: null,
    ...overrides,
  };
}

function observation(overrides = {}) {
  return {
    title: "Test Page",
    url: "https://example.com/",
    elements: [element(0), element(1)],
    ...overrides,
  };
}

function makeRequester(responses) {
  const requests = [];
  let index = 0;

  async function request(req) {
    requests.push(req);
    const response = responses[Math.min(index, responses.length - 1)];
    index++;

    const resolved =
      typeof response === "function" ? await response(req) : response;

    if (resolved && typeof resolved === "object" && "throw" in resolved) {
      throw resolved.throw;
    }

    return {
      content:
        typeof resolved === "string" ? resolved : JSON.stringify(resolved),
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

function terminalEvents(events) {
  return events.filter((event) =>
    [
      "execution_completed",
      "execution_failed",
      "execution_cancelled",
    ].includes(event.type),
  );
}

function assertNoEventsAfterTerminal(events) {
  const terminals = terminalEvents(events);
  assert.equal(terminals.length, 1, "exactly one terminal event");

  const terminalIndex = events.indexOf(terminals[0]);
  assert.equal(
    terminalIndex,
    events.length - 1,
    "no events may follow the terminal event",
  );
}

function assertMonotonicSequence(events) {
  for (let index = 0; index < events.length; index++) {
    assert.equal(events[index].sequence, index + 1);
  }
}

async function run(options) {
  return runAgent({}, options.goal ?? "Complete the task", {
    logger: silentLogger,
    observe: async () => options.observation ?? observation(),
    execute: options.execute ?? (async () => {}),
    ...options,
  });
}

test("shared contracts import and validate actions", () => {
  const valid = [
    { type: "click", index: 0 },
    { type: "type", index: 1, text: "hello" },
    { type: "press", index: 1, key: "Enter" },
    { type: "hover", index: 2 },
    { type: "navigate", url: "https://example.com/page" },
    { type: "scroll", direction: "down", amount: 500 },
    { type: "scroll", direction: "right", index: 3 },
    { type: "select", index: 4, value: "us" },
    { type: "select", index: 4, label: "United States" },
    { type: "wait_for", condition: "element_visible", index: 0, timeoutMs: 2000 },
    { type: "wait_for", condition: "text_visible", text: "Welcome", timeoutMs: 2000 },
    { type: "wait_for", condition: "url_contains", url: "/dashboard", timeoutMs: 2000 },
    { type: "wait_for", condition: "dom_ready", timeoutMs: 2000 },
    { type: "wait", durationMs: 120000, reason: "video playback" },
    { type: "done", message: "finished" },
  ];

  for (const action of valid) {
    const result = parseAction(action);
    assert.equal(result.ok, true, `expected ${action.type} to be valid`);
  }

  const invalid = [
    { type: "hover", index: null },
    { type: "scroll" },
    { type: "scroll", direction: "sideways" },
    { type: "select", index: 4 },
    { type: "select", index: 4, value: "us", label: "United States" },
    { type: "wait_for", condition: "element_visible", timeoutMs: 1000 },
    { type: "wait_for", condition: "text_visible", timeoutMs: 1000 },
    { type: "wait_for", condition: "url_contains", timeoutMs: 1000 },
    { type: "wait_for", condition: "dom_ready" },
    { type: "click" },
    { type: "click", index: null },
    { type: "click", index: -1 },
    { type: "click", index: 1.5 },
    { type: "type", index: 0 },
    { type: "press", index: 0, key: "" },
    { type: "navigate", url: "file:///etc/passwd" },
    { type: "navigate", url: "javascript:alert(1)" },
    { type: "navigate", url: "data:text/html,hello" },
    { type: "wait", durationMs: 0 },
    { type: "wait", durationMs: -5 },
    { type: "wait", durationMs: 1.5 },
    { type: "wait", durationMs: 99999999 },
    { type: "done", message: "" },
  ];

  for (const action of invalid) {
    const result = parseAction(action);
    assert.equal(result.ok, false, `expected ${JSON.stringify(action)} to fail`);
  }

  assert.equal(
    resolveExecutionLimits({ maxDecisionSteps: 5 }).maxDecisionSteps,
    5,
  );
  assert.ok(DEFAULT_EXECUTION_LIMITS.maxWaitMs >= 120000);
});

test("importing the agent package has no CLI, browser or credential side effects", async () => {
  const { stdout } = await execFileAsync(
    process.execPath,
    [
      "-e",
      "import('@repo/agent').then((m) => { console.log(typeof m.runAgent); console.log('import-ok'); })",
    ],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        EXPERIENTIAL_LAB_API_KEY: "",
        EXPERIENTIAL_LAB_BASE_URL: "",
      },
      timeout: 10000,
    },
  );

  assert.match(stdout, /function/);
  assert.match(stdout, /import-ok/);
});

test("existing workspace package exports remain functional", async () => {
  const browser = await import("@repo/browser");
  const dom = await import("@repo/dom");

  assert.equal(typeof browser.BrowserSession, "function");
  assert.equal(typeof browser.executeAction, "function");
  assert.equal(typeof dom.extractDOM, "function");
  assert.equal(typeof dom.INTERACTIVE_SELECTOR, "string");
});

test("CLI validates a missing goal without launching a browser", async () => {
  await assert.rejects(
    execFileAsync(process.execPath, ["dist/cli.js"], {
      cwd: process.cwd(),
      timeout: 10000,
    }),
    (error) => {
      assert.equal(error.code, 1);
      assert.match(String(error.stderr), /Usage: npm run agent/);
      return true;
    },
  );
});

test("normal execution observes, decides and executes in order", async () => {
  const executed = [];
  const events = [];
  const requester = makeRequester([
    { type: "click", index: 0 },
    { type: "done", message: "Task complete" },
  ]);

  const result = await run({
    requester: requester.request,
    onEvent: (event) => events.push(event),
    execute: async (_page, action) => {
      executed.push(action.type);
    },
    limits: { maxDecisionSteps: 5, maxDurationMs: 5000 },
  });

  assert.equal(result.status, "completed");
  assert.equal(result.success, true);
  assert.equal(result.message, "Task complete");
  assert.equal(result.decisionSteps, 2);
  assert.deepEqual(executed, ["click"]);
  assert.equal(result.completion.reportedByModel, true);
  assert.equal(result.completion.verified, false);
  assert.equal(result.model, "gpt-6-luna");
  assert.ok(result.durationMs >= 0);
  assert.ok(
    Date.parse(result.startedAt) <= Date.parse(result.finishedAt),
    "result timestamps are ordered",
  );

  assertMonotonicSequence(events);
  assertNoEventsAfterTerminal(events);

  const types = events.map((event) => event.type);
  assert.ok(types.indexOf("observation") < types.indexOf("decision_requested"));
  assert.ok(types.indexOf("decision_received") < types.indexOf("action_started"));
  const firstObservation = types.indexOf("observation");
  assert.ok(
    types.indexOf("action_succeeded") <
      types.indexOf("observation", firstObservation + 1),
  );
});

test("browser action failures are fed back and remain recoverable", async () => {
  const requester = makeRequester([
    { type: "click", index: 0 },
    { type: "click", index: 1 },
    { type: "done", message: "Recovered" },
  ]);
  const executed = [];

  const result = await run({
    requester: requester.request,
    execute: async (_page, action) => {
      executed.push(action.index);
      if (executed.length === 1) {
        throw new Error("element detached");
      }
    },
    limits: { maxDecisionSteps: 5, maxDurationMs: 5000 },
  });

  assert.equal(result.status, "completed");
  assert.deepEqual(executed, [0, 1]);
  const finalRequest = requester.requests.at(-1);
  assert.match(
    JSON.stringify(finalRequest.messages),
    /element detached/,
    "failure feedback is included in the next context",
  );
});

test("malformed model responses never reach the browser executor", async () => {
  let executed = 0;
  const requester = makeRequester(["this is not json"]);

  const result = await run({
    requester: requester.request,
    execute: async () => {
      executed++;
    },
    limits: { maxDecisionSteps: 1, maxDurationMs: 5000 },
  });

  assert.equal(executed, 0);
  assert.equal(result.status, "max_steps");
});

test("invalid actions are rejected and corrected rather than executed", async () => {
  let executed = 0;
  const requester = makeRequester([
    { type: "click", index: -3 },
    { type: "navigate", url: "file:///secret" },
    { type: "done", message: "safe" },
  ]);

  const result = await run({
    requester: requester.request,
    execute: async () => {
      executed++;
    },
    limits: { maxDecisionSteps: 4, maxDurationMs: 5000 },
  });

  assert.equal(result.status, "completed");
  assert.equal(executed, 0);
  assert.equal(result.decisionSteps, 3);
});

test("intelligent waiting suspends LLM requests and consumes one step", async () => {
  const decisionTimes = [];
  const observeCount = { value: 0 };
  const events = [];

  const requester = makeRequester([
    (req) => {
      decisionTimes.push(Date.now());
      assert.ok(req);
      return {
        type: "wait",
        durationMs: 120,
        reason: "allow media playback",
      };
    },
    () => {
      decisionTimes.push(Date.now());
      return { type: "done", message: "Watched" };
    },
  ]);

  const result = await run({
    requester: requester.request,
    observe: async () => {
      observeCount.value++;
      return observation();
    },
    onEvent: (event) => events.push(event),
    limits: { maxDecisionSteps: 5, maxDurationMs: 5000, maxWaitMs: 5000 },
  });

  assert.equal(result.status, "completed");
  assert.equal(result.decisionSteps, 2);
  assert.ok(result.waitingMs >= 100, `waited only ${result.waitingMs}ms`);
  assert.equal(requester.calls, 2);
  assert.ok(
    decisionTimes[1] - decisionTimes[0] >= 100,
    "no LLM requests occurred during the wait",
  );
  assert.equal(observeCount.value, 2, "a fresh observation follows the wait");

  const types = events.map((event) => event.type);
  const waitStarted = types.indexOf("waiting_started");
  const waitCompleted = types.indexOf("waiting_completed");
  const secondDecision = types.indexOf("decision_requested", waitCompleted);
  const secondObservation = types.indexOf("observation", waitStarted);

  assert.ok(waitStarted >= 0 && waitCompleted > waitStarted);
  assert.ok(secondObservation > waitStarted && secondObservation < secondDecision);
  assertNoEventsAfterTerminal(events);
});

test("cancellation interrupts waiting promptly and prevents further LLM calls", async () => {
  const controller = new AbortController();
  const events = [];
  const requester = makeRequester([
    { type: "wait", durationMs: 5000, reason: "long wait" },
    { type: "done", message: "must not happen" },
  ]);

  const started = Date.now();
  const promise = run({
    requester: requester.request,
    signal: controller.signal,
    onEvent: (event) => events.push(event),
    limits: { maxDecisionSteps: 5, maxDurationMs: 10000, maxWaitMs: 5000 },
  });

  setTimeout(() => controller.abort(), 30);
  const result = await promise;
  const elapsed = Date.now() - started;

  assert.equal(result.status, "cancelled");
  assert.equal(requester.calls, 1, "no LLM request after cancellation");
  assert.ok(elapsed < 2000, `cancellation took ${elapsed}ms`);
  assert.ok(
    !events.some((event) => event.type === "waiting_completed"),
    "cancelled wait must not emit waiting_completed",
  );
  assertNoEventsAfterTerminal(events);
});

test("overall deadline interrupts an excessive wait", async () => {
  const events = [];
  const requester = makeRequester([
    { type: "wait", durationMs: 5000, reason: "too long" },
    { type: "done", message: "must not happen" },
  ]);

  const started = Date.now();
  const result = await run({
    requester: requester.request,
    onEvent: (event) => events.push(event),
    limits: { maxDecisionSteps: 5, maxDurationMs: 120, maxWaitMs: 5000 },
  });
  const elapsed = Date.now() - started;

  assert.equal(result.status, "timeout");
  assert.equal(result.error.code, "EXECUTION_TIMEOUT");
  assert.equal(requester.calls, 1);
  assert.ok(elapsed < 2000, `timeout took ${elapsed}ms`);
  assertNoEventsAfterTerminal(events);
});

test("excessive wait requests are rejected safely", async () => {
  const events = [];
  const requester = makeRequester([
    { type: "wait", durationMs: 400000, reason: "too long" },
    { type: "done", message: "done" },
  ]);

  const result = await run({
    requester: requester.request,
    onEvent: (event) => events.push(event),
    limits: { maxDecisionSteps: 3, maxDurationMs: 5000, maxWaitMs: 1000 },
  });

  assert.equal(result.status, "completed");
  assert.equal(result.waitingMs, 0);
  assert.ok(!events.some((event) => event.type === "waiting_started"));
  assert.ok(
    events.some(
      (event) =>
        event.type === "recoverable_error" &&
        event.error.code === "ACTION_INVALID",
    ),
  );
});

test("cancellation before execution prevents browser actions and decisions", async () => {
  const controller = new AbortController();
  controller.abort();
  let executed = 0;
  const requester = makeRequester([{ type: "done", message: "no" }]);

  const result = await run({
    requester: requester.request,
    signal: controller.signal,
    execute: async () => {
      executed++;
    },
  });

  assert.equal(result.status, "cancelled");
  assert.equal(executed, 0);
  assert.equal(requester.calls, 0);
});

test("cancellation during an LLM request is propagated to the request", async () => {
  const controller = new AbortController();
  let observedAbort = false;

  const requester = makeRequester([
    (req) =>
      new Promise((_resolve, reject) => {
        req.signal.addEventListener(
          "abort",
          () => {
            observedAbort = true;
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          },
          { once: true },
        );
      }),
  ]);

  const promise = run({
    requester: requester.request,
    signal: controller.signal,
    limits: { maxDecisionSteps: 5, maxDurationMs: 10000 },
  });

  setTimeout(() => controller.abort(), 20);
  const result = await promise;

  assert.equal(result.status, "cancelled");
  assert.equal(observedAbort, true);
});

test("transient LLM failures are retried with a bound", async () => {
  let attempts = 0;
  const requester = makeRequester([
    () => {
      attempts++;
      const error = new Error("upstream unavailable");
      error.status = 503;
      return { throw: error };
    },
    () => {
      attempts++;
      return { type: "done", message: "after retry" };
    },
  ]);

  const result = await run({
    requester: requester.request,
    limits: {
      llmMaxRetries: 1,
      llmRequestTimeoutMs: 1000,
      maxDecisionSteps: 3,
      maxDurationMs: 10000,
    },
  });

  assert.equal(result.status, "completed");
  assert.equal(attempts, 2);
});

test("non-transient LLM errors are not retried", async () => {
  let attempts = 0;
  const requester = makeRequester([
    () => {
      attempts++;
      const error = new Error("unauthorized");
      error.status = 401;
      return { throw: error };
    },
  ]);

  const result = await run({
    requester: requester.request,
    limits: { llmMaxRetries: 2, maxDecisionSteps: 3, maxDurationMs: 5000 },
  });

  assert.equal(attempts, 1);
  assert.equal(result.status, "failed");
  assert.equal(result.error.code, "LLM_AUTH_FAILED");
});

test("provider timeouts produce a structured error", async () => {
  let attempts = 0;
  const requester = makeRequester([
    () => {
      attempts++;
      const error = new Error("request timed out");
      error.name = "APIConnectionTimeoutError";
      return { throw: error };
    },
  ]);

  const result = await run({
    requester: requester.request,
    limits: { llmMaxRetries: 0, maxDecisionSteps: 3, maxDurationMs: 5000 },
  });

  assert.equal(attempts, 1);
  assert.equal(result.status, "failed");
  assert.equal(result.error.code, "LLM_TIMEOUT");
});

test("context stays bounded and retains goal, system prompt and latest observation", async () => {
  const elements = Array.from({ length: 1500 }, (_value, index) =>
    element(index, { text: `Long element ${index} ${"x".repeat(80)}` }),
  );
  const hugeObservation = observation({ elements });
  const requester = makeRequester([
    { type: "click", index: 0 },
    { type: "click", index: 0 },
    { type: "done", message: "read" },
  ]);

  const result = await run({
    goal: "Read the page",
    observation: hugeObservation,
    requester: requester.request,
    execute: async () => {},
    limits: {
      maxContextChars: 9000,
      maxHistorySteps: 2,
      maxDecisionSteps: 5,
      maxDurationMs: 5000,
    },
  });

  assert.equal(result.status, "completed");

  for (const req of requester.requests) {
    const serialized = JSON.stringify(req.messages);
    assert.ok(
      serialized.length <= 11000,
      `context too large: ${serialized.length}`,
    );
    assert.equal(req.messages.length <= 4, true);
    assert.match(req.messages[0].content, /untrusted/i);
    assert.match(req.messages[1].content, /Read the page/);

    const observationMessage = req.messages.at(-1).content;
    const observationCount = (
      observationMessage.match(/CURRENT PAGE OBSERVATION/g) ?? []
    ).length;
    assert.equal(observationCount, 1, "only the latest observation is sent");

    const jsonStart = observationMessage.indexOf("{");
    const noteIndex = observationMessage.indexOf("\nNOTE:", jsonStart);
    const jsonText = observationMessage
      .slice(jsonStart, noteIndex === -1 ? undefined : noteIndex)
      .trim();
    const parsed = JSON.parse(jsonText);

    assert.equal(parsed.totalElements, 1500);
    assert.ok(parsed.truncated);
    assert.ok(parsed.elements.length < 1500);
    assert.equal(parsed.elements[0].index, 0);
    for (let index = 0; index < parsed.elements.length; index++) {
      assert.equal(
        parsed.elements[index].index,
        index,
        "element indices must not be renumbered",
      );
    }
  }
});

test("authorization denial blocks execution and feeds feedback back", async () => {
  const executed = [];
  const authorization = [];
  const requester = makeRequester([
    { type: "click", index: 0 },
    { type: "click", index: 1 },
    { type: "done", message: "approved path" },
  ]);

  const result = await run({
    requester: requester.request,
    execute: async (_page, action) => {
      executed.push(action.index);
    },
    authorizeAction: (request) => {
      authorization.push(request.step);
      if (request.step === 1) {
        return { approved: false, reason: "explicit approval required" };
      }
      return { approved: true };
    },
    limits: { maxDecisionSteps: 5, maxDurationMs: 5000 },
  });

  assert.equal(result.status, "completed");
  assert.deepEqual(authorization, [1, 2]);
  assert.deepEqual(executed, [1], "denied action never reaches the browser");
});

test("sensitive typed text and navigation secrets are not exposed in events", async () => {
  const events = [];
  const requester = makeRequester([
    { type: "type", index: 0, text: "super-secret-value" },
    { type: "navigate", url: "https://user:pass@example.com/path?token=abc" },
    { type: "done", message: "finished" },
  ]);

  const result = await run({
    requester: requester.request,
    onEvent: (event) => events.push(event),
    execute: async () => {},
    limits: { maxDecisionSteps: 5, maxDurationMs: 5000 },
  });

  assert.equal(result.status, "completed");
  const serialized = JSON.stringify(events);
  assert.doesNotMatch(serialized, /super-secret-value/);
  assert.doesNotMatch(serialized, /token=abc/);
  assert.doesNotMatch(serialized, /user:pass/);
  assertNoEventsAfterTerminal(events);
  assertMonotonicSequence(events);
});

test("repeated equivalent actions are blocked and eventually fail", async () => {
  const events = [];
  const requester = makeRequester([{ type: "click", index: 0 }]);
  let executed = 0;

  const result = await run({
    requester: requester.request,
    onEvent: (event) => events.push(event),
    execute: async () => {
      executed++;
    },
    limits: {
      maxDecisionSteps: 10,
      maxDurationMs: 5000,
      repeatedActionThreshold: 2,
      maxRepeatedActionBlocks: 1,
    },
  });

  assert.equal(result.status, "failed");
  assert.equal(result.error.code, "REPEATED_ACTION_LOOP");
  assert.equal(executed, 1, "only the first action is executed");
  assert.ok(
    events.some(
      (event) =>
        event.type === "recoverable_error" &&
        event.error.code === "REPEATED_ACTION_LOOP",
    ),
  );
  assertNoEventsAfterTerminal(events);
});
