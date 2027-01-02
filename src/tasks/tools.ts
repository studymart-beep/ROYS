import { z } from "zod";
import type { ToolContext, ToolDefinition } from "../ai/tools.js";
import { SCHEDULE_STATUSES, TASK_STATUSES, type TaskService } from "./types.js";
import { serializeTask, serializeTaskWithSteps } from "./runner.js";

const uuidSchema = z
  .string()
  .regex(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    "must be a UUID",
  );

function requireSource(context: ToolContext): {
  ownerId: string;
  chatId: number;
} {
  const ownerId = context.source?.ownerId;
  const chatId = context.source?.chatId;
  if (typeof ownerId !== "string" || ownerId.length === 0) {
    throw new Error("Task tools require an authenticated owner context");
  }
  if (typeof chatId !== "number" || !Number.isSafeInteger(chatId)) {
    throw new Error("Task tools require the owner's Telegram chat context");
  }
  return { ownerId, chatId };
}

function serializeSchedule(
  job: Awaited<ReturnType<TaskService["createScheduledJob"]>>,
): Record<string, unknown> {
  return {
    id: job.id,
    name: job.name,
    objective: job.objective,
    recurrence: job.recurrence,
    intervalMinutes: job.intervalMinutes,
    nextRunAt: job.nextRunAt,
    status: job.status,
    lastRunAt: job.lastRunAt,
    lastTaskId: job.lastTaskId,
    createdAt: job.createdAt,
  };
}

/**
 * Owner-facing autonomous task tools.
 *
 * Tasks execute asynchronously in a background worker. Creating a task never
 * performs external side effects itself; it only queues work whose tools are
 * the same safe business tools (no external sends/purchases/ad-account
 * actions exist).
 */
