import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type {
  AiProvider,
  GenerateRequest,
  GenerateResult,
} from "../src/ai/types.js";
import {
  createToolRegistry,
  type ToolDefinition,
  type ToolRegistry,
} from "../src/ai/tools.js";
import { createLogger } from "../src/core/logger.js";
import { createSupabaseDatabase } from "../src/db/client.js";
import { DatabaseError } from "../src/db/errors.js";
import { createSupabaseTaskStore } from "../src/db/task-store.js";
import {
  createTaskRunner,
  parseTaskPlan,
  type TaskRunner,
} from "../src/tasks/runner.js";
import { createTaskService } from "../src/tasks/service.js";
import type { TaskStore } from "../src/tasks/types.js";
import {
  createFakeSupabase,
  type FakeSupabase,
} from "./helpers/fake-supabase.js";

const OWNER_A = "9000000001";
const CHAT_ID = 4242;
const FIXED_NOW = new Date("2027-01-02T12:00:00.000Z");

const fastRetry = {
  sleep: async () => {},
  random: () => 0,
  baseDelayMs: 1,
  maxDelayMs: 2,
};

type ScriptEntry = GenerateResult | Error;

function scriptedProvider(...entries: ScriptEntry[]): {
  provider: AiProvider;
  requests: GenerateRequest[];
} {
  const requests: GenerateRequest[] = [];
  let index = 0;
  const provider: AiProvider = {
    async generate(request) {
      requests.push(structuredClone(request));
      const next = entries[index];
      index += 1;
      if (next === undefined) {
        throw new Error(`provider script exhausted at call ${index}`);
      }
      if (next instanceof Error) throw next;
      return next;
    },
  };
  return { provider, requests };
}

function answer(text: string): GenerateResult {
  return { text, toolCalls: [] };
}

function toolCall(
  name: string,
  args: Record<string, unknown> = {},
  id?: string,
): GenerateResult {
  return {
    toolCalls: [
      {
        type: "toolCall",
        ...(id !== undefined ? { id } : {}),
        name,
        args,
      },
    ],
  };
}

function plan(steps: Array<{ title: string; instruction: string }>): string {
  return JSON.stringify(steps);
}

function parseLogs(lines: string[]): Array<Record<string, unknown>> {
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
}

interface SetupOptions {
  registry?: ToolRegistry;
  now?: () => Date;
  maxToolRounds?: number;
  maxSteps?: number;
  workerId?: string;
  memoryContext?: (ownerId: string, query: string) => Promise<string | null>;
  notify?: (text: string, chatId: number) => Promise<void>;
  wrapStore?: (store: TaskStore) => TaskStore;
}

function setup(entries: ScriptEntry[], options: SetupOptions = {}) {
  const fake: FakeSupabase = createFakeSupabase();
  const db = createSupabaseDatabase({
    url: "https://fake-project.supabase.co",
    serviceRoleKey: "sb_secret_synthetic_runner_0123456789",
    fetchImpl: fake.fetch,
  });
  const baseStore = createSupabaseTaskStore({ db, retry: fastRetry });
  const store = options.wrapStore ? options.wrapStore(baseStore) : baseStore;
  const service = createTaskService(baseStore);
  const { provider, requests } = scriptedProvider(...entries);
  const logs: string[] = [];
  const logger = createLogger({
    level: "debug",
    write: (line) => logs.push(line),
  });
  const notifications: Array<{ text: string; chatId: number }> = [];
  const notify =
    options.notify ??
    (async (text: string, chatId: number) => {
      notifications.push({ text, chatId });
    });
  const registry = options.registry ?? createToolRegistry([]);
  const runner = createTaskRunner({
    store,
    provider,
    registry,
    logger,
    ownerId: OWNER_A,
    notify,
    workerId: options.workerId ?? "worker-test",
    now: options.now ?? (() => FIXED_NOW),
    ...(options.maxToolRounds !== undefined
      ? { maxToolRounds: options.maxToolRounds }
      : {}),
    ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
    ...(options.memoryContext !== undefined
      ? { memoryContext: options.memoryContext }
      : {}),
  });
  return {
    fake,
    db,
    baseStore,
    store,
    service,
    provider,
    requests,
    runner,
    notifications,
    notify,
    logs,
    logger,
  };
}

