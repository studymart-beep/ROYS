import { z } from "zod";
import {
  SCHEDULE_RECURRENCES,
  SCHEDULE_STATUSES,
  TASK_STATUSES,
  type ScheduleStatus,
  type TaskService,
  type TaskStore,
} from "./types.js";

const ownerIdSchema = z.string().trim().min(1).max(128);
const uuidSchema = z
  .string()
  .regex(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    "must be a UUID",
  );

const chatIdSchema = z
  .number()
  .int()
  .nonnegative()
  .refine(Number.isSafeInteger, "must be a safe integer");

const createTaskSchema = z.object({
  title: z.string().trim().min(1).max(200),
  objective: z.string().trim().min(1).max(8000),
  priority: z.number().int().min(0).max(100).default(50),
  max_attempts: z.number().int().min(1).max(10).default(3),
  idempotency_key: z
    .string()
    .trim()
    .regex(
      /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/,
      "must be 1-200 characters of letters, digits, dot, underscore, colon or hyphen",
    )
    .optional(),
  next_run_at: z
    .string()
    .datetime({ offset: true })
    .transform((value) => new Date(value).toISOString())
    .optional(),
});

const listTasksSchema = z.object({
  status: z.enum(TASK_STATUSES).optional(),
  limit: z.number().int().min(1).max(50).default(20),
});

const createScheduleSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    objective: z.string().trim().min(1).max(8000),
    recurrence: z.enum(SCHEDULE_RECURRENCES),
    interval_minutes: z.number().int().min(1).max(43200).optional(),
    next_run_at: z
      .string()
      .datetime({ offset: true })
      .transform((value) => new Date(value).toISOString()),
  })
  .refine(
    (value) =>
      value.recurrence === "interval"
        ? value.interval_minutes !== undefined
        : value.interval_minutes === undefined,
    {
      message:
        "interval_minutes is required for interval recurrence and must be omitted otherwise",
    },
  );

const listSchedulesSchema = z.object({
  status: z.enum(SCHEDULE_STATUSES).optional(),
  limit: z.number().int().min(1).max(100).default(50),
});

const updateScheduleStatusSchema = z.enum(["active", "paused", "cancelled"]);

function parseInput<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join(".") || "input"} ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid ${label}: ${issues}`);
  }
  return result.data;
}

function nowIso(): string {
  return new Date().toISOString();
}

export function createTaskService(store: TaskStore): TaskService {
  return {
    async createTask(ownerId, chatId, input) {
      const owner = parseInput(ownerIdSchema, ownerId, "owner id");
      const chat = parseInput(chatIdSchema, chatId, "chat id");
      const parsed = parseInput(createTaskSchema, input, "task input");
      const idempotencyKey = parsed.idempotency_key ?? null;

      if (idempotencyKey !== null) {
        const existing = await store.findTaskByIdempotencyKey(
          owner,
          idempotencyKey,
        );
        if (existing !== null) return { task: existing, created: false };
      }

      try {
        const task = await store.createTask({
          ownerId: owner,
          chatId: chat,
          title: parsed.title,
          objective: parsed.objective,
          priority: parsed.priority,
          maxAttempts: parsed.max_attempts,
          idempotencyKey,
          ...(parsed.next_run_at !== undefined
            ? { nextRunAt: parsed.next_run_at }
            : {}),
        });
        return { task, created: true };
      } catch (error) {
        if (idempotencyKey !== null) {
          const existing = await store.findTaskByIdempotencyKey(
            owner,
            idempotencyKey,
          );
          if (existing !== null) return { task: existing, created: false };
        }
        throw error;
      }
    },

    async listTasks(ownerId, input) {
      const owner = parseInput(ownerIdSchema, ownerId, "owner id");
      const parsed = parseInput(listTasksSchema, input ?? {}, "task query");
      return store.listTasks(owner, {
        ...(parsed.status !== undefined ? { status: parsed.status } : {}),
        limit: parsed.limit,
      });
    },

    async getTask(ownerId, taskId) {
      const owner = parseInput(ownerIdSchema, ownerId, "owner id");
      const id = parseInput(uuidSchema, taskId, "task id");
      const task = await store.getTask(owner, id);
      if (task === null) throw new Error("Task not found");
      const steps = await store.listSteps(owner, id);
      return { task, steps };
    },

    async cancelTask(ownerId, taskId) {
      const owner = parseInput(ownerIdSchema, ownerId, "owner id");
      const id = parseInput(uuidSchema, taskId, "task id");
      const task = await store.getTask(owner, id);
      if (task === null) throw new Error("Task not found");
      if (
        task.status === "completed" ||
        task.status === "failed" ||
        task.status === "cancelled"
      ) {
        throw new Error(`Task is already ${task.status}`);
      }
      const updated = await store.updateTask(owner, id, {
        status: "cancelled",
        error: "Cancelled by owner",
        completedAt: nowIso(),
        leaseOwner: null,
        leaseUntil: null,
      });
      if (updated === null) throw new Error("Task not found");
      const steps = await store.listSteps(owner, id);
      for (const step of steps) {
        if (step.status === "pending" || step.status === "running") {
          await store.updateStep(owner, step.id, {
            status: "skipped",
            completedAt: nowIso(),
          });
        }
      }
      return { task: updated, steps: await store.listSteps(owner, id) };
    },

    async createScheduledJob(ownerId, chatId, input) {
      const owner = parseInput(ownerIdSchema, ownerId, "owner id");
      const chat = parseInput(chatIdSchema, chatId, "chat id");
      const parsed = parseInput(createScheduleSchema, input, "schedule input");
      return store.createScheduledJob({
        ownerId: owner,
        chatId: chat,
        name: parsed.name,
        objective: parsed.objective,
        recurrence: parsed.recurrence,
        intervalMinutes: parsed.interval_minutes ?? null,
        nextRunAt: parsed.next_run_at,
      });
    },

    async listScheduledJobs(ownerId, input) {
      const owner = parseInput(ownerIdSchema, ownerId, "owner id");
      const parsed = parseInput(
        listSchedulesSchema,
        input ?? {},
        "schedule query",
      );
      return store.listScheduledJobs(owner, {
        ...(parsed.status !== undefined ? { status: parsed.status } : {}),
        limit: parsed.limit,
      });
    },

    async updateScheduledJobStatus(ownerId, jobId, status) {
      const owner = parseInput(ownerIdSchema, ownerId, "owner id");
      const id = parseInput(uuidSchema, jobId, "schedule id");
      const nextStatus = parseInput(
        updateScheduleStatusSchema,
        status,
        "schedule status",
      );
      const job = await store.getScheduledJob(owner, id);
      if (job === null) throw new Error("Scheduled job not found");
      if (job.status === "completed") {
        throw new Error("Completed scheduled jobs cannot be changed");
      }
      if (job.status === "cancelled") {
        throw new Error("Cancelled scheduled jobs cannot be changed");
      }
      if (job.status === nextStatus) return job;
      const patch: { status: ScheduleStatus } = { status: nextStatus };
      const updated = await store.updateScheduledJob(owner, id, patch);
      if (updated === null) throw new Error("Scheduled job not found");
      return updated;
    },
  };
}
