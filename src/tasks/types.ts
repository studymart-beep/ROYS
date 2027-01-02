/**
 * Persistent autonomous task engine domain types.
 *
 * Tasks are stored in Supabase so they survive Render restarts. A single
 * background worker claims due tasks with an atomic lease, executes each
 * planned step with real tools, independently verifies the result, and only
 * then marks the task completed and notifies the owner.
 */

export const TASK_STATUSES = [
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_STEP_STATUSES = [
  "pending",
  "running",
  "completed",
  "failed",
  "skipped",
] as const;

export type TaskStepStatus = (typeof TASK_STEP_STATUSES)[number];

export const SCHEDULE_RECURRENCES = [
  "once",
  "interval",
  "daily",
  "weekly",
] as const;

export type ScheduleRecurrence = (typeof SCHEDULE_RECURRENCES)[number];

export const SCHEDULE_STATUSES = [
  "active",
  "paused",
  "completed",
  "cancelled",
] as const;

export type ScheduleStatus = (typeof SCHEDULE_STATUSES)[number];

export interface TaskPlanStep {
  title: string;
  instruction: string;
}

export interface TaskRecord {
  id: string;
  ownerId: string;
  chatId: number;
  title: string;
  objective: string;
  status: TaskStatus;
  priority: number;
  progress: number;
  plan: TaskPlanStep[];
  result: string | null;
  error: string | null;
  idempotencyKey: string | null;
  attempts: number;
  maxAttempts: number;
  nextRunAt: string;
  leaseOwner: string | null;
  leaseUntil: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TaskStepRecord {
  id: string;
  taskId: string;
  ownerId: string;
  stepIndex: number;
  title: string;
  instruction: string;
  status: TaskStepStatus;
  attempts: number;
  output: string | null;
  error: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ScheduledJobRecord {
  id: string;
  ownerId: string;
  chatId: number;
  name: string;
  objective: string;
  recurrence: ScheduleRecurrence;
  intervalMinutes: number | null;
  nextRunAt: string;
  status: ScheduleStatus;
  lastRunAt: string | null;
  lastTaskId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateTaskRecord {
  ownerId: string;
  chatId: number;
  title: string;
  objective: string;
  priority: number;
  maxAttempts: number;
  idempotencyKey: string | null;
  nextRunAt?: string | null;
}

export interface TaskPatch {
  title?: string;
  objective?: string;
  status?: TaskStatus;
  priority?: number;
  progress?: number;
  plan?: TaskPlanStep[];
  result?: string | null;
  error?: string | null;
  idempotencyKey?: string | null;
  nextRunAt?: string;
  leaseOwner?: string | null;
  leaseUntil?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
}

export interface ClaimedTaskPatch {
  status?: "running" | "queued" | "completed" | "failed";
  progress?: number;
  plan?: TaskPlanStep[];
  result?: string | null;
  error?: string | null;
  nextRunAt?: string;
  completedAt?: string | null;
}

export interface TaskStepPatch {
  status?: TaskStepStatus;
  attempts?: number;
  output?: string | null;
  error?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
}

export interface CreateScheduledJobRecord {
  ownerId: string;
  chatId: number;
  name: string;
  objective: string;
  recurrence: ScheduleRecurrence;
  intervalMinutes: number | null;
  nextRunAt: string;
}

export interface ScheduledJobPatch {
  name?: string;
  objective?: string;
  recurrence?: ScheduleRecurrence;
  intervalMinutes?: number | null;
  nextRunAt?: string;
  status?: ScheduleStatus;
  lastRunAt?: string | null;
  lastTaskId?: string | null;
}

export interface TaskStore {
  createTask(input: CreateTaskRecord): Promise<TaskRecord>;
  getTask(ownerId: string, taskId: string): Promise<TaskRecord | null>;
  findTaskByIdempotencyKey(
    ownerId: string,
    idempotencyKey: string,
  ): Promise<TaskRecord | null>;
  listTasks(
    ownerId: string,
    filters: { status?: TaskStatus; limit: number },
  ): Promise<TaskRecord[]>;
  updateTask(
    ownerId: string,
    taskId: string,
    patch: TaskPatch,
  ): Promise<TaskRecord | null>;
  updateClaimedTask(
    ownerId: string,
    taskId: string,
    workerId: string,
    patch: ClaimedTaskPatch,
  ): Promise<TaskRecord | null>;

  claimNextTask(
    ownerId: string,
    workerId: string,
    now: Date,
    leaseMs: number,
  ): Promise<TaskRecord | null>;
  extendLease(
    ownerId: string,
    taskId: string,
    workerId: string,
    now: Date,
    leaseMs: number,
  ): Promise<boolean>;

  createSteps(
    ownerId: string,
    taskId: string,
    steps: TaskPlanStep[],
  ): Promise<TaskStepRecord[]>;
  listSteps(ownerId: string, taskId: string): Promise<TaskStepRecord[]>;
  updateStep(
    ownerId: string,
    stepId: string,
    patch: TaskStepPatch,
  ): Promise<TaskStepRecord | null>;

  createScheduledJob(
    input: CreateScheduledJobRecord,
  ): Promise<ScheduledJobRecord>;
  getScheduledJob(
    ownerId: string,
    jobId: string,
  ): Promise<ScheduledJobRecord | null>;
  listScheduledJobs(
    ownerId: string,
    filters: { status?: ScheduleStatus; limit: number },
  ): Promise<ScheduledJobRecord[]>;
  updateScheduledJob(
    ownerId: string,
    jobId: string,
    patch: ScheduledJobPatch,
  ): Promise<ScheduledJobRecord | null>;
  claimDueScheduledJobs(
    ownerId: string,
    now: Date,
    limit: number,
  ): Promise<number>;
}

export interface TaskWithSteps {
  task: TaskRecord;
  steps: TaskStepRecord[];
}

export interface TaskService {
  createTask(
    ownerId: string,
    chatId: number,
    input: unknown,
  ): Promise<{ task: TaskRecord; created: boolean }>;
  listTasks(ownerId: string, input?: unknown): Promise<TaskRecord[]>;
  getTask(ownerId: string, taskId: string): Promise<TaskWithSteps>;
  cancelTask(ownerId: string, taskId: string): Promise<TaskWithSteps>;

  createScheduledJob(
    ownerId: string,
    chatId: number,
    input: unknown,
  ): Promise<ScheduledJobRecord>;
  listScheduledJobs(
    ownerId: string,
    input?: unknown,
  ): Promise<ScheduledJobRecord[]>;
  updateScheduledJobStatus(
    ownerId: string,
    jobId: string,
    status: unknown,
  ): Promise<ScheduledJobRecord>;
}