async function createTask(
  service: ReturnType<typeof createTaskService>,
  overrides: {
    title?: string;
    objective?: string;
    max_attempts?: number;
    priority?: number;
    idempotency_key?: string;
    chatId?: number;
  } = {},
) {
  const result = await service.createTask(
    OWNER_A,
    overrides.chatId ?? CHAT_ID,
    {
      title: overrides.title ?? "Research local prospects",
      objective:
        overrides.objective ??
        "Use real tools to gather verified facts and summarize findings.",
      max_attempts: overrides.max_attempts ?? 3,
      priority: overrides.priority ?? 50,
      ...(overrides.idempotency_key !== undefined
        ? { idempotency_key: overrides.idempotency_key }
        : {}),
      next_run_at: "2027-01-02T00:00:00Z",
    },
  );
  return result.task;
}

describe("parseTaskPlan", () => {
  it("parses JSON arrays with prose or code fences and bounds step count", () => {
    expect(
      parseTaskPlan(
        '```json\n[{"title":" A ","instruction":" Do A ","extra":true},{"title":"B","instruction":"Do B"}]\n```',
        8,
      ),
    ).toEqual([
      { title: "A", instruction: "Do A" },
      { title: "B", instruction: "Do B" },
    ]);

    expect(
      parseTaskPlan(
        'Here is the plan: [{"title":"One","instruction":"First"},{"title":"Two","instruction":"Second"}] Thanks.',
        1,
      ),
    ).toEqual([{ title: "One", instruction: "First" }]);
  });

  it("rejects malformed, empty or oversized plans", () => {
    const cases: Array<[string, RegExp]> = [
      ["no json here", /JSON array/],
      ["{}", /JSON array/],
      ["[{]", /invalid JSON/],
      ["[]", /empty plan/],
      ['["not an object"]', /malformed step/],
      ['[{"title":"Missing instruction"}]', /without title\/instruction/],
      ['[{"title":"  ","instruction":"x"}]', /invalid title or instruction/],
      [
        JSON.stringify([{ title: "x".repeat(201), instruction: "y" }]),
        /invalid title or instruction/,
      ],
      [
        JSON.stringify([{ title: "ok", instruction: "y".repeat(4001) }]),
        /invalid title or instruction/,
      ],
    ];
    for (const [input, pattern] of cases) {
      expect(() => parseTaskPlan(input, 8), input).toThrow(pattern);
    }
    expect(() =>
      parseTaskPlan(
        JSON.stringify([{ title: "Too many", instruction: "x" }]),
        0,
      ),
    ).toThrow(/no usable steps/);
  });
});

