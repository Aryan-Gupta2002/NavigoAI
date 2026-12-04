import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

import { chromium } from "playwright";

import { runAgent } from "../dist/index.js";
import {
  buildConversation,
  observationFingerprint,
} from "../dist/context.js";
import {
  ElementTargetRegistry,
  extractDOM,
  resolveValidatedTarget,
} from "@repo/dom";
import {
  BrowserSession,
  captureScreenshot,
  checkUrlAllowed,
  createNetworkPolicy,
  createTestNetworkPolicy,
  executeAction,
  isBlockedAddress,
  isLoopbackAddress,
  waitForCondition,
} from "@repo/browser";
import {
  ActionExecutionError,
  resolveExecutionLimits,
} from "@repo/shared";

const silentLogger = {};

let browser;

before(async () => {
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  await browser?.close();
});

function element(index, overrides = {}) {
  return {
    index,
    tag: "button",
    text: `Button ${index}`,
    accessibleName: `Button ${index}`,
    ...overrides,
  };
}

function observation(overrides = {}) {
  return {
    title: "Test Page",
    url: "https://example.com/",
    elements: [element(0), element(1)],
    pageText: "Example page text",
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
    ...overrides,
  };
}

function makeRequester(responses) {
  const requests = [];
  let index = 0;

  async function requester(req) {
    requests.push(req);
    const response = responses[Math.min(index, responses.length - 1)];
    index++;
    return {
      content: JSON.stringify(response),
      refusal: null,
      finishReason: "stop",
    };
  }

  requester.request = requester;
  requester.requests = requests;
  Object.defineProperty(requester, "calls", {
    get() {
      return index;
    },
  });
  return requester;
}

function done(message = "Finished") {
  return { type: "done", message };
}

function fakePage(overrides = {}) {
  return {
    isClosed: () => false,
    evaluate: async () => true,
    frames: () => [],
    url: () => "https://example.com/",
    ...overrides,
  };
}

async function newPage(options = {}) {
  return browser.newPage({
    viewport: { width: 800, height: 600 },
    ...options,
  });
}

function signal() {
  return new AbortController().signal;
}

test("DOM extraction captures metadata, text, scroll, shadow DOM and frames", async () => {
  const page = await newPage();
  try {
    await page.setContent(`<!doctype html>
      <html>
        <head><title>Engine</title><style>.hidden { display: none; }</style></head>
        <body>
          <main>
            <h1>Welcome</h1>
            <p>Readable text</p>
            <button aria-label="Save">Save</button>
            <input name="email" placeholder="Email" value="a@b.c">
            <select aria-label="Country">
              <option value="us" selected>United States</option>
              <option value="ca">Canada</option>
            </select>
            <a href="https://example.com/docs">Docs</a>
            <input type="checkbox" aria-label="Agree" checked>
            <button disabled>Disabled</button>
            <div id="host"></div>
            <iframe srcdoc="<button>Inside Frame</button><p>Frame Text</p>"></iframe>
            <div style="height: 2000px"></div>
            <script>window.secretScript = "do not expose";</script>
          </main>
        </body>
      </html>`);

    await page.evaluate(() => {
      const host = document.querySelector("#host");
      const root = host.attachShadow({ mode: "open" });
      root.innerHTML = "<button>Shadow Button</button>";
    });
    await page.waitForFunction(
      () =>
        document.querySelector("iframe")?.contentDocument?.readyState ===
        "complete",
    );

    const extracted = await extractDOM(page);
    try {
      assert.equal(extracted.title, "Engine");
      assert.ok(extracted.url?.startsWith("about:blank"));

      const names = extracted.elements.map(
        (candidate) => candidate.accessibleName,
      );
      for (const expected of [
        "Save",
        "Email",
        "Agree",
        "Disabled",
        "Shadow Button",
        "Inside Frame",
      ]) {
        assert.ok(names.includes(expected), `missing ${expected}`);
      }

      const select = extracted.elements.find(
        (candidate) => candidate.tag === "select",
      );
      assert.equal(select.options.length, 2);
      assert.equal(select.options[0].selected, true);

      const checkbox = extracted.elements.find(
        (candidate) => candidate.type === "checkbox",
      );
      assert.equal(checkbox.checked, true);

      assert.match(extracted.pageText, /Welcome/);
      assert.match(extracted.pageText, /Frame Text/);
      assert.doesNotMatch(extracted.pageText, /secretScript/);
      assert.ok(extracted.scroll.documentHeight > extracted.scroll.viewportHeight);
      assert.equal(extracted.scroll.canScrollDown, true);
      assert.equal(extracted.registry.size, extracted.elements.length);

      for (const candidate of extracted.elements) {
        assert.ok(extracted.registry.get(candidate.index));
      }

      const markerCount = await page.evaluate(
        () => document.querySelectorAll("[data-navigo-ref]").length,
      );
      assert.ok(markerCount >= 1);
    } finally {
      await extracted.registry.dispose();
    }
  } finally {
    await page.close();
  }
});

