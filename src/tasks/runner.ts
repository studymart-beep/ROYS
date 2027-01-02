import { randomUUID } from "node:crypto";
import { GeminiError } from "../ai/errors.js";
import {
  executeTool,
  type ToolContext,
  type ToolRegistry,
} from "../ai/tools.js";
import type { AiMessage, AiProvider, AiToolCallPart } from "../ai/types.js";
import type { Logger } from "../core/logger.js";
import { DatabaseError } from "../db/errors.js";
import { ResearchError } from "../research/types.js";
import type {
  TaskPlanStep,
  TaskRecord,
  TaskStepRecord,
  TaskStore,
  TaskWithSteps,
} from "./types.js";

export const DEFAULT_TASK_POLL_INTERVAL_MS = 15_000;
export const DEFAULT_TASK_LEASE_MS = 5 * 60 * 1000;
export const DEFAULT_TASK_MAX_STEPS = 8;
export const DEFAULT_TASK_MAX_TOOL_ROUNDS = 5;
const MAX_VERIFICATION_CONTEXT_CHARS = 30_000;

export class TaskExecutionError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "TaskExecutionError";
  }
}

class LeaseLostError extends Error {
  constructor() {
    super("Task lease is no longer owned by this worker");
    this.name = "LeaseLostError";
  }
}

const PLANNER_SYSTEM_INSTRUCTION = [
  "You are ROYS, planning a background business task for Royce Marketing's owner.",
  "Return ONLY a JSON array of step objects. No prose, no Markdown fences.",
  'Each step must be exactly {"title":"...","instruction":"..."}.',
  "Rules:",
  "- Use the fewest concrete steps needed to achieve the objective.",
  "- Each step must be executable with the available tools or your own drafting/analysis.",
  "- Never invent businesses, contacts, research findings, statistics or tool results.",
  "- Use real tools to gather data when needed.",
  "- Never plan external messages, purchases, ad-account changes or financial commitments without explicit owner approval stated in the objective.",
  "- If a required integration or credential is unavailable, plan to report that honestly.",
  "- Keep titles under 200 characters and instructions under 4000 characters.",
].join("\n");

const STEP_SYSTEM_INSTRUCTION = [
  "You are ROYS executing one step of an owner-approved background business task.",
  "Use the registered tools when real data or persistence is needed.",
  "Never invent businesses, contacts, emails, research findings, statistics or tool results.",
  "If a tool fails or an integration is unavailable, state that plainly in your output.",
  "Never send external messages, make purchases, touch ad accounts or take destructive actions - no such tools are provided; report anything that needs owner approval.",
  "Return a concise, factual text output for this step (no Markdown).",
].join("\n");

const VERIFIER_SYSTEM_INSTRUCTION = [
  "You are ROYS's independent result verifier.",
  "Compare the original objective with the step records. Only treat work as done if the recorded step outputs actually support it. Do not assume missing checks were performed.",
  "Respond with exactly two parts:",
  "VERDICT: PASS or VERDICT: FAIL",
  "SUMMARY: a concise factual summary for the owner if PASS, or the concrete reason it failed if FAIL.",
  "Never claim success without evidence in the recorded outputs.",
].join("\n");

export interface TaskRunnerOptions {
  store: TaskStore;
  provider: AiProvider;
  registry: ToolRegistry;
  logger: Logger;
  ownerId: string;
  notify: (text: string, chatId: number) => Promise<void>;
  workerId?: string;
  pollIntervalMs?: number;
  leaseMs?: number;
  maxSteps?: number;
  maxToolRounds?: number;
  now?: () => Date;
  /** Optional relevant-memory provider used while planning/executing. */
  memoryContext?: (ownerId: string, query: string) => Promise<string | null>;
}

export interface TaskTickResult {
  claimed: boolean;
  taskId?: string;
  scheduledEnqueued: number;
}

export interface TaskRunner {
  tick(): Promise<TaskTickResult>;
  start(): void;
  stop(): void;
}

