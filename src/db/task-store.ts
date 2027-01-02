import type { RoysDatabase } from "./client.js";
import { DatabaseError, throwIfDatabaseError } from "./errors.js";
import { withDatabaseRetry, type RetryConfig } from "./retry.js";
import {
  SCHEDULE_RECURRENCES,
  SCHEDULE_STATUSES,
  TASK_STATUSES,
  TASK_STEP_STATUSES,
  type ClaimedTaskPatch,
  type CreateScheduledJobRecord,
  type CreateTaskRecord,
  type ScheduledJobPatch,
  type ScheduledJobRecord,
  type TaskPatch,
  type TaskPlanStep,
  type TaskRecord,
  type TaskStatus,
  type TaskStepPatch,
  type TaskStepRecord,
  type TaskStore,
} from "../tasks/types.js";

export interface SupabaseTaskStoreOptions {
  db: RoysDatabase;
  retry?: RetryConfig;
}

const TASK_COLUMNS = [
  "id",
  "owner_id",
  "chat_id",
  "title",
  "objective",
  "status",
  "priority",
  "progress",
  "plan",
  "result",
  "error",
  "idempotency_key",
  "attempts",
  "max_attempts",
  "next_run_at",
  "lease_owner",
  "lease_until",
  "started_at",
  "completed_at",
  "created_at",
  "updated_at",
].join(", ");

const STEP_COLUMNS = [
  "id",
  "task_id",
  "owner_id",
  "step_index",
  "title",
  "instruction",
  "status",
  "attempts",
  "output",
  "error",
  "started_at",
  "completed_at",
  "created_at",
  "updated_at",
].join(", ");

const SCHEDULE_COLUMNS = [
  "id",
  "owner_id",
  "chat_id",
  "name",
  "objective",
  "recurrence",
  "interval_minutes",
  "next_run_at",
  "status",
  "last_run_at",
  "last_task_id",
  "created_at",
  "updated_at",
].join(", ");

function schemaError(operation: string): DatabaseError {
  return new DatabaseError("schema", { operation, attempts: 1 });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, operation: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw schemaError(operation);
  }
  return value;
}

function nullableString(value: unknown, operation: string): string | null {
  if (value === null) return null;
  if (typeof value !== "string") throw schemaError(operation);
  return value;
}

function requireInteger(
  value: unknown,
  operation: string,
  min: number,
  max: number,
): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    throw schemaError(operation);
  }
  return value;
}

function nullableInteger(
  value: unknown,
  operation: string,
  min: number,
  max: number,
): number | null {
  if (value === null) return null;
  return requireInteger(value, operation, min, max);
}

function parseChatId(value: unknown, operation: string): number {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return value;
  }
  if (
    typeof value === "string" &&
    /^\d+$/.test(value) &&
    Number.isSafeInteger(Number(value))
  ) {
    return Number(value);
  }
  throw schemaError(operation);
}

function parsePlan(value: unknown, operation: string): TaskPlanStep[] {
  if (!Array.isArray(value)) throw schemaError(operation);
  return value.map((item) => {
    if (!isRecord(item)) throw schemaError(operation);
    return {
      title: requireString(item.title, operation),
      instruction: requireString(item.instruction, operation),
    };
  });
}

function parseTask(
  value: unknown,
  operation: string,
  expectedOwnerId: string,
): TaskRecord {
  if (!isRecord(value)) throw schemaError(operation);
  const ownerId = requireString(value.owner_id, operation);
  if (ownerId !== expectedOwnerId) throw schemaError(operation);
  const status = requireString(value.status, operation);
  if (!(TASK_STATUSES as readonly string[]).includes(status)) {
    throw schemaError(operation);
  }
  return {
    id: requireString(value.id, operation),
    ownerId,
    chatId: parseChatId(value.chat_id, operation),
    title: requireString(value.title, operation),
    objective: requireString(value.objective, operation),
    status: status as TaskStatus,
    priority: requireInteger(value.priority, operation, 0, 100),
    progress: requireInteger(value.progress, operation, 0, 100),
    plan: parsePlan(value.plan, operation),
    result: nullableString(value.result, operation),
    error: nullableString(value.error, operation),
    idempotencyKey: nullableString(value.idempotency_key, operation),
    attempts: requireInteger(value.attempts, operation, 0, 1_000_000),
    maxAttempts: requireInteger(value.max_attempts, operation, 1, 10),
    nextRunAt: requireString(value.next_run_at, operation),
    leaseOwner: nullableString(value.lease_owner, operation),
    leaseUntil: nullableString(value.lease_until, operation),
    startedAt: nullableString(value.started_at, operation),
    completedAt: nullableString(value.completed_at, operation),
    createdAt: requireString(value.created_at, operation),
    updatedAt: requireString(value.updated_at, operation),
  };
}