test("DOM extraction preserves original indices when prioritization truncates", async () => {
  const page = await newPage();
  try {
    await page.setContent(
      `<button>First</button><button>Second</button><div contenteditable="true">Important</div>`,
    );
    const extracted = await extractDOM(page, { bounds: { maxElements: 1 } });
    try {
      assert.equal(extracted.elements.length, 1);
      assert.equal(extracted.elements[0].tag, "div");
      assert.equal(extracted.elements[0].index, 2);
      assert.equal(extracted.registry.size, 1);
      assert.ok(extracted.omittedElementCount >= 2);
    } finally {
      await extracted.registry.dispose();
    }
  } finally {
    await page.close();
  }
});

test("stale target validation detects detached and changed elements", async () => {
  const page = await newPage();
  try {
    await page.setContent(`<button id="target">Original</button>`);
    let extracted = await extractDOM(page);
    try {
      await page.evaluate(() => document.querySelector("#target").remove());
      const detached = await resolveValidatedTarget(extracted.registry, 0);
      assert.equal(detached.ok, false);
      assert.equal(detached.code, "STALE_ELEMENT");
    } finally {
      await extracted.registry.dispose();
    }

    await page.setContent(`<button id="target">Original</button>`);
    extracted = await extractDOM(page);
    try {
      await page.evaluate(() => {
        document.querySelector("#target").textContent = "Changed";
      });
      const changed = await resolveValidatedTarget(extracted.registry, 0);
      assert.equal(changed.ok, false);
      assert.equal(changed.code, "STALE_ELEMENT");
    } finally {
      await extracted.registry.dispose();
    }
  } finally {
    await page.close();
  }
});

test("executeAction clicks, types, presses and hovers observed targets", async () => {
  const page = await newPage();
  try {
    await page.setContent(`
      <button id="save">Save</button>
      <input id="name" aria-label="Name">
      <div id="hover" role="button" tabindex="0">Hover target</div>
      <script>
        window.counts = { click: 0, key: 0, hover: 0 };
        document.querySelector("#save").addEventListener("click", () => window.counts.click++);
        document.querySelector("#name").addEventListener("keydown", (event) => {
          if (event.key === "Enter") window.counts.key++;
        });
        document.querySelector("#hover").addEventListener("mouseenter", () => window.counts.hover++);
      </script>`);

    const extracted = await extractDOM(page);
    try {
      const indexOf = (name) =>
        extracted.elements.find((candidate) => candidate.accessibleName === name)
          ?.index;
      const options = {
        targets: extracted.registry,
        settleMs: 50,
        timeoutMs: 5_000,
      };

      await executeAction(
        page,
        { type: "type", index: indexOf("Name"), text: "hello" },
        options,
      );
      await executeAction(
        page,
        { type: "press", index: indexOf("Name"), key: "Enter" },
        options,
      );
      await executeAction(
        page,
        { type: "hover", index: indexOf("Hover target") },
        options,
      );
      await executeAction(
        page,
        { type: "click", index: indexOf("Save") },
        options,
      );

      assert.equal(await page.inputValue("#name"), "hello");
      const counts = await page.evaluate(() => window.counts);
      assert.equal(counts.key, 1);
      assert.equal(counts.hover, 1);
      assert.equal(counts.click, 1);
    } finally {
      await extracted.registry.dispose();
    }
  } finally {
    await page.close();
  }
});