describe("task runner execution", () => {
  it("plans, runs a tool loop, verifies and completes with owner notifications", async () => {
    const toolCalls: Array<Record<string, unknown>> = [];
    const lookupTool: ToolDefinition<{ name: string }> = {
      name: "lookup_company",
      description: "Look up a company in test data",
      parameters: z.object({ name: z.string().min(1) }),
      execute: async (input, context) => {
        toolCalls.push({ input, source: context.source });
        return JSON.stringify({
          found: "Acme Example",
          verified: true,
          input: input.name,
        });
      },
    };
    const memoryContext = vi.fn(
      async (ownerId: string, query: string): Promise<string | null> => {
        expect(ownerId).toBe(OWNER_A);
        expect(query).toContain("verified facts");
        return "  [offer] SEO audit: free website review for local firms  ";
      },
    );
    const { service, runner, requests, notifications, fake } = setup(
      [
        answer(
          plan([
            {
              title: "Look up Acme",
              instruction: "Use lookup_company for Acme and report facts.",
            },
            {
              title: "Summarize findings",
              instruction: "Summarize only verified findings from step 1.",
            },
          ]),
        ),
        toolCall("lookup_company", { name: "Acme" }, "call-1"),
        answer("Acme Example exists and was returned by lookup_company."),
        answer("Summary: Acme Example was verified via lookup_company."),
        answer(
          "VERDICT: PASS\nSUMMARY: Acme Example was verified and summarized.",
        ),
      ],
      {
        registry: createToolRegistry([lookupTool]),
        memoryContext,
      },
    );
    const task = await createTask(service);

    const result = await runner.tick();

    expect(result).toEqual({
      claimed: true,
      taskId: task.id,
      scheduledEnqueued: 0,
    });
    expect(memoryContext).toHaveBeenCalledTimes(1);
    expect(memoryContext).toHaveBeenCalledWith(OWNER_A, task.objective);

    expect(requests).toHaveLength(5);
    const plannerRequest = requests[0]!;
    expect(plannerRequest.systemInstruction).toContain(
      "planning a background business task",
    );
    expect(plannerRequest.tools).toEqual([]);
    expect(plannerRequest.taskHint).toBe("reasoning");
    const plannerPrompt = plannerRequest.messages[0]!.parts[0]!;
    expect(plannerPrompt).toMatchObject({ type: "text" });
    if (plannerPrompt.type === "text") {
      expect(plannerPrompt.text).toContain(task.title);
      expect(plannerPrompt.text).toContain(task.objective);
      expect(plannerPrompt.text).toContain(
        "Current UTC time: 2027-01-02T12:00:00.000Z",
      );
      expect(plannerPrompt.text).toContain(
        "[offer] SEO audit: free website review for local firms",
      );
    }

    const firstStepRequest = requests[1]!;
    expect(firstStepRequest.systemInstruction).toContain(
      "executing one step of an owner-approved background business task",
    );
    expect(firstStepRequest.tools.map((item) => item.name)).toEqual([
      "lookup_company",
    ]);
    const firstStepPrompt = firstStepRequest.messages[0]!.parts[0]!;
    if (firstStepPrompt.type === "text") {
      expect(firstStepPrompt.text).toContain("Current step 1 of 2");
      expect(firstStepPrompt.text).toContain("Use lookup_company for Acme");
      expect(firstStepPrompt.text).toContain("[offer] SEO audit");
    }

    // The tool call and its real result are fed back to the model.
    expect(requests[2]!.messages).toHaveLength(3);
    expect(requests[2]!.messages[1]!.parts[0]).toMatchObject({
      type: "toolCall",
      id: "call-1",
      name: "lookup_company",
      args: { name: "Acme" },
    });
    const toolResult = requests[2]!.messages[2]!.parts[0]!;
    expect(toolResult).toMatchObject({
      type: "toolResult",
      id: "call-1",
      name: "lookup_company",
    });
    if (toolResult.type === "toolResult") {
      expect(JSON.parse(toolResult.output ?? "{}")).toMatchObject({
        found: "Acme Example",
        verified: true,
      });
    }
    expect(toolCalls).toEqual([
      {
        input: { name: "Acme" },
        source: { ownerId: OWNER_A, chatId: CHAT_ID },
      },
    ]);

    const secondStepPrompt = requests[3]!.messages[0]!.parts[0]!;
    if (secondStepPrompt.type === "text") {
      expect(secondStepPrompt.text).toContain("Current step 2 of 2");
      expect(secondStepPrompt.text).toContain(
        "Previous completed step outputs",
      );
      expect(secondStepPrompt.text).toContain(
        "Acme Example exists and was returned by lookup_company.",
      );
    }

    const verifierRequest = requests[4]!;
    expect(verifierRequest.systemInstruction).toContain(
      "independent result verifier",
    );
    expect(verifierRequest.tools).toEqual([]);
    const verifierPrompt = verifierRequest.messages[0]!.parts[0]!;
    if (verifierPrompt.type === "text") {
      expect(verifierPrompt.text).toContain(task.objective);
      expect(verifierPrompt.text).toContain(
        "Step 1 [completed] - Look up Acme",
      );
      expect(verifierPrompt.text).toContain(
        "Summary: Acme Example was verified via lookup_company.",
      );
    }

    const detail = await service.getTask(OWNER_A, task.id);
    expect(detail.task).toMatchObject({
      status: "completed",
      progress: 100,
      attempts: 1,
      leaseOwner: null,
      error: null,
      plan: [
        {
          title: "Look up Acme",
          instruction: "Use lookup_company for Acme and report facts.",
        },
        {
          title: "Summarize findings",
          instruction: "Summarize only verified findings from step 1.",
        },
      ],
      completedAt: "2027-01-02T12:00:00.000Z",
    });
    expect(detail.task.result).toContain(
      "Acme Example was verified and summarized.",
    );
    expect(detail.task.result).toContain("Step 1 - Look up Acme:");
    expect(detail.steps.map((step) => step.status)).toEqual([
      "completed",
      "completed",
    ]);
    expect(detail.steps.map((step) => step.attempts)).toEqual([1, 1]);
    expect(detail.steps[0]!.output).toBe(
      "Acme Example exists and was returned by lookup_company.",
    );
    expect(fake.state.tasks).toHaveLength(1);
    expect(fake.state.taskSteps).toHaveLength(2);

    expect(notifications).toHaveLength(5);
    expect(notifications.every((item) => item.chatId === CHAT_ID)).toBe(true);
    expect(notifications.map((item) => item.text)).toEqual([
      "Started background task: Research local prospects",
      'Planned 2 step(s) for task "Research local prospects".',
      'Task "Research local prospects": step 1/2 completed (50%).',
      'Task "Research local prospects": step 2/2 completed (99%).',
      "Background task completed: Research local prospects\n\nAcme Example was verified and summarized.",
    ]);
  });

  it("retries recoverable failures with exponential backoff until attempts are exhausted", async () => {
    let now = new Date("2027-01-02T12:00:00.000Z");
    const { service, runner, requests, notifications, fake } = setup(
      [
        answer(
          plan([
            {
              title: "Gather facts",
              instruction: "Research with available tools.",
            },
          ]),
        ),
        answer(""),
        answer(""),
        answer(""),
      ],
      { now: () => now },
    );
    const task = await createTask(service, { max_attempts: 3 });

    const first = await runner.tick();
    expect(first).toEqual({
      claimed: true,
      taskId: task.id,
      scheduledEnqueued: 0,
    });
    expect(requests).toHaveLength(2);
    let detail = await service.getTask(OWNER_A, task.id);
    expect(detail.task).toMatchObject({
      status: "queued",
      attempts: 1,
      error: "Step produced an empty output",
      nextRunAt: "2027-01-02T12:00:30.000Z",
      leaseOwner: null,
      completedAt: null,
    });
    expect(detail.steps[0]).toMatchObject({
      status: "failed",
      attempts: 1,
      error: "Step produced an empty output",
    });

    // Not due yet: no claim, no provider calls.
    now = new Date("2027-01-02T12:00:10.000Z");
    expect(await runner.tick()).toEqual({
      claimed: false,
      scheduledEnqueued: 0,
    });
    expect(requests).toHaveLength(2);

    now = new Date("2027-01-02T12:00:30.000Z");
    await runner.tick();
    expect(requests).toHaveLength(3);
    detail = await service.getTask(OWNER_A, task.id);
    expect(detail.task).toMatchObject({
      status: "queued",
      attempts: 2,
      nextRunAt: "2027-01-02T12:01:30.000Z",
    });
    expect(detail.steps[0]).toMatchObject({ status: "failed", attempts: 2 });

    now = new Date("2027-01-02T12:01:30.000Z");
    await runner.tick();
    expect(requests).toHaveLength(4);
    detail = await service.getTask(OWNER_A, task.id);
    expect(detail.task).toMatchObject({
      status: "failed",
      attempts: 3,
      error: "Step produced an empty output",
      completedAt: "2027-01-02T12:01:30.000Z",
    });
    expect(detail.steps[0]).toMatchObject({ status: "failed", attempts: 3 });

    // Exhausted tasks are never claimed again.
    now = new Date("2027-01-02T13:00:00.000Z");
    expect(await runner.tick()).toEqual({
      claimed: false,
      scheduledEnqueued: 0,
    });
    expect(requests).toHaveLength(4);
    // Planner ran once; each tick only re-ran the failed step.
    expect(
      requests.filter((request) =>
        request.systemInstruction.includes(
          "planning a background business task",
        ),
      ),
    ).toHaveLength(1);

    expect(notifications.every((item) => item.chatId === CHAT_ID)).toBe(true);
    expect(notifications.map((item) => item.text)).toEqual([
      "Started background task: Research local prospects",
      'Planned 1 step(s) for task "Research local prospects".',
      'Background task "Research local prospects" attempt 1/3 failed: Step produced an empty output. It will retry automatically.',
      'Background task "Research local prospects" attempt 2/3 failed: Step produced an empty output. It will retry automatically.',
      'Background task "Research local prospects" failed after 3 attempt(s): Step produced an empty output',
    ]);
    expect(fake.state.tasks).toHaveLength(1);
    expect(fake.state.taskSteps).toHaveLength(1);
  });

  it("resumes an existing plan and skips completed or skipped steps", async () => {
    const { service, baseStore, runner, requests, notifications } = setup([
      answer("Completed remaining step."),
      answer(
        "VERDICT: PASS\nSUMMARY: Existing completed work plus final step verified.",
      ),
    ]);
    const task = await createTask(service);
    const planSteps = [
      { title: "Step one", instruction: "Already done." },
      { title: "Step two", instruction: "Skipped intentionally." },
      { title: "Step three", instruction: "Finish the work." },
    ];
    const steps = await baseStore.createSteps(OWNER_A, task.id, planSteps);
    await baseStore.updateStep(OWNER_A, steps[0]!.id, {
      status: "completed",
      attempts: 1,
      output: "Done one",
      startedAt: "2027-01-02T11:00:00.000Z",
      completedAt: "2027-01-02T11:00:05.000Z",
    });
    await baseStore.updateStep(OWNER_A, steps[1]!.id, {
      status: "skipped",
      completedAt: "2027-01-02T11:00:06.000Z",
    });
    await baseStore.updateTask(OWNER_A, task.id, { plan: planSteps });

    await runner.tick();

    expect(requests).toHaveLength(2);
    expect(requests[0]!.systemInstruction).toContain(
      "executing one step of an owner-approved background business task",
    );
    const stepPrompt = requests[0]!.messages[0]!.parts[0]!;
    if (stepPrompt.type === "text") {
      expect(stepPrompt.text).toContain("Current step 3 of 3");
      expect(stepPrompt.text).toContain("Previous completed step outputs");
      expect(stepPrompt.text).toContain("Done one");
      expect(stepPrompt.text).toContain("Finish the work.");
    }
    const verifierPrompt = requests[1]!.messages[0]!.parts[0]!;
    if (verifierPrompt.type === "text") {
      expect(verifierPrompt.text).toContain("Step 1 [completed] - Step one");
      expect(verifierPrompt.text).toContain("Step 2 [skipped] - Step two");
      expect(verifierPrompt.text).toContain("Step 3 [completed] - Step three");
    }

    const detail = await service.getTask(OWNER_A, task.id);
    expect(detail.task).toMatchObject({
      status: "completed",
      progress: 100,
      plan: planSteps,
    });
    expect(detail.steps).toHaveLength(3);
    expect(detail.steps.map((step) => step.status)).toEqual([
      "completed",
      "skipped",
      "completed",
    ]);
    expect(detail.steps[2]!.output).toBe("Completed remaining step.");
    expect(notifications.map((item) => item.text)).toEqual([
      "Started background task: Research local prospects",
      'Task "Research local prospects": step 2/3 completed (67%).',
      "Background task completed: Research local prospects\n\nExisting completed work plus final step verified.",
    ]);
  });

  it("fails directly when verification returns FAIL without scheduling a retry", async () => {
    const { service, runner, notifications } = setup([
      answer(
        plan([
          {
            title: "Claim outcome",
            instruction: "Report a result that needs verification.",
          },
        ]),
      ),
      answer("I think this might be enough, without evidence."),
      answer("VERDICT: FAIL\nSUMMARY: Missing source evidence for the claim."),
    ]);
    const task = await createTask(service);

    await runner.tick();

    const detail = await service.getTask(OWNER_A, task.id);
    expect(detail.task).toMatchObject({
      status: "failed",
      attempts: 1,
      progress: 99,
      error: "Verification failed: Missing source evidence for the claim.",
      result: null,
      completedAt: "2027-01-02T12:00:00.000Z",
    });
    expect(notifications.at(-1)).toEqual({
      text: 'Background task "Research local prospects" failed verification: Missing source evidence for the claim.',
      chatId: CHAT_ID,
    });
    expect(await runner.tick()).toEqual({
      claimed: false,
      scheduledEnqueued: 0,
    });
  });

  it("treats an unclear verifier response as a recoverable failure", async () => {
    const { service, runner, notifications } = setup([
      answer(plan([{ title: "Do work", instruction: "Produce an output." }])),
      answer("Work completed."),
      answer("Looks fine to me, no verdict here."),
    ]);
    const task = await createTask(service, { max_attempts: 2 });

    await runner.tick();

    const detail = await service.getTask(OWNER_A, task.id);
    expect(detail.task).toMatchObject({
      status: "queued",
      attempts: 1,
      error: "Verification response did not include a clear VERDICT",
      nextRunAt: "2027-01-02T12:00:30.000Z",
    });
    expect(detail.steps[0]).toMatchObject({
      status: "completed",
      output: "Work completed.",
    });
    expect(notifications.at(-1)?.text).toContain("attempt 1/2 failed");
    expect(notifications.at(-1)?.chatId).toBe(CHAT_ID);
  });

  it("abandons execution silently when the worker loses its lease", async () => {
    const { service, runner, requests, notifications, logs, store } = setup(
      [
        answer(
          plan([{ title: "Never runs", instruction: "Should not be called." }]),
        ),
      ],
      {
        wrapStore: (base) => ({
          ...base,
          extendLease: async () => false,
        }),
      },
    );
    const task = await createTask(service);

    const result = await runner.tick();

    expect(result).toEqual({
      claimed: true,
      taskId: task.id,
      scheduledEnqueued: 0,
    });
    expect(requests).toHaveLength(0);
    expect(notifications).toEqual([
      {
        text: "Started background task: Research local prospects",
        chatId: CHAT_ID,
      },
    ]);
    const detail = await store.getTask(OWNER_A, task.id);
    expect(detail).toMatchObject({
      status: "running",
      attempts: 1,
      error: null,
      leaseOwner: "worker-test",
    });
    expect(
      parseLogs(logs).some(
        (entry) =>
          entry.message === "task worker lost lease; abandoning execution",
      ),
    ).toBe(true);
  });

  it("enforces the per-step tool-use round limit", async () => {
    const lookupTool: ToolDefinition<{ name: string }> = {
      name: "lookup_company",
      description: "Look up a company",
      parameters: z.object({ name: z.string() }),
      execute: async () => JSON.stringify({ found: "Acme" }),
    };
    const executed = vi.fn();
    const wrappedLookup: ToolDefinition<{ name: string }> = {
      ...lookupTool,
      execute: async (input, context) => {
        executed(input);
        return lookupTool.execute(input, context);
      },
    };
    const { service, runner, requests, notifications } = setup(
      [
        answer(plan([{ title: "Loop", instruction: "Keep calling tools." }])),
        toolCall("lookup_company", { name: "Acme" }, "call-1"),
        toolCall("lookup_company", { name: "Acme" }, "call-2"),
      ],
      {
        registry: createToolRegistry([wrappedLookup]),
        maxToolRounds: 1,
        now: () => FIXED_NOW,
      },
    );
    const task = await createTask(service, { max_attempts: 1 });

    await runner.tick();

    expect(executed).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(3);
    const detail = await service.getTask(OWNER_A, task.id);
    expect(detail.task).toMatchObject({
      status: "failed",
      attempts: 1,
      error: "Step reached the tool-use round limit before producing an answer",
    });
    expect(detail.steps[0]).toMatchObject({
      status: "failed",
      attempts: 1,
      error: "Step reached the tool-use round limit before producing an answer",
    });
    expect(notifications.at(-1)?.text).toBe(
      'Background task "Research local prospects" failed after 1 attempt(s): Step reached the tool-use round limit before producing an answer',
    );
  });

  it("feeds tool failures back to the model and still completes verified work", async () => {
    const fragile: ToolDefinition<Record<string, never>> = {
      name: "fragile_tool",
      description: "Always fails",
      parameters: z.object({}),
      execute: async () => {
        throw new Error("upstream unavailable");
      },
    };
    const { service, runner, requests } = setup(
      [
        answer(
          plan([{ title: "Try tool", instruction: "Call fragile_tool once." }]),
        ),
        toolCall("fragile_tool", {}, "call-fail"),
        answer("The tool failed, so no data is available."),
        answer("VERDICT: PASS\nSUMMARY: Reported the tool failure honestly."),
      ],
      { registry: createToolRegistry([fragile]) },
    );
    const task = await createTask(service);

    await runner.tick();

    const toolResult = requests[2]!.messages[2]!.parts[0]!;
    expect(toolResult).toMatchObject({
      type: "toolResult",
      id: "call-fail",
      name: "fragile_tool",
      error: "Tool failed: upstream unavailable",
    });
    const detail = await service.getTask(OWNER_A, task.id);
    expect(detail.task.status).toBe("completed");
    expect(detail.steps[0]!.output).toBe(
      "The tool failed, so no data is available.",
    );
  });

  it("tolerates memory-context and notification failures", async () => {
    const memoryContext = vi.fn(async () => {
      throw new Error("memory database offline");
    });
    const notify = vi.fn(async () => {
      throw new Error("telegram unavailable");
    });
    const { service, runner, requests, logs } = setup(
      [
        answer(plan([{ title: "Simple step", instruction: "Return facts." }])),
        answer("Step output."),
        answer("VERDICT: PASS\nSUMMARY: Completed."),
      ],
      { memoryContext, notify },
    );
    const task = await createTask(service);

    await runner.tick();

    expect(memoryContext).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalled();
    expect(requests[0]!.messages[0]!.parts[0]).toMatchObject({ type: "text" });
    const prompt = requests[0]!.messages[0]!.parts[0]!;
    if (prompt.type === "text") {
      expect(prompt.text).not.toContain("Relevant saved business memory");
    }
    const detail = await service.getTask(OWNER_A, task.id);
    expect(detail.task.status).toBe("completed");
    const messages = parseLogs(logs).map((entry) => entry.message);
    expect(messages).toContain("task memory context unavailable");
    expect(messages).toContain("task notification failed");
  });
});