function parseStep(
  value: unknown,
  operation: string,
  expectedOwnerId: string,
): TaskStepRecord {
  if (!isRecord(value)) throw schemaError(operation);
  const ownerId = requireString(value.owner_id, operation);
  if (ownerId !== expectedOwnerId) throw schemaError(operation);
  const status = requireString(value.status, operation);
  if (!(TASK_STEP_STATUSES as readonly string[]).includes(status)) {
    throw schemaError(operation);
  }
  return {
    id: requireString(value.id, operation),
    taskId: requireString(value.task_id, operation),
    ownerId,
    stepIndex: requireInteger(value.step_index, operation, 0, 1_000_000),
    title: requireString(value.title, operation),
    instruction: requireString(value.instruction, operation),
    status: status as TaskStepRecord["status"],
    attempts: requireInteger(value.attempts, operation, 0, 1_000_000),
    output: nullableString(value.output, operation),
    error: nullableString(value.error, operation),
    startedAt: nullableString(value.started_at, operation),
    completedAt: nullableString(value.completed_at, operation),
    createdAt: requireString(value.created_at, operation),
    updatedAt: requireString(value.updated_at, operation),
  };
}

function parseSchedule(
  value: unknown,
  operation: string,
  expectedOwnerId: string,
): ScheduledJobRecord {
  if (!isRecord(value)) throw schemaError(operation);
  const ownerId = requireString(value.owner_id, operation);
  if (ownerId !== expectedOwnerId) throw schemaError(operation);
  const recurrence = requireString(value.recurrence, operation);
  if (!(SCHEDULE_RECURRENCES as readonly string[]).includes(recurrence)) {
    throw schemaError(operation);
  }
  const status = requireString(value.status, operation);
  if (!(SCHEDULE_STATUSES as readonly string[]).includes(status)) {
    throw schemaError(operation);
  }
  return {
    id: requireString(value.id, operation),
    ownerId,
    chatId: parseChatId(value.chat_id, operation),
    name: requireString(value.name, operation),
    objective: requireString(value.objective, operation),
    recurrence: recurrence as ScheduledJobRecord["recurrence"],
    intervalMinutes: nullableInteger(
      value.interval_minutes,
      operation,
      1,
      43200,
    ),
    nextRunAt: requireString(value.next_run_at, operation),
    status: status as ScheduledJobRecord["status"],
    lastRunAt: nullableString(value.last_run_at, operation),
    lastTaskId: nullableString(value.last_task_id, operation),
    createdAt: requireString(value.created_at, operation),
    updatedAt: requireString(value.updated_at, operation),
  };
}

function nullableRowPayload(value: unknown): unknown {
  if (Array.isArray(value)) return value.length === 0 ? null : value[0];
  return value ?? null;
}

function toTaskRow(input: CreateTaskRecord): Record<string, unknown> {
  const row: Record<string, unknown> = {
    owner_id: input.ownerId,
    chat_id: input.chatId,
    title: input.title,
    objective: input.objective,
    priority: input.priority,
    max_attempts: input.maxAttempts,
    idempotency_key: input.idempotencyKey,
  };
  if (input.nextRunAt != null) row.next_run_at = input.nextRunAt;
  return row;
}