function boundedInteger(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
  label: string,
): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < min || resolved > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}`);
  }
  return resolved;
}

function describeTaskError(error: unknown): string {
  if (error instanceof TaskExecutionError) return error.message.slice(0, 1000);
  if (error instanceof DatabaseError) {
    return `Database error (${error.code}) during ${error.operation}`;
  }
  if (error instanceof GeminiError) {
    return `AI model failure (${error.code}${error.reason !== undefined ? `: ${error.reason}` : ""})`;
  }
  if (error instanceof ResearchError) {
    return `Research failure (${error.code}): ${error.message}`.slice(0, 1000);
  }
  return "Unexpected task execution error";
}

function isLeaseLost(error: unknown): boolean {
  return error instanceof LeaseLostError;
}

export function parseTaskPlan(text: string, maxSteps: number): TaskPlanStep[] {
  let cleaned = text.trim();
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
  const start = cleaned.indexOf("[");
  const end = cleaned.lastIndexOf("]");
  if (start === -1 || end <= start) {
    throw new TaskExecutionError(
      "Planner did not return a JSON array of steps",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1)) as unknown;
  } catch {
    throw new TaskExecutionError("Planner returned invalid JSON");
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new TaskExecutionError("Planner returned an empty plan");
  }
  const steps: TaskPlanStep[] = [];
  for (const item of parsed.slice(0, maxSteps)) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new TaskExecutionError("Planner returned a malformed step");
    }
    const record = item as Record<string, unknown>;
    if (
      typeof record.title !== "string" ||
      typeof record.instruction !== "string"
    ) {
      throw new TaskExecutionError(
        "Planner returned a step without title/instruction",
      );
    }
    const title = record.title.trim();
    const instruction = record.instruction.trim();
    if (
      title.length === 0 ||
      title.length > 200 ||
      instruction.length === 0 ||
      instruction.length > 4000
    ) {
      throw new TaskExecutionError(
        "Planner returned a step with invalid title or instruction length",
      );
    }
    steps.push({ title, instruction });
  }
  if (steps.length === 0) {
    throw new TaskExecutionError("Planner returned no usable steps");
  }
  return steps;
}

function parseVerification(text: string): {
  passed: boolean;
  summary: string;
} {
  const verdict = /VERDICT\s*:\s*(PASS|FAIL)\b/i.exec(text);
  if (!verdict) {
    throw new TaskExecutionError(
      "Verification response did not include a clear VERDICT",
    );
  }
  const summaryMatch = /SUMMARY\s*:\s*([\s\S]+)/i.exec(text);
  let summary = (summaryMatch?.[1] ?? "").trim();
  if (summary.length === 0) {
    summary = text.replace(/VERDICT\s*:\s*(PASS|FAIL)/i, "").trim();
  }
  if (summary.length === 0) {
    summary =
      verdict[1]!.toUpperCase() === "PASS"
        ? "Task completed and verified."
        : "Verification failed without a detailed reason.";
  }
  return {
    passed: verdict[1]!.toUpperCase() === "PASS",
    summary: summary.slice(0, 4000),
  };
}

export function createTaskRunner(options: TaskRunnerOptions): TaskRunner {
  const { store, provider, registry, logger, ownerId, notify } = options;
  const workerId =
    options.workerId ?? `roys-${process.pid}-${randomUUID().slice(0, 8)}`;
  const pollIntervalMs = boundedInteger(
    options.pollIntervalMs,
    DEFAULT_TASK_POLL_INTERVAL_MS,
    100,
    3_600_000,
    "pollIntervalMs",
  );
  const leaseMs = boundedInteger(
    options.leaseMs,
    DEFAULT_TASK_LEASE_MS,
    1_000,
    3_600_000,
    "leaseMs",
  );
  const maxSteps = boundedInteger(
    options.maxSteps,
    DEFAULT_TASK_MAX_STEPS,
    1,
    12,
    "maxSteps",
  );
  const maxToolRounds = boundedInteger(
    options.maxToolRounds,
    DEFAULT_TASK_MAX_TOOL_ROUNDS,
    0,
    12,
    "maxToolRounds",
  );
  const now = options.now ?? (() => new Date());

  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let busy = false;

  async function safeNotify(text: string, chatId: number): Promise<void> {
    try {
      await notify(text, chatId);
    } catch (error) {
      logger.warn("task notification failed", {
        error: error instanceof Error ? error.name : "unknown",
      });
    }
  }

  async function renewLease(task: TaskRecord): Promise<void> {
    const ok = await store.extendLease(
      task.ownerId,
      task.id,
      workerId,
      now(),
      leaseMs,
    );
    if (!ok) throw new LeaseLostError();
  }

  async function updateClaimed(
    task: TaskRecord,
    patch: Parameters<TaskStore["updateClaimedTask"]>[3],
  ): Promise<TaskRecord> {
    const updated = await store.updateClaimedTask(
      task.ownerId,
      task.id,
      workerId,
      patch,
    );
    if (updated === null) throw new LeaseLostError();
    return updated;
  }

  const toolContext = (task: TaskRecord): ToolContext => ({
    logger,
    source: {
      ownerId: task.ownerId,
      chatId: task.chatId,
    },
  });

  async function loadMemory(task: TaskRecord): Promise<string | null> {
    if (!options.memoryContext) return null;
    try {
      const context = await options.memoryContext(task.ownerId, task.objective);
      return context && context.trim().length > 0 ? context.trim() : null;
    } catch (error) {
      logger.warn("task memory context unavailable", {
        taskId: task.id,
        error: error instanceof Error ? error.name : "unknown",
      });
      return null;
    }
  }

  async function createPlan(
    task: TaskRecord,
    memory: string | null,
  ): Promise<TaskPlanStep[]> {
    const parts: string[] = [
      `Task title: ${task.title}`,
      `Objective: ${task.objective}`,
      `Current UTC time: ${now().toISOString()}`,
    ];
    if (memory) {
      parts.push(
        `Relevant saved business memory (may be incomplete; verify with tools when needed):\n${memory}`,
      );
    }
    parts.push(
      `Return a JSON array of 1 to ${maxSteps} steps that achieves the objective.`,
    );
    const result = await provider.generate({
      systemInstruction: PLANNER_SYSTEM_INSTRUCTION,
      messages: [
        { role: "user", parts: [{ type: "text", text: parts.join("\n\n") }] },
      ],
      tools: [],
      taskHint: "reasoning",
    });
    if (result.toolCalls.length > 0 || !result.text) {
      throw new TaskExecutionError("Planner returned no usable text plan");
    }
    return parseTaskPlan(result.text, maxSteps);
  }

  async function runStepAgent(
    task: TaskRecord,
    step: TaskStepRecord,
    totalSteps: number,
    completed: TaskStepRecord[],
    memory: string | null,
  ): Promise<string> {
    const previous = completed
      .map(
        (item) =>
          `Step ${item.stepIndex + 1} - ${item.title}\n${(item.output ?? "").slice(0, 4000)}`,
      )
      .join("\n\n");
    const promptParts = [
      `Task title: ${task.title}`,
      `Objective: ${task.objective}`,
      `Current step ${step.stepIndex + 1} of ${totalSteps}: ${step.title}`,
      `Step instruction: ${step.instruction}`,
      `Current UTC time: ${now().toISOString()}`,
    ];
    if (memory) {
      promptParts.push(`Relevant saved business memory:\n${memory}`);
    }
    if (previous.length > 0) {
      promptParts.push(`Previous completed step outputs:\n${previous}`);
    }
    promptParts.push(
      "Execute this step now. Use tools for real data. Report facts only.",
    );
    const messages: AiMessage[] = [
      {
        role: "user",
        parts: [{ type: "text", text: promptParts.join("\n\n") }],
      },
    ];

    for (let round = 0; round <= maxToolRounds; round += 1) {
      await renewLease(task);
      const result = await provider.generate({
        systemInstruction: STEP_SYSTEM_INSTRUCTION,
        messages,
        tools: registry.declarations(),
        taskHint: "reasoning",
      });

      if (result.toolCalls.length === 0) {
        const output = result.text?.trim() ?? "";
        if (output.length === 0) {
          throw new TaskExecutionError("Step produced an empty output");
        }
        return output.slice(0, 50_000);
      }

      if (round >= maxToolRounds) {
        throw new TaskExecutionError(
          "Step reached the tool-use round limit before producing an answer",
        );
      }

      const callParts = result.toolCalls as AiToolCallPart[];
      messages.push({ role: "model", parts: callParts });
      const resultParts = [];
      for (const call of callParts) {
        await renewLease(task);
        const execution = await executeTool(
          registry,
          {
            ...(call.id !== undefined ? { id: call.id } : {}),
            name: call.name,
            args: call.args,
          },
          toolContext(task),
        );
        resultParts.push({
          type: "toolResult" as const,
          ...(call.id !== undefined ? { id: call.id } : {}),
          name: execution.name,
          ...(execution.ok
            ? { output: execution.output ?? "" }
            : { error: execution.error ?? "tool failed" }),
        });
      }
      messages.push({ role: "user", parts: resultParts });
    }

    throw new TaskExecutionError(
      "Step reached the tool-use round limit before producing an answer",
    );
  }

  async function verifyResult(
    task: TaskRecord,
    steps: TaskStepRecord[],
  ): Promise<{ passed: boolean; summary: string }> {
    const totalChars = Math.max(
      2000,
      Math.floor(MAX_VERIFICATION_CONTEXT_CHARS / Math.max(1, steps.length)),
    );
    const records = steps
      .map(
        (step) =>
          `Step ${step.stepIndex + 1} [${step.status}] - ${step.title}\nInstruction: ${step.instruction}\nOutput:\n${(step.output ?? "(no output)").slice(0, totalChars)}`,
      )
      .join("\n\n");
    await renewLease(task);
    const result = await provider.generate({
      systemInstruction: VERIFIER_SYSTEM_INSTRUCTION,
      messages: [
        {
          role: "user",
          parts: [
            {
              type: "text",
              text: `Objective:\n${task.objective}\n\nExecuted steps:\n${records}\n\nVerify whether the objective was actually achieved.`,
            },
          ],
        },
      ],
      tools: [],
      taskHint: "reasoning",
    });
    if (result.toolCalls.length > 0 || !result.text) {
      throw new TaskExecutionError("Verifier returned no usable text");
    }
    return parseVerification(result.text);
  }

  async function handleFailure(
    task: TaskRecord,
    error: unknown,
  ): Promise<void> {
    if (isLeaseLost(error)) {
      logger.warn("task worker lost lease; abandoning execution", {
        taskId: task.id,
        workerId,
      });
      return;
    }
    const message = describeTaskError(error);
    logger.error("task execution failed", {
      taskId: task.id,
      attempts: task.attempts,
      maxAttempts: task.maxAttempts,
      reason: message,
    });
    try {
      if (task.attempts < task.maxAttempts) {
        const delayMs = Math.min(
          10 * 60_000,
          30_000 * 2 ** Math.max(0, task.attempts - 1),
        );
        const nextRunAt = new Date(now().getTime() + delayMs).toISOString();
        const updated = await store.updateClaimedTask(
          task.ownerId,
          task.id,
          workerId,
          { status: "queued", error: message, nextRunAt },
        );
        if (updated === null) {
          logger.warn("task lease lost before requeue", { taskId: task.id });
          return;
        }
        await safeNotify(
          `Background task "${task.title}" attempt ${task.attempts}/${task.maxAttempts} failed: ${message}. It will retry automatically.`,
          task.chatId,
        );
      } else {
        const updated = await store.updateClaimedTask(
          task.ownerId,
          task.id,
          workerId,
          {
            status: "failed",
            error: message,
            completedAt: now().toISOString(),
          },
        );
        if (updated === null) {
          logger.warn("task lease lost before failure was recorded", {
            taskId: task.id,
          });
          return;
        }
        await safeNotify(
          `Background task "${task.title}" failed after ${task.attempts} attempt(s): ${message}`,
          task.chatId,
        );
      }
    } catch (persistError) {
      logger.error("failed to persist task failure state", {
        taskId: task.id,
        error: persistError instanceof Error ? persistError.name : "unknown",
      });
    }
  }

  async function executeTask(task: TaskRecord): Promise<void> {
    if (task.attempts <= 1) {
      await safeNotify(`Started background task: ${task.title}`, task.chatId);
    }
    try {
      const memory = await loadMemory(task);
      let steps = await store.listSteps(task.ownerId, task.id);
      if (steps.length === 0) {
        await renewLease(task);
        const plan = await createPlan(task, memory);
        steps = await store.createSteps(task.ownerId, task.id, plan);
        await updateClaimed(task, { plan });
        await safeNotify(
          `Planned ${steps.length} step(s) for task "${task.title}".`,
          task.chatId,
        );
      }

      for (const step of steps) {
        if (step.status === "completed" || step.status === "skipped") continue;
        await renewLease(task);
        const startedAt = step.startedAt ?? now().toISOString();
        const running = await store.updateStep(task.ownerId, step.id, {
          status: "running",
          attempts: step.attempts + 1,
          startedAt,
          error: null,
          completedAt: null,
        });
        if (running === null) {
          throw new TaskExecutionError("Task step could not be updated");
        }

        let output: string;
        try {
          output = await runStepAgent(
            task,
            running,
            steps.length,
            steps.filter((item) => item.status === "completed"),
            memory,
          );
        } catch (error) {
          if (isLeaseLost(error)) throw error;
          await store.updateStep(task.ownerId, step.id, {
            status: "failed",
            error: describeTaskError(error),
            completedAt: now().toISOString(),
          });
          throw error;
        }

        const completedStep = await store.updateStep(task.ownerId, step.id, {
          status: "completed",
          output,
          error: null,
          completedAt: now().toISOString(),
        });
        if (completedStep === null) {
          throw new TaskExecutionError("Task step could not be completed");
        }
        step.status = "completed";
        step.output = output;
        const completedCount = steps.filter(
          (item) => item.status === "completed",
        ).length;
        const progress = Math.min(
          99,
          Math.round((completedCount / steps.length) * 100),
        );
        await updateClaimed(task, { progress });
        await safeNotify(
          `Task "${task.title}": step ${completedCount}/${steps.length} completed (${progress}%).`,
          task.chatId,
        );
      }

      const finalSteps = await store.listSteps(task.ownerId, task.id);
      const verification = await verifyResult(task, finalSteps);
      if (!verification.passed) {
        const failed = await store.updateClaimedTask(
          task.ownerId,
          task.id,
          workerId,
          {
            status: "failed",
            error: `Verification failed: ${verification.summary}`.slice(
              0,
              2000,
            ),
            completedAt: now().toISOString(),
          },
        );
        if (failed === null) throw new LeaseLostError();
        await safeNotify(
          `Background task "${task.title}" failed verification: ${verification.summary}`,
          task.chatId,
        );
        return;
      }

      const details = finalSteps
        .map(
          (step) =>
            `Step ${step.stepIndex + 1} - ${step.title}:\n${step.output ?? "(no output)"}`,
        )
        .join("\n\n");
      const combined = `${verification.summary}\n\nDetails:\n${details}`.slice(
        0,
        50_000,
      );
      const completed = await store.updateClaimedTask(
        task.ownerId,
        task.id,
        workerId,
        {
          status: "completed",
          progress: 100,
          result: combined,
          error: null,
          completedAt: now().toISOString(),
        },
      );
      if (completed === null) throw new LeaseLostError();
      await safeNotify(
        `Background task completed: ${task.title}\n\n${verification.summary}`,
        task.chatId,
      );
    } catch (error) {
      await handleFailure(task, error);
    }
  }

  const runner: TaskRunner = {
    async tick() {
      if (busy) return { claimed: false, scheduledEnqueued: 0 };
      busy = true;
      let scheduledEnqueued = 0;
      try {
        const current = now();
        try {
          scheduledEnqueued = await store.claimDueScheduledJobs(
            ownerId,
            current,
            10,
          );
        } catch (error) {
          logger.warn("scheduled job claim failed", {
            error: error instanceof Error ? error.name : "unknown",
            ...(error instanceof DatabaseError
              ? { code: error.code, operation: error.operation }
              : {}),
          });
        }
        const task = await store.claimNextTask(
          ownerId,
          workerId,
          now(),
          leaseMs,
        );
        if (task === null) {
          return { claimed: false, scheduledEnqueued };
        }
        await executeTask(task);
        return { claimed: true, taskId: task.id, scheduledEnqueued };
      } catch (error) {
        logger.error("task runner tick failed", {
          error: error instanceof Error ? error.name : "unknown",
          ...(error instanceof DatabaseError
            ? { code: error.code, operation: error.operation }
            : {}),
        });
        return { claimed: false, scheduledEnqueued };
      } finally {
        busy = false;
      }
    },

    start() {
      if (timer !== undefined) return;
      stopped = false;
      timer = setInterval(() => {
        if (!stopped) void runner.tick();
      }, pollIntervalMs);
      timer.unref?.();
      void runner.tick();
    },

    stop() {
      stopped = true;
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    },
  };

  return runner;
}

/** Serialise task details for model-facing tools. */
export function serializeTask(task: TaskRecord): Record<string, unknown> {
  return {
    id: task.id,
    title: task.title,
    objective: task.objective,
    status: task.status,
    priority: task.priority,
    progress: task.progress,
    plan: task.plan,
    result: task.result,
    error: task.error,
    attempts: task.attempts,
    maxAttempts: task.maxAttempts,
    nextRunAt: task.nextRunAt,
    startedAt: task.startedAt,
    completedAt: task.completedAt,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
}

export function serializeTaskWithSteps(
  value: TaskWithSteps,
): Record<string, unknown> {
  return {
    task: serializeTask(value.task),
    steps: value.steps.map((step) => ({
      id: step.id,
      index: step.stepIndex,
      title: step.title,
      instruction: step.instruction,
      status: step.status,
      attempts: step.attempts,
      output: step.output,
      error: step.error,
      startedAt: step.startedAt,
      completedAt: step.completedAt,
    })),
  };
}