test("executeAction scrolls the page and scrollable elements", async () => {
  const page = await newPage();
  try {
    await page.setContent(`
      <div style="height: 1500px">Tall page</div>
      <div id="box" role="button" tabindex="0"
           style="height: 60px; width: 120px; overflow: auto">
        <div style="height: 600px">Inner content</div>
      </div>`);

    const extracted = await extractDOM(page);
    try {
      const box = extracted.elements.find((candidate) => candidate.tag === "div");
      assert.ok(box);

      await executeAction(
        page,
        { type: "scroll", direction: "down", amount: 300 },
        { targets: extracted.registry, settleMs: 50, timeoutMs: 5_000 },
      );
      assert.ok((await page.evaluate(() => window.scrollY)) > 0);

      await executeAction(
        page,
        { type: "scroll", direction: "down", amount: 200, index: box.index },
        { targets: extracted.registry, settleMs: 50, timeoutMs: 5_000 },
      );
      assert.ok(
        (await page.evaluate(
          () => document.querySelector("#box").scrollTop,
        )) > 0,
      );
    } finally {
      await extracted.registry.dispose();
    }
  } finally {
    await page.close();
  }
});

test("executeAction selects options by value and by label", async () => {
  const page = await newPage();
  try {
    await page.setContent(`
      <select id="country" aria-label="Country">
        <option value="us">United States</option>
        <option value="ca">Canada</option>
      </select>`);

    let extracted = await extractDOM(page);
    try {
      const select = extracted.elements.find(
        (candidate) => candidate.tag === "select",
      );
      await executeAction(
        page,
        { type: "select", index: select.index, value: "ca" },
        { targets: extracted.registry, settleMs: 50, timeoutMs: 5_000 },
      );
      assert.equal(await page.inputValue("#country"), "ca");
    } finally {
      await extracted.registry.dispose();
    }

    extracted = await extractDOM(page);
    try {
      const select = extracted.elements.find(
        (candidate) => candidate.tag === "select",
      );
      await executeAction(
        page,
        { type: "select", index: select.index, label: "United States" },
        { targets: extracted.registry, settleMs: 50, timeoutMs: 5_000 },
      );
      assert.equal(await page.inputValue("#country"), "us");
    } finally {
      await extracted.registry.dispose();
    }
  } finally {
    await page.close();
  }
});

test("waitForCondition supports visible, hidden, text, URL and DOM readiness", async () => {
  const page = await newPage();
  try {
    await page.setContent(`
      <button id="late" aria-label="Late" style="display: none">Late</button>
      <button id="hide" aria-label="Hide">Hide</button>
      <div id="text"></div>`);

    const frame = page.mainFrame();
    const lateHandle = await page.$("#late");
    const registry = new ElementTargetRegistry(page, "manual");
    registry.add({
      index: 0,
      frame,
      frameId: "main",
      handle: lateHandle,
      identity: {
        tag: "button",
        role: "button",
        accessibleName: "Late",
        type: null,
        href: null,
        name: null,
        contentEditable: false,
      },
    });

    try {
      setTimeout(() => {
        void page
          .evaluate(() => {
            document.querySelector("#late").style.display = "block";
          })
          .catch(() => {});
      }, 100);

      const visible = await waitForCondition(
        page,
        { type: "wait_for", condition: "element_visible", index: 0, timeoutMs: 2_000 },
        { registry, signal: signal(), pollIntervalMs: 50 },
      );
      assert.equal(visible.status, "satisfied");
    } finally {
      await registry.dispose();
    }

    const hiddenExtraction = await extractDOM(page);
    try {
      const hide = hiddenExtraction.elements.find(
        (candidate) => candidate.accessibleName === "Hide",
      );
      setTimeout(() => {
        void page
          .evaluate(() => {
            document.querySelector("#hide").style.display = "none";
          })
          .catch(() => {});
      }, 100);

      const hidden = await waitForCondition(
        page,
        { type: "wait_for", condition: "element_hidden", index: hide.index, timeoutMs: 2_000 },
        {
          registry: hiddenExtraction.registry,
          signal: signal(),
          pollIntervalMs: 50,
        },
      );
      assert.equal(hidden.status, "satisfied");
    } finally {
      await hiddenExtraction.registry.dispose();
    }

    await page.evaluate(() => {
      document.querySelector("#text").textContent = "Ready";
      location.hash = "done";
    });

    const text = await waitForCondition(
      page,
      { type: "wait_for", condition: "text_visible", text: "Ready", timeoutMs: 2_000 },
      { signal: signal(), pollIntervalMs: 50 },
    );
    assert.equal(text.status, "satisfied");

    const url = await waitForCondition(
      page,
      { type: "wait_for", condition: "url_contains", url: "done", timeoutMs: 2_000 },
      { signal: signal(), pollIntervalMs: 50 },
    );
    assert.equal(url.status, "satisfied");

    const ready = await waitForCondition(
      page,
      { type: "wait_for", condition: "dom_ready", timeoutMs: 2_000 },
      { signal: signal(), pollIntervalMs: 50 },
    );
    assert.equal(ready.status, "satisfied");
  } finally {
    await page.close();
  }
});

