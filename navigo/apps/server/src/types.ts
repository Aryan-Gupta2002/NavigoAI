import type { Page } from "playwright";
import type { AgentOptions, AgentResult } from "@repo/agent";
import type { PublicTaskRecord, TaskStatus } from "@repo/shared";
import type { TaskRepository } from "./repository.js";

export interface ServerConfig {
  host: string;
  port: number;
  allowedOrigins: string[];
  browserHeadless: boolean;
  approvalTimeoutMs: number;
  screenshotDirectory: string;
  requestBodyLimit: string;
}

export interface BrowserSessionOwner {
  start(): Promise<void>;
  getPage(): Page;
  close(): Promise<void>;
}

export type AgentRunner = (
  page: Page,
  goal: string,
  options?: AgentOptions,
) => Promise<AgentResult>;

export interface TaskManagerOptions {
  repository: TaskRepository;
  config: ServerConfig;
  createSession?: () => BrowserSessionOwner;
  runAgent?: AgentRunner;
  now?: () => Date;
}

export interface ServerDependencies {
  taskManager?: import("./task-manager.js").TaskManager;
  screenshotStore?: import("./screenshot-store.js").ScreenshotStore;
  config?: ServerConfig;
  repository?: TaskRepository;
  createSession?: () => BrowserSessionOwner;
  runAgent?: AgentRunner;
}

export type TerminalTaskStatus = Extract<TaskStatus, "completed" | "failed" | "cancelled">;
export type PublicTask = PublicTaskRecord;
