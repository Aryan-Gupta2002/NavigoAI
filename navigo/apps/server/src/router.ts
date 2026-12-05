import { initTRPC, TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  createTaskInputSchema,
  listTasksInputSchema,
  resolveApprovalInputSchema,
  taskIdInputSchema,
} from "@repo/shared";
import { TaskManager, TaskManagerError } from "./task-manager.js";

export interface TRPCContext {
  taskManager: TaskManager;
}

const t = initTRPC.context<TRPCContext>().create();

function toTRPCError(error: unknown): never {
  if (error instanceof TaskManagerError) {
    const code = ({
      NOT_FOUND: "NOT_FOUND",
      CONFLICT: "CONFLICT",
      BAD_REQUEST: "BAD_REQUEST",
      UNAVAILABLE: "SERVICE_UNAVAILABLE",
    } as const)[error.code];
    throw new TRPCError({ code, message: error.message });
  }
  throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "The request could not be completed." });
}

export function createAppRouter(taskManager: TaskManager) {
  return t.router({
    health: t.procedure.query(() => ({ status: "ok" as const, timestamp: new Date().toISOString() })),
    task: t.router({
      create: t.procedure.input(createTaskInputSchema).mutation(async ({ input }) => {
        try {
          return await taskManager.createTask(input.goal);
        } catch (error) {
          return toTRPCError(error);
        }
      }),
      get: t.procedure.input(taskIdInputSchema).query(async ({ input }) => {
        try {
          return await taskManager.getTask(input.taskId);
        } catch (error) {
          return toTRPCError(error);
        }
      }),
      list: t.procedure.input(listTasksInputSchema).query(async ({ input }) => {
        try {
          return await taskManager.listTasks(input.offset, input.limit);
        } catch (error) {
          return toTRPCError(error);
        }
      }),
      cancel: t.procedure.input(taskIdInputSchema).mutation(async ({ input }) => {
        try {
          return await taskManager.cancelTask(input.taskId);
        } catch (error) {
          return toTRPCError(error);
        }
      }),
      resolveApproval: t.procedure.input(resolveApprovalInputSchema).mutation(async ({ input }) => {
        try {
          return await taskManager.resolveApproval(input.taskId, input.approvalId, input.approved);
        } catch (error) {
          return toTRPCError(error);
        }
      }),
    }),
  });
}

export type AppRouter = ReturnType<typeof createAppRouter>;