test("waitForCondition times out, aborts and handles a closed page", async () => {
  const page = await newPage();
  try {
    await page.setContent(`<button id="stay" aria-label="Stay">Stay</button>`);
    const extracted = await extractDOM(page);
    try {
      const stay = extracted.elements.find(
        (candidate) => candidate.accessibleName === "Stay",
      );
      const timeout = await waitForCondition(
        page,
        { type: "wait_for", condition: "element_hidden", index: stay.index, timeoutMs: 200 },
        {
          registry: extracted.registry,
          signal: signal(),
          pollIntervalMs: 50,
        },
      );
      assert.equal(timeout.status, "timeout");

      const controller = new AbortController();
      setTimeout(() => controller.abort(), 50);
      const aborted = await waitForCondition(
        page,
        { type: "wait_for", condition: "element_hidden", index: stay.index, timeoutMs: 5_000 },
        {
          registry: extracted.registry,
          signal: controller.signal,
          pollIntervalMs: 50,
        },
      );
      assert.equal(aborted.status, "aborted");

      const missing = await waitForCondition(
        page,
        { type: "wait_for", condition: "element_visible", index: 999, timeoutMs: 200 },
        {
          registry: extracted.registry,
          signal: signal(),
          pollIntervalMs: 50,
        },
      );
      assert.equal(missing.status, "timeout");
    } finally {
      await extracted.registry.dispose();
    }
  } finally {
    await page.close();
  }

  const closed = await newPage();
  await closed.close();
  const closedOutcome = await waitForCondition(
    closed,
    { type: "wait_for", condition: "dom_ready", timeoutMs: 200 },
    { signal: signal(), pollIntervalMs: 50 },
  );
  assert.equal(closedOutcome.status, "browser_closed");
});

test("captureScreenshot returns bounded JPEG metadata and rejects safely", async () => {
  const page = await newPage({ viewport: { width: 320, height: 240 } });
  try {
    await page.setContent(
      `<h1 style="background:#0af;color:white">Screenshot</h1>`,
    );
    const screenshot = await captureScreenshot(page);
    assert.equal(screenshot.metadata.mimeType, "image/jpeg");
    assert.equal(screenshot.metadata.width, 320);
    assert.equal(screenshot.metadata.height, 240);
    assert.ok(screenshot.metadata.byteLength > 0);
    assert.ok(screenshot.bytes instanceof Uint8Array);
    assert.ok(screenshot.metadata.id.length > 0);

    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () => captureScreenshot(page, { signal: controller.signal }),
      (error) =>
        error instanceof ActionExecutionError && error.code === "CANCELLED",
    );
  } finally {
    await page.close();
  }

  const closed = await newPage();
  await closed.close();
  await assert.rejects(
    () => captureScreenshot(closed),
    (error) =>
      error instanceof ActionExecutionError && error.code === "BROWSER_CLOSED",
  );
});

