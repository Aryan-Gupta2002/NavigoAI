import { randomUUID } from "node:crypto";
import { mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AgentScreenshot, ScreenshotReference } from "@repo/shared";
import type { TaskRepository } from "./repository.js";

const MAX_PER_TASK = 20;
const MAX_PER_FILE = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 100 * 1024 * 1024;
const ARTIFACT_NAME = /^[0-9a-f-]{36}-[0-9a-f-]{36}\.jpg$/i;

export class ScreenshotStore {
  private writing = false;
  private initialized = false;

  constructor(
    private readonly directory: string,
    private readonly repository: TaskRepository,
    private readonly onAvailable: (reference: ScreenshotReference) => Promise<void>,
  ) {}

  async initialize(): Promise<void> {
    if (this.initialized) return;
    await mkdir(this.directory, { recursive: true });
    const records = await this.repository.listScreenshots();
    const known = new Set(records.map((record) => record.fileName));
    for (const entry of await readdir(this.directory, { withFileTypes: true })) {
      if (!entry.isFile() || !ARTIFACT_NAME.test(entry.name)) continue;
      if (!known.has(entry.name)) await unlink(path.join(this.directory, entry.name)).catch(() => {});
    }
    await this.pruneMissingTasks();
    this.initialized = true;
  }

  async accept(taskId: string, screenshot: AgentScreenshot): Promise<void> {
    if (this.writing || screenshot.metadata.mimeType !== "image/jpeg") return;
    if (screenshot.bytes.byteLength === 0 || screenshot.bytes.byteLength > MAX_PER_FILE) return;
    this.writing = true;
    try {
      await this.initialize();
      const screenshotId = randomUUID();
      const fileName = `${taskId}-${screenshotId}.jpg`;
      const fullPath = this.resolveKnownName(fileName);
      const records = (await this.repository.listScreenshots()).sort((a, b) =>
        a.reference.capturedAt.localeCompare(b.reference.capturedAt),
      );
      const currentTask = records.filter((record) => record.reference.taskId === taskId);
      let usedBytes = records.reduce((sum, record) => sum + record.reference.byteLength, 0);
      const evict = async (record: (typeof records)[number]): Promise<void> => {
        await unlink(this.resolveKnownName(record.fileName)).catch(() => {});
        await this.repository.deleteScreenshot(record.reference.taskId, record.reference.screenshotId);
        usedBytes -= record.reference.byteLength;
        const recordIndex = records.indexOf(record);
        if (recordIndex >= 0) records.splice(recordIndex, 1);
        const taskIndex = currentTask.indexOf(record);
        if (taskIndex >= 0) currentTask.splice(taskIndex, 1);
      };

      while (currentTask.length >= MAX_PER_TASK) {
        const oldest = currentTask[0];
        if (oldest) await evict(oldest);
      }
      while (usedBytes + screenshot.bytes.byteLength > MAX_TOTAL_BYTES && records.length > 0) {
        const oldest = records.shift();
        if (oldest) {
          await evict(oldest);
        }
      }
      if (usedBytes + screenshot.bytes.byteLength > MAX_TOTAL_BYTES) return;

      await writeFile(fullPath, screenshot.bytes, { flag: "wx" });
      const reference: ScreenshotReference = {
        taskId,
        screenshotId,
        capturedAt: screenshot.metadata.capturedAt,
        mimeType: "image/jpeg",
        byteLength: screenshot.bytes.byteLength,
        ...(screenshot.metadata.width !== undefined ? { width: screenshot.metadata.width } : {}),
        ...(screenshot.metadata.height !== undefined ? { height: screenshot.metadata.height } : {}),
        retrievalUrl: `/api/tasks/${taskId}/screenshots/${screenshotId}`,
      };
      try {
        await this.repository.putScreenshot({ reference, fileName });
      } catch (error) {
        await unlink(fullPath).catch(() => {});
        throw error;
      }
      await this.onAvailable(reference);
    } finally {
      this.writing = false;
    }
  }

  async get(taskId: string, screenshotId: string): Promise<{
    reference: ScreenshotReference;
    bytes: Buffer;
  } | null> {
    await this.initialize();
    const stored = await this.repository.getScreenshot(taskId, screenshotId);
    if (!stored) return null;
    try {
      const fullPath = this.resolveKnownName(stored.fileName);
      const info = await stat(fullPath);
      if (!info.isFile() || info.size !== stored.reference.byteLength) return null;
      const { readFile } = await import("node:fs/promises");
      return { reference: stored.reference, bytes: await readFile(fullPath) };
    } catch {
      return null;
    }
  }

  async removeTaskArtifacts(taskId: string): Promise<void> {
    for (const stored of await this.repository.listScreenshots()) {
      if (stored.reference.taskId !== taskId) continue;
      await unlink(this.resolveKnownName(stored.fileName)).catch(() => {});
      await this.repository.deleteScreenshot(taskId, stored.reference.screenshotId);
    }
  }

  async pruneMissingTasks(): Promise<void> {
    for (const stored of await this.repository.listScreenshots()) {
      if (await this.repository.getTask(stored.reference.taskId)) continue;
      await unlink(this.resolveKnownName(stored.fileName)).catch(() => {});
      await this.repository.deleteScreenshot(stored.reference.taskId, stored.reference.screenshotId);
    }
  }

  private resolveKnownName(fileName: string): string {
    if (!ARTIFACT_NAME.test(fileName)) throw new Error("Invalid managed artifact name");
    const resolved = path.resolve(this.directory, fileName);
    if (path.dirname(resolved) !== path.resolve(this.directory)) {
      throw new Error("Artifact path escaped storage directory");
    }
    return resolved;
  }
}
