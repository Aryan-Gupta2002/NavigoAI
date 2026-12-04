import { BrowserSession } from "@repo/browser";
import type { AgentEvent, AgentResult } from "@repo/shared";
import { runAgent } from "./run-agent.js";
import type { AgentLogger } from "./run-agent.js";

function printEvent(event: AgentEvent): void {
  switch (event.type) {
    case "execution_started":
      console.log(`Goal: ${event.goal}`);
      console.log(
        `Limits: ${event.maxDecisionSteps} decisions / ${Math.round(
          event.maxDurationMs / 1000,
        )}s`,
      );
      break;
    case "observation":
      console.log(
        `Observed "${event.title}" (${event.elementCount} elements${
          event.truncated ? ", trimmed" : ""
        })`,
      );
      break;
    case "decision_requested":
      console.log(
        `Step ${event.step}: requesting decision (${event.messageCount} messages, ~${event.payloadChars} chars)`,
      );
      break;
    case "decision_received": {
      const action = event.action;
      const detail =
        action.type === "click" || action.type === "type" || action.type === "press"
          ? ` #${action.index}`
          : action.type === "navigate"
            ? ` ${action.url}`
            : action.type === "wait"
              ? ` ${action.durationMs}ms${action.reason ? ` (${action.reason})` : ""}`
              : action.type === "done"
                ? ` "${action.message}"`
                : "";
      console.log(
        `Step ${event.step}: decision ${action.type}${detail} (${event.durationMs}ms, ${event.attempts} attempt(s))`,
      );
      break;
    }
    case "action_started":
      console.log(`Step ${event.step}: executing ${event.action.type}...`);
      break;
    case "action_succeeded":
      console.log(`Step ${event.step}: action succeeded (${event.durationMs}ms)`);
      break;
    case "action_failed":
      console.log(
        `Step ${event.step}: action failed: ${event.error.message}`,
      );
      break;
    case "waiting_started":
      console.log(
        `Step ${event.step}: waiting ${event.durationMs}ms${
          event.reason ? ` - ${event.reason}` : ""
        } (no LLM requests during wait)`,
      );
      break;
    case "waiting_completed":
      console.log(`Step ${event.step}: wait completed (${event.durationMs}ms)`);
      break;
    case "recoverable_error":
      console.log(
        `Step ${event.step}: recoverable error [${event.error.code}]: ${event.error.message}`,
      );
      break;
    case "execution_completed":
      break;
    case "execution_failed":
      console.log(
        `Execution failed [${event.status}/${event.error.code}]: ${event.error.message}`,
      );
      break;
    case "execution_cancelled":
      console.log("Execution cancelled.");
      break;
  }
}

function printResult(result: AgentResult): void {
  console.log("\n=== Result ===");
  console.log(`Status: ${result.status}`);
  console.log(`Message: ${result.message}`);
  console.log(
    `Decision steps: ${result.decisionSteps} | Wait time: ${Math.round(
      result.waitingMs,
    )}ms | Duration: ${Math.round(result.durationMs)}ms`,
  );
  console.log(
    `Completion reported by model: ${result.completion.reportedByModel} | Independently verified: ${result.completion.verified}`,
  );
  if (result.lastObservation) {
    console.log(
      `Last page: "${result.lastObservation.title}" (${result.lastObservation.elementCount} elements)`,
    );
  }
  if (result.error) {
    console.log(`Error: ${result.error.code} - ${result.error.message}`);
  }
}

const cliLogger: AgentLogger = {
  debug(message, meta) {
    if (meta) {
      console.log(`[debug] ${message}`, meta);
    } else {
      console.log(`[debug] ${message}`);
    }
  },
  warn(message, meta) {
    if (meta) {
      console.error(`[warn] ${message}`, meta);
    } else {
      console.error(`[warn] ${message}`);
    }
  },
  error(message, meta) {
    if (meta) {
      console.error(`[error] ${message}`, meta);
    } else {
      console.error(`[error] ${message}`);
    }
  },
};

async function main(): Promise<void> {
  const goal = process.argv.slice(2).join(" ").trim();

  if (goal === "") {
    console.error('Usage: npm run agent -- "<goal>"');
    process.exitCode = 1;
    return;
  }

  const session = new BrowserSession();
  const controller = new AbortController();
  let interrupted = false;

  const onSigint = (): void => {
    if (interrupted) {
      process.exit(130);
    }
    interrupted = true;
    console.error("\nCancellation requested (Ctrl+C again to force exit)...");
    controller.abort();
  };

  process.on("SIGINT", onSigint);

  try {
    await session.start();
    const page = session.getPage();

    const result = await runAgent(page, goal, {
      signal: controller.signal,
      onEvent: printEvent,
      logger: cliLogger,
    });

    printResult(result);

    if (result.status === "cancelled") {
      process.exitCode = 130;
    } else if (result.status !== "completed") {
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(
      "Agent failed:",
      error instanceof Error ? error.message : String(error),
    );
    process.exitCode = 1;
  } finally {
    process.off("SIGINT", onSigint);

    try {
      await session.close();
    } catch (error) {
      console.error(
        "Failed to close browser session:",
        error instanceof Error ? error.message : String(error),
      );
      process.exitCode = 1;
    }
  }
}

main().catch((error) => {
  console.error(
    "Agent failed:",
    error instanceof Error ? error.message : String(error),
  );
  process.exit(1);
});