function toTaskPatchRow(
  patch: TaskPatch | ClaimedTaskPatch,
): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  if (patch.status !== undefined) row.status = patch.status;
  if (patch.progress !== undefined) row.progress = patch.progress;
  if (patch.plan !== undefined) row.plan = patch.plan;
  if (patch.result !== undefined) row.result = patch.result;
  if (patch.error !== undefined) row.error = patch.error;
  if (patch.nextRunAt !== undefined) row.next_run_at = patch.nextRunAt;
  if (patch.completedAt !== undefined) row.completed_at = patch.completedAt;
  if ("title" in patch && patch.title !== undefined) row.title = patch.title;
  if ("objective" in patch && patch.objective !== undefined) {
    row.objective = patch.objective;
  }
  if ("priority" in patch && patch.priority !== undefined) {
    row.priority = patch.priority;
  }
  if ("idempotencyKey" in patch && patch.idempotencyKey !== undefined) {
    row.idempotency_key = patch.idempotencyKey;
  }
  if ("leaseOwner" in patch && patch.leaseOwner !== undefined) {
    row.lease_owner = patch.leaseOwner;
  }
  if ("leaseUntil" in patch && patch.leaseUntil !== undefined) {
    row.lease_until = patch.leaseUntil;
  }
  if ("startedAt" in patch && patch.startedAt !== undefined) {
    row.started_at = patch.startedAt;
  }
  return row;
}

function toStepPatchRow(patch: TaskStepPatch): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  if (patch.status !== undefined) row.status = patch.status;
  if (patch.attempts !== undefined) row.attempts = patch.attempts;
  if (patch.output !== undefined) row.output = patch.output;
  if (patch.error !== undefined) row.error = patch.error;
  if (patch.startedAt !== undefined) row.started_at = patch.startedAt;
  if (patch.completedAt !== undefined) row.completed_at = patch.completedAt;
  return row;
}

function toSchedulePatchRow(patch: ScheduledJobPatch): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  if (patch.name !== undefined) row.name = patch.name;
  if (patch.objective !== undefined) row.objective = patch.objective;
  if (patch.recurrence !== undefined) row.recurrence = patch.recurrence;
  if (patch.intervalMinutes !== undefined) {
    row.interval_minutes = patch.intervalMinutes;
  }
  if (patch.nextRunAt !== undefined) row.next_run_at = patch.nextRunAt;
  if (patch.status !== undefined) row.status = patch.status;
  if (patch.lastRunAt !== undefined) row.last_run_at = patch.lastRunAt;
  if (patch.lastTaskId !== undefined) row.last_task_id = patch.lastTaskId;
  return row;
}