test("network policy blocks private addresses, metadata hosts and unsafe URLs", async () => {
  const defaultPolicy = createNetworkPolicy();

  for (const url of [
    "file:///etc/passwd",
    "javascript:alert(1)",
    "data:text/html,hello",
    "ftp://example.com/file",
    "https://user:password@example.com/",
    "http://localhost/",
    "http://app.localhost/",
    "http://127.0.0.1/",
    "http://127.1.2.3/",
    "http://10.0.0.1/",
    "http://172.16.0.1/",
    "http://192.168.1.1/",
    "http://169.254.169.254/latest/meta-data",
    "http://metadata.google.internal/",
    "http://[::1]/",
    "http://[::ffff:127.0.0.1]/",
    "not a url",
  ]) {
    const result = await checkUrlAllowed(url, defaultPolicy);
    assert.equal(result.allowed, false, `expected ${url} to be blocked`);
  }

  const loopbackPolicy = createNetworkPolicy({ allowLoopback: true });
  for (const url of [
    "http://localhost/",
    "http://127.0.0.1/",
    "http://[::1]/",
  ]) {
    assert.equal((await checkUrlAllowed(url, loopbackPolicy)).allowed, true);
  }

  const allowlisted = createNetworkPolicy({ allowHosts: ["example.com"] });
  assert.equal(
    (await checkUrlAllowed("https://example.com/path", allowlisted)).allowed,
    true,
  );

  assert.equal(isBlockedAddress("10.0.0.1"), true);
  assert.equal(isBlockedAddress("100.64.0.1"), true);
  assert.equal(isBlockedAddress("127.0.0.1"), true);
  assert.equal(isBlockedAddress("169.254.169.254"), true);
  assert.equal(isBlockedAddress("192.168.1.1"), true);
  assert.equal(isBlockedAddress("::1"), true);
  assert.equal(isBlockedAddress("fc00::1"), true);
  assert.equal(isBlockedAddress("fe80::1"), true);
  assert.equal(isBlockedAddress("8.8.8.8"), false);
  assert.equal(isLoopbackAddress("127.0.0.2"), true);
  assert.equal(isLoopbackAddress("::ffff:7f00:1"), true);
  assert.equal(isLoopbackAddress("8.8.8.8"), false);
});

test("network policy allows public hosts only after successful DNS resolution", async () => {
  let lookups = 0;
  const policy = createNetworkPolicy({
    dnsResolver: async (host) => {
      lookups++;
      assert.equal(host, "public-resolution.test");
      return ["93.184.216.34"];
    },
  });

  const first = await checkUrlAllowed(
    "https://public-resolution.test/path",
    policy,
  );
  assert.equal(first.allowed, true);
  assert.equal(lookups, 1);

  const cached = await checkUrlAllowed(
    "https://public-resolution.test/other",
    policy,
  );
  assert.equal(cached.allowed, true);
  assert.equal(lookups, 1);
});

test("network policy fails closed when DNS resolution fails or is empty", async () => {
  const failed = await checkUrlAllowed(
    "https://dns-failure.test/",
    createNetworkPolicy({
      dnsResolver: async () => {
        throw Object.assign(new Error("ENOTFOUND"), {
          code: "ENOTFOUND",
        });
      },
    }),
  );
  assert.deepEqual(failed, { allowed: false, reason: "dns_failed" });

  const empty = await checkUrlAllowed(
    "https://dns-empty.test/",
    createNetworkPolicy({ dnsResolver: async () => [] }),
  );
  assert.deepEqual(empty, { allowed: false, reason: "dns_unresolved" });

  const invalid = await checkUrlAllowed(
    "https://dns-invalid.test/",
    createNetworkPolicy({ dnsResolver: async () => ["not-an-ip"] }),
  );
  assert.deepEqual(invalid, { allowed: false, reason: "dns_unresolved" });
});

test("network policy fails closed when DNS lookup times out", async () => {
  const policy = createNetworkPolicy({
    dnsTimeoutMs: 20,
    dnsResolver: () => new Promise(() => {}),
  });

  const started = Date.now();
  const result = await checkUrlAllowed("https://dns-timeout.test/", policy);
  assert.deepEqual(result, { allowed: false, reason: "dns_timeout" });
  assert.ok(Date.now() - started < 1_000);
});

test("network policy blocks hostnames resolving to prohibited addresses", async () => {
  const policy = createNetworkPolicy({
    dnsResolver: async () => ["93.184.216.34", "10.0.0.5"],
  });

  const result = await checkUrlAllowed(
    "https://mixed-resolution.test/",
    policy,
  );
  assert.deepEqual(result, {
    allowed: false,
    reason: "blocked_resolved_address",
  });
});