export function createTaskTools(tasks: TaskService): ToolDefinition[] {
  const createTaskParameters = z.object({
    title: z.string().trim().min(1).max(200),
    objective: z.string().trim().min(1).max(8000),
    priority: z.number().int().min(0).max(100).default(50),
    max_attempts: z.number().int().min(1).max(10).default(3),
    idempotency_key: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/)
      .optional(),
    next_run_at: z.string().trim().datetime({ offset: true }).optional(),
  });

  const createTaskTool: ToolDefinition<z.output<typeof createTaskParameters>> =
    {
      name: "create_task",
      description:
        "Queue a persistent background task for the owner. The worker plans concrete steps, executes them with real tools, verifies the outcome and reports progress/completion in Telegram. Use only when the owner explicitly asks for ongoing/background work or a multi-step objective; confirm scope when the request is vague. Never include unapproved external sends, purchases or ad-account actions in the objective.",
      parameters: createTaskParameters,
      execute: async (input, context) => {
        const { ownerId, chatId } = requireSource(context);
        const result = await tasks.createTask(ownerId, chatId, {
          title: input.title,
          objective: input.objective,
          priority: input.priority,
          max_attempts: input.max_attempts,
          ...(input.idempotency_key !== undefined
            ? { idempotency_key: input.idempotency_key }
            : {}),
          ...(input.next_run_at !== undefined
            ? { next_run_at: input.next_run_at }
            : {}),
        });
        return JSON.stringify({
          created: result.created,
          task: serializeTask(result.task),
        });
      },
    };

  const listTasksParameters = z.object({
    status: z.enum(TASK_STATUSES).optional(),
    limit: z.number().int().min(1).max(50).default(20),
  });

  const listTasksTool: ToolDefinition<z.output<typeof listTasksParameters>> = {
    name: "list_tasks",
    description:
      "List the owner's background tasks, newest first, optionally filtered by status.",
    parameters: listTasksParameters,
    execute: async (input, context) => {
      const { ownerId } = requireSource(context);
      const list = await tasks.listTasks(ownerId, {
        ...(input.status !== undefined ? { status: input.status } : {}),
        limit: input.limit,
      });
      return JSON.stringify({
        count: list.length,
        tasks: list.map(serializeTask),
      });
    },
  };

  const taskIdParameters = z.object({ task_id: uuidSchema });

  const getTaskTool: ToolDefinition<z.output<typeof taskIdParameters>> = {
    name: "get_task",
    description:
      "Get one background task by UUID including its plan, step execution records and final result/error.",
    parameters: taskIdParameters,
    execute: async (input, context) => {
      const { ownerId } = requireSource(context);
      const detail = await tasks.getTask(ownerId, input.task_id);
      return JSON.stringify(serializeTaskWithSteps(detail));
    },
  };

  const cancelTaskTool: ToolDefinition<z.output<typeof taskIdParameters>> = {
    name: "cancel_task",
    description:
      "Cancel a queued or running background task by UUID. Pending steps are skipped. Cancellation is a safe, owner-directed operation; only use it on explicit owner request.",
    parameters: taskIdParameters,
    execute: async (input, context) => {
      const { ownerId } = requireSource(context);
      const detail = await tasks.cancelTask(ownerId, input.task_id);
      return JSON.stringify(serializeTaskWithSteps(detail));
    },
  };

  const scheduleParameters = z.object({
    name: z.string().trim().min(1).max(200),
    objective: z.string().trim().min(1).max(8000),
    recurrence: z.enum(["once", "interval", "daily", "weekly"]),
    interval_minutes: z.number().int().min(1).max(43200).optional(),
    next_run_at: z.string().trim().datetime({ offset: true }),
  });

  const scheduleTaskTool: ToolDefinition<z.output<typeof scheduleParameters>> =
    {
      name: "schedule_task",
      description:
        "Schedule a recurring or one-time background task. Provide interval_minutes only for recurrence 'interval'. At each due time a persistent task is queued automatically. Use only when the owner asks for a recurring/automated/scheduled business activity; never schedule external communications without explicit approval.",
      parameters: scheduleParameters,
      execute: async (input, context) => {
        const { ownerId, chatId } = requireSource(context);
        const job = await tasks.createScheduledJob(ownerId, chatId, {
          name: input.name,
          objective: input.objective,
          recurrence: input.recurrence,
          ...(input.interval_minutes !== undefined
            ? { interval_minutes: input.interval_minutes }
            : {}),
          next_run_at: input.next_run_at,
        });
        return JSON.stringify({ schedule: serializeSchedule(job) });
      },
    };

  const listSchedulesParameters = z.object({
    status: z.enum(SCHEDULE_STATUSES).optional(),
    limit: z.number().int().min(1).max(100).default(50),
  });

  const listScheduledJobsTool: ToolDefinition<
    z.output<typeof listSchedulesParameters>
  > = {
    name: "list_scheduled_jobs",
    description:
      "List the owner's scheduled jobs with recurrence, next run time and status.",
    parameters: listSchedulesParameters,
    execute: async (input, context) => {
      const { ownerId } = requireSource(context);
      const jobs = await tasks.listScheduledJobs(ownerId, {
        ...(input.status !== undefined ? { status: input.status } : {}),
        limit: input.limit,
      });
      return JSON.stringify({
        count: jobs.length,
        schedules: jobs.map(serializeSchedule),
      });
    },
  };

  const updateScheduleParameters = z.object({
    schedule_id: uuidSchema,
    status: z.enum(["active", "paused", "cancelled"]),
  });

  const updateScheduledJobStatusTool: ToolDefinition<
    z.output<typeof updateScheduleParameters>
  > = {
    name: "update_scheduled_job_status",
    description:
      "Pause, resume (active) or cancel a scheduled job by UUID on explicit owner request.",
    parameters: updateScheduleParameters,
    execute: async (input, context) => {
      const { ownerId } = requireSource(context);
      const job = await tasks.updateScheduledJobStatus(
        ownerId,
        input.schedule_id,
        input.status,
      );
      return JSON.stringify({ schedule: serializeSchedule(job) });
    },
  };

  return [
    createTaskTool,
    listTasksTool,
    getTaskTool,
    cancelTaskTool,
    scheduleTaskTool,
    listScheduledJobsTool,
    updateScheduledJobStatusTool,
  ];
}
