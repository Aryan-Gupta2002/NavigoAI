import { createServer, type Server } from "node:http";
import { pathToFileURL } from "node:url";
import { loadServerConfig } from "./config.js";
import { createServerApp } from "./app.js";
import { InMemoryTaskRepository } from "./memory-repository.js";
import { TaskManager } from "./task-manager.js";
import type { ServerConfig, ServerDependencies } from "./types.js";

export interface RunningServer {
  httpServer: Server;
  taskManager: TaskManager;
  close(): Promise<void>;
}

export async function startServer(
  config: ServerConfig = loadServerConfig(),
  dependencies: ServerDependencies = {},
): Promise<RunningServer> {
  const repository = dependencies.repository ?? new InMemoryTaskRepository();
  const taskManager = dependencies.taskManager ?? new TaskManager({
    repository,
    config,
    ...(dependencies.createSession ? { createSession: dependencies.createSession } : {}),
    ...(dependencies.runAgent ? { runAgent: dependencies.runAgent } : {}),
  });
  await taskManager.initialize();
  const app = createServerApp({ taskManager, config });
  const httpServer = createServer(app);

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(config.port, config.host, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });

  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closing) return closing;
    closing = (async () => {
      await taskManager.shutdown();
      await new Promise<void>((resolve) => {
        if (!httpServer.listening) return resolve();
        httpServer.close(() => resolve());
        httpServer.closeAllConnections();
      });
    })();
    return closing;
  };
  return { httpServer, taskManager, close };
}

const invokedPath = process.argv[1];
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  const config = loadServerConfig();
  void startServer(config).then((server) => {
    console.log(`NavigoAI backend listening on http://${config.host}:${config.port}`);
    let shuttingDown = false;
    const shutdown = (): void => {
      if (shuttingDown) return;
      shuttingDown = true;
      const timeout = setTimeout(() => process.exit(1), 20_000);
      timeout.unref();
      void server.close().finally(() => {
        clearTimeout(timeout);
        process.exit(0);
      });
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  }).catch((error: unknown) => {
    console.error("NavigoAI backend failed to start.", error instanceof Error ? error.message : "Unknown error");
    process.exitCode = 1;
  });
}