test("BrowserSession runs with loopback fixtures, tracks popups and closes idempotently", async () => {
  const server = createServer((_request, response) => {
    response.setHeader("content-type", "text/html");
    response.end("<h1>Local fixture</h1><button>Go</button>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  const session = new BrowserSession({
    headless: true,
    networkPolicy: createTestNetworkPolicy(["127.0.0.1"]),
  });

  try {
    await session.start();
    await session.navigate(`http://127.0.0.1:${port}/`);
    assert.equal(await session.getPage().textContent("h1"), "Local fixture");

    const popupPromise = session.getContext().waitForEvent("page");
    await session.getPage().evaluate(() => {
      window.open("about:blank");
    });
    const popup = await popupPromise;
    assert.ok(session.getPages().includes(popup));
    assert.equal(session.getActivePage(), session.getPage());
  } finally {
    await session.close();
    await session.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("agent wait_for emits condition events without calling the browser executor", async () => {
  const events = [];
  let executions = 0;
  const requester = makeRequester([
    {
      type: "wait_for",
      condition: "dom_ready",
      timeoutMs: 1_000,
      reason: "page ready",
    },
    done(),
  ]);

  const result = await runAgent(fakePage(), "Wait for readiness", {
    logger: silentLogger,
    requester,
    observe: async () => observation(),
    execute: async () => {
      executions++;
    },
    onEvent: (event) => events.push(event),
  });

  assert.equal(result.status, "completed");
  assert.equal(executions, 0);
  assert.equal(requester.calls, 2);

  const started = events.find((event) => event.type === "waiting_started");
  assert.equal(started.condition.condition, "dom_ready");
  assert.equal(started.condition.timeoutMs, 1_000);

  const completed = events.find((event) => event.type === "waiting_completed");
  assert.equal(completed.satisfied, true);
  assert.equal(completed.condition.condition, "dom_ready");
});

test("agent condition timeouts are recoverable and excessive waits are rejected", async () => {
  const events = [];
  const requester = makeRequester([
    {
      type: "wait_for",
      condition: "element_visible",
      index: 0,
      timeoutMs: 200,
    },
    done(),
  ]);

  const result = await runAgent(fakePage(), "Wait for element", {
    logger: silentLogger,
    requester,
    observe: async () => observation(),
    execute: async () => {},
    onEvent: (event) => events.push(event),
  });

  assert.equal(result.status, "completed");
  const timeout = events.find(
    (event) =>
      event.type === "recoverable_error" &&
      event.error.code === "CONDITION_TIMEOUT",
  );
  assert.ok(timeout);

  const excessiveEvents = [];
  const excessiveRequester = makeRequester([
    {
      type: "wait_for",
      condition: "dom_ready",
      timeoutMs: 99_999_999,
    },
    done(),
  ]);
  const excessive = await runAgent(fakePage(), "Wait too long", {
    logger: silentLogger,
    requester: excessiveRequester,
    observe: async () => observation(),
    execute: async () => {},
    onEvent: (event) => excessiveEvents.push(event),
  });

  assert.equal(excessive.status, "completed");
  assert.equal(
    excessiveEvents.some((event) => event.type === "waiting_started"),
    false,
  );
  assert.ok(
    excessiveEvents.some(
      (event) =>
        event.type === "recoverable_error" &&
        event.error.code === "ACTION_INVALID",
    ),
  );
});

test("agent blocks obvious consequential clicks without approval", async () => {
  const events = [];
  let executions = 0;
  const requester = makeRequester([
    { type: "click", index: 0 },
    done(),
  ]);

  const result = await runAgent(fakePage(), "Delete account", {
    logger: silentLogger,
    requester,
    observe: async () =>
      observation({
        elements: [
          element(0, {
            text: "Delete account",
            accessibleName: "Delete account",
          }),
        ],
      }),
    execute: async () => {
      executions++;
    },
    onEvent: (event) => events.push(event),
  });

  assert.equal(result.status, "completed");
  assert.equal(executions, 0);
  assert.ok(
    events.some(
      (event) =>
        event.type === "recoverable_error" &&
        event.error.code === "AUTHORIZATION_DENIED",
    ),
  );
});

test("agent executes consequential clicks when an approval handler allows them", async () => {
  let executions = 0;
  const requester = makeRequester([
    { type: "click", index: 0 },
    done(),
  ]);

  const result = await runAgent(fakePage(), "Delete account", {
    logger: silentLogger,
    requester,
    observe: async () =>
      observation({
        elements: [
          element(0, {
            text: "Delete account",
            accessibleName: "Delete account",
          }),
        ],
      }),
    execute: async () => {
      executions++;
    },
    authorizeAction: async () => ({ approved: true }),
  });

  assert.equal(result.status, "completed");
  assert.equal(executions, 1);
});

test("agent captures screenshots on request, rate limits them and tolerates slow callbacks", async () => {
  const page = await newPage();
  try {
    await page.setContent("<h1>Screenshot target</h1>");

    const shots = [];
    const singleRequester = makeRequester([done()]);
    const single = await runAgent(page, "Take one screenshot", {
      logger: silentLogger,
      requester: singleRequester,
      observe: async () => observation({ pageText: "shot" }),
      execute: async () => {},
      onScreenshot: async (screenshot) => {
        shots.push(screenshot);
      },
      limits: { screenshotMinIntervalMs: 0 },
    });

    assert.equal(single.status, "completed");
    assert.equal(shots.length, 1);
    assert.equal(shots[0].metadata.step, 1);
    assert.ok(shots[0].metadata.byteLength > 0);

    const limitedShots = [];
    const limitedRequester = makeRequester([
      { type: "wait", durationMs: 10 },
      done(),
    ]);
    const limited = await runAgent(page, "Rate limit screenshots", {
      logger: silentLogger,
      requester: limitedRequester,
      observe: async () => observation({ pageText: "shot" }),
      execute: async () => {},
      onScreenshot: async (screenshot) => {
        limitedShots.push(screenshot);
      },
      limits: { screenshotMinIntervalMs: 60_000 },
    });

    assert.equal(limited.status, "completed");
    assert.equal(limitedShots.length, 1);

    let slowCalls = 0;
    const slowRequester = makeRequester([done()]);
    const started = Date.now();
    const slow = await runAgent(page, "Slow screenshot callback", {
      logger: silentLogger,
      requester: slowRequester,
      observe: async () => observation({ pageText: "shot" }),
      execute: async () => {},
      onScreenshot: () => {
        slowCalls++;
        return new Promise(() => {});
      },
      limits: {
        screenshotMinIntervalMs: 0,
        screenshotCallbackTimeoutMs: 20,
      },
    });

    assert.equal(slow.status, "completed");
    assert.equal(slowCalls, 1);
    assert.ok(Date.now() - started < 5_000);
  } finally {
    await page.close();
  }
});

test("context trimming includes page text and scroll and reports visible indices", () => {
  const elements = Array.from({ length: 10 }, (_, index) => element(index));
  const built = buildConversation({
    goal: "Goal",
    systemPrompt: "System",
    observation: observation({
      elements,
      pageText: "P".repeat(500),
    }),
    steps: [],
    limits: resolveExecutionLimits({ maxContextChars: 900 }),
    decisionStep: 1,
  });

  assert.equal(built.observation.totalElements, 10);
  assert.ok(built.observation.includedIndices.length < 10);
  assert.equal(built.observation.truncated, true);

  const observationMessage = built.messages.at(-1).content;
  assert.match(observationMessage, /"pageText"/);
  assert.match(observationMessage, /"scroll"/);
  assert.match(observationMessage, /P{100}/);
});

test("observation fingerprints ignore snapshot metadata but include page text and scroll", () => {
  const base = observation({ snapshotId: "a" });
  const otherSnapshot = observation({ snapshotId: "b" });
  assert.equal(
    observationFingerprint(base),
    observationFingerprint(otherSnapshot),
  );

  assert.notEqual(
    observationFingerprint(base),
    observationFingerprint({
      ...base,
      pageText: "different text",
    }),
  );

  assert.notEqual(
    observationFingerprint(base),
    observationFingerprint({
      ...base,
      scroll: { ...base.scroll, y: 250 },
    }),
  );
});