describe("task runner scheduling and lifecycle", () => {
  it("enqueues and executes due scheduled jobs on tick", async () => {
    const { service, runner, notifications, store } = setup([
      answer(
        plan([
          {
            title: "Run scheduled work",
            instruction: "Do the scheduled work.",
          },
        ]),
      ),
      answer("Scheduled work output."),
      answer("VERDICT: PASS\nSUMMARY: Scheduled work completed."),
    ]);
    const job = await service.createScheduledJob(OWNER_A, CHAT_ID, {
      name: "Daily check",
      objective: "Run the daily check with real tools.",
      recurrence: "once",
      next_run_at: "2027-01-02T11:00:00Z",
    });

    const result = await runner.tick();

    expect(result.claimed).toBe(true);
    expect(result.scheduledEnqueued).toBe(1);
    expect(result.taskId).toBeDefined();
    const jobAfter = (await store.getScheduledJob(OWNER_A, job.id))!;
    expect(jobAfter).toMatchObject({
      status: "completed",
      lastTaskId: result.taskId,
      lastRunAt: "2027-01-02T12:00:00.000Z",
    });
    const tasks = await service.listTasks(OWNER_A);
    expect(tasks).toHaveLength(1);
    const detail = await service.getTask(OWNER_A, result.taskId!);
    expect(detail.task).toMatchObject({
      status: "completed",
      chatId: CHAT_ID,
      title: "Daily check",
      objective: "Run the daily check with real tools.",
      idempotencyKey: `schedule:${job.id}:${Math.floor(Date.parse(job.nextRunAt) / 1000)}`,
    });
    expect(notifications.every((item) => item.chatId === CHAT_ID)).toBe(true);
    expect(notifications.at(-1)?.text).toContain(
      "Background task completed: Daily check",
    );
  });

  it("continues processing tasks when schedule claiming fails and handles task-claim errors", async () => {
    const scheduleFailure = setup(
      [
        answer(plan([{ title: "Step", instruction: "Do the work." }])),
        answer("Work output."),
        answer("VERDICT: PASS\nSUMMARY: Work completed."),
      ],
      {
        wrapStore: (base) => ({
          ...base,
          claimDueScheduledJobs: async () => {
            throw new DatabaseError("schema", {
              operation: "claimDueScheduledJobs",
              attempts: 1,
            });
          },
        }),
      },
    );
    const task = await createTask(scheduleFailure.service);
    const ran = await scheduleFailure.runner.tick();
    expect(ran).toEqual({
      claimed: true,
      taskId: task.id,
      scheduledEnqueued: 0,
    });
    expect(
      (await scheduleFailure.service.getTask(OWNER_A, task.id)).task.status,
    ).toBe("completed");
    expect(
      parseLogs(scheduleFailure.logs).some(
        (entry) => entry.message === "scheduled job claim failed",
      ),
    ).toBe(true);

    const claimFailure = setup([], {
      wrapStore: (base) => ({
        ...base,
        claimNextTask: async () => {
          throw new DatabaseError("connection", {
            operation: "claimNextTask",
            attempts: 1,
          });
        },
      }),
    });
    expect(await claimFailure.runner.tick()).toEqual({
      claimed: false,
      scheduledEnqueued: 0,
    });
    expect(
      parseLogs(claimFailure.logs).some(
        (entry) => entry.message === "task runner tick failed",
      ),
    ).toBe(true);
  });

  it("validates runner configuration bounds", () => {
    const base = {
      store: {
        claimDueScheduledJobs: async () => 0,
        claimNextTask: async () => null,
      } as unknown as TaskStore,
      provider: scriptedProvider().provider,
      registry: createToolRegistry([]),
      logger: createLogger({ level: "error", write: () => {} }),
      ownerId: OWNER_A,
      notify: async () => {},
    };
    expect(() => createTaskRunner({ ...base, pollIntervalMs: 50 })).toThrow(
      /pollIntervalMs/,
    );
    expect(() => createTaskRunner({ ...base, leaseMs: 500 })).toThrow(
      /leaseMs/,
    );
    expect(() => createTaskRunner({ ...base, maxSteps: 13 })).toThrow(
      /maxSteps/,
    );
    expect(() => createTaskRunner({ ...base, maxToolRounds: -1 })).toThrow(
      /maxToolRounds/,
    );
  });

  it("polls on an interval when started and stops cleanly", async () => {
    vi.useFakeTimers();
    try {
      const claimDueScheduledJobs = vi.fn(async () => 0);
      const claimNextTask = vi.fn(async () => null);
      const runner: TaskRunner = createTaskRunner({
        store: {
          claimDueScheduledJobs,
          claimNextTask,
        } as unknown as TaskStore,
        provider: scriptedProvider().provider,
        registry: createToolRegistry([]),
        logger: createLogger({ level: "error", write: () => {} }),
        ownerId: OWNER_A,
        notify: async () => {},
        pollIntervalMs: 100,
      });

      runner.start();
      runner.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(claimDueScheduledJobs).toHaveBeenCalledTimes(1);
      expect(claimNextTask).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(100);
      expect(claimDueScheduledJobs).toHaveBeenCalledTimes(2);
      expect(claimNextTask).toHaveBeenCalledTimes(2);

      runner.stop();
      await vi.advanceTimersByTimeAsync(300);
      expect(claimDueScheduledJobs).toHaveBeenCalledTimes(2);
      expect(claimNextTask).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});