export function createSupabaseTaskStore(
  options: SupabaseTaskStoreOptions,
): TaskStore {
  const { db, retry } = options;

  async function query<T>(
    operation: string,
    run: () => PromiseLike<{
      data: unknown;
      error: unknown;
      status?: number;
    }>,
    parse: (data: unknown) => T,
  ): Promise<T> {
    return withDatabaseRetry(
      async () => {
        const response = await run();
        throwIfDatabaseError(response, operation);
        return parse(response.data);
      },
      { ...retry, operation },
    );
  }

  return {
    async createTask(input) {
      const operation = "createTask";
      return query(
        operation,
        () =>
          db
            .from("tasks")
            .insert(toTaskRow(input))
            .select(TASK_COLUMNS)
            .retry(false),
        (data) => {
          const row = nullableRowPayload(data);
          if (row === null) throw schemaError(operation);
          return parseTask(row, operation, input.ownerId);
        },
      );
    },

    async getTask(ownerId, taskId) {
      const operation = "getTask";
      return query(
        operation,
        () =>
          db
            .from("tasks")
            .select(TASK_COLUMNS)
            .eq("owner_id", ownerId)
            .eq("id", taskId)
            .limit(1)
            .retry(false),
        (data) => {
          const rows = Array.isArray(data) ? data : [];
          if (rows.length === 0) return null;
          return parseTask(rows[0], operation, ownerId);
        },
      );
    },

    async findTaskByIdempotencyKey(ownerId, idempotencyKey) {
      const operation = "findTaskByIdempotencyKey";
      return query(
        operation,
        () =>
          db
            .from("tasks")
            .select(TASK_COLUMNS)
            .eq("owner_id", ownerId)
            .eq("idempotency_key", idempotencyKey)
            .limit(1)
            .retry(false),
        (data) => {
          const rows = Array.isArray(data) ? data : [];
          if (rows.length === 0) return null;
          return parseTask(rows[0], operation, ownerId);
        },
      );
    },

    async listTasks(ownerId, filters) {
      const operation = "listTasks";
      return query(
        operation,
        () => {
          let request = db
            .from("tasks")
            .select(TASK_COLUMNS)
            .eq("owner_id", ownerId);
          if (filters.status !== undefined) {
            request = request.eq("status", filters.status);
          }
          return request
            .order("created_at", { ascending: false })
            .order("id", { ascending: true })
            .limit(filters.limit)
            .retry(false);
        },
        (data) => {
          if (!Array.isArray(data)) throw schemaError(operation);
          return data.map((row) => parseTask(row, operation, ownerId));
        },
      );
    },

    async updateTask(ownerId, taskId, patch) {
      const operation = "updateTask";
      const row = toTaskPatchRow(patch);
      return query(
        operation,
        () =>
          db
            .from("tasks")
            .update(row)
            .eq("owner_id", ownerId)
            .eq("id", taskId)
            .select(TASK_COLUMNS)
            .retry(false),
        (data) => {
          const result = nullableRowPayload(data);
          return result === null ? null : parseTask(result, operation, ownerId);
        },
      );
    },

    async updateClaimedTask(ownerId, taskId, workerId, patch) {
      const operation = "updateClaimedTask";
      const row = toTaskPatchRow(patch);
      if (
        patch.status === "completed" ||
        patch.status === "failed" ||
        patch.status === "queued"
      ) {
        row.lease_owner = null;
        row.lease_until = null;
      }
      return query(
        operation,
        () =>
          db
            .from("tasks")
            .update(row)
            .eq("owner_id", ownerId)
            .eq("id", taskId)
            .eq("status", "running")
            .eq("lease_owner", workerId)
            .select(TASK_COLUMNS)
            .retry(false),
        (data) => {
          const result = nullableRowPayload(data);
          return result === null ? null : parseTask(result, operation, ownerId);
        },
      );
    },

    async claimNextTask(ownerId, workerId, now, leaseMs) {
      const operation = "claimNextTask";
      return query(
        operation,
        () =>
          db
            .rpc("claim_next_task", {
              p_owner_id: ownerId,
              p_worker_id: workerId,
              p_now: now.toISOString(),
              p_lease_ms: leaseMs,
            })
            .retry(false),
        (data) => {
          const row = nullableRowPayload(data);
          return row === null ? null : parseTask(row, operation, ownerId);
        },
      );
    },

    async extendLease(ownerId, taskId, workerId, now, leaseMs) {
      const operation = "extendTaskLease";
      return query(
        operation,
        () =>
          db
            .rpc("extend_task_lease", {
              p_task_id: taskId,
              p_owner_id: ownerId,
              p_worker_id: workerId,
              p_now: now.toISOString(),
              p_lease_ms: leaseMs,
            })
            .retry(false),
        (data) => {
          if (data === true || data === false) return data;
          if (Array.isArray(data) && data.length === 1) {
            if (data[0] === true || data[0] === false) return data[0];
          }
          throw schemaError(operation);
        },
      );
    },

    async createSteps(ownerId, taskId, steps) {
      const operation = "createTaskSteps";
      return query(
        operation,
        async () => {
          if (steps.length > 0) {
            const rows = steps.map((step, index) => ({
              task_id: taskId,
              owner_id: ownerId,
              step_index: index,
              title: step.title,
              instruction: step.instruction,
            }));
            const insertResponse = await db
              .from("task_steps")
              .upsert(rows, {
                onConflict: "task_id,step_index",
                ignoreDuplicates: true,
              })
              .retry(false);
            throwIfDatabaseError(insertResponse, operation);
          }
          return await db
            .from("task_steps")
            .select(STEP_COLUMNS)
            .eq("owner_id", ownerId)
            .eq("task_id", taskId)
            .order("step_index", { ascending: true })
            .retry(false);
        },
        (data) => {
          if (!Array.isArray(data)) throw schemaError(operation);
          return data.map((row) => parseStep(row, operation, ownerId));
        },
      );
    },

    async listSteps(ownerId, taskId) {
      const operation = "listTaskSteps";
      return query(
        operation,
        () =>
          db
            .from("task_steps")
            .select(STEP_COLUMNS)
            .eq("owner_id", ownerId)
            .eq("task_id", taskId)
            .order("step_index", { ascending: true })
            .retry(false),
        (data) => {
          if (!Array.isArray(data)) throw schemaError(operation);
          return data.map((row) => parseStep(row, operation, ownerId));
        },
      );
    },

    async updateStep(ownerId, stepId, patch) {
      const operation = "updateTaskStep";
      return query(
        operation,
        () =>
          db
            .from("task_steps")
            .update(toStepPatchRow(patch))
            .eq("owner_id", ownerId)
            .eq("id", stepId)
            .select(STEP_COLUMNS)
            .retry(false),
        (data) => {
          const result = nullableRowPayload(data);
          return result === null ? null : parseStep(result, operation, ownerId);
        },
      );
    },

    async createScheduledJob(input: CreateScheduledJobRecord) {
      const operation = "createScheduledJob";
      return query(
        operation,
        () =>
          db
            .from("scheduled_jobs")
            .insert({
              owner_id: input.ownerId,
              chat_id: input.chatId,
              name: input.name,
              objective: input.objective,
              recurrence: input.recurrence,
              interval_minutes: input.intervalMinutes,
              next_run_at: input.nextRunAt,
            })
            .select(SCHEDULE_COLUMNS)
            .retry(false),
        (data) => {
          const row = nullableRowPayload(data);
          if (row === null) throw schemaError(operation);
          return parseSchedule(row, operation, input.ownerId);
        },
      );
    },

    async getScheduledJob(ownerId, jobId) {
      const operation = "getScheduledJob";
      return query(
        operation,
        () =>
          db
            .from("scheduled_jobs")
            .select(SCHEDULE_COLUMNS)
            .eq("owner_id", ownerId)
            .eq("id", jobId)
            .limit(1)
            .retry(false),
        (data) => {
          const rows = Array.isArray(data) ? data : [];
          if (rows.length === 0) return null;
          return parseSchedule(rows[0], operation, ownerId);
        },
      );
    },

    async listScheduledJobs(ownerId, filters) {
      const operation = "listScheduledJobs";
      return query(
        operation,
        () => {
          let request = db
            .from("scheduled_jobs")
            .select(SCHEDULE_COLUMNS)
            .eq("owner_id", ownerId);
          if (filters.status !== undefined) {
            request = request.eq("status", filters.status);
          }
          return request
            .order("next_run_at", { ascending: true })
            .order("id", { ascending: true })
            .limit(filters.limit)
            .retry(false);
        },
        (data) => {
          if (!Array.isArray(data)) throw schemaError(operation);
          return data.map((row) => parseSchedule(row, operation, ownerId));
        },
      );
    },

    async updateScheduledJob(ownerId, jobId, patch) {
      const operation = "updateScheduledJob";
      return query(
        operation,
        () =>
          db
            .from("scheduled_jobs")
            .update(toSchedulePatchRow(patch))
            .eq("owner_id", ownerId)
            .eq("id", jobId)
            .select(SCHEDULE_COLUMNS)
            .retry(false),
        (data) => {
          const result = nullableRowPayload(data);
          return result === null
            ? null
            : parseSchedule(result, operation, ownerId);
        },
      );
    },

    async claimDueScheduledJobs(ownerId, now, limit) {
      const operation = "claimDueScheduledJobs";
      return query(
        operation,
        () =>
          db
            .rpc("claim_due_scheduled_jobs", {
              p_owner_id: ownerId,
              p_now: now.toISOString(),
              p_limit: limit,
            })
            .retry(false),
        (data) => {
          if (!isRecord(data)) throw schemaError(operation);
          return requireInteger(data.enqueued, operation, 0, 1_000_000);
        },
      );
    },
  };
}
