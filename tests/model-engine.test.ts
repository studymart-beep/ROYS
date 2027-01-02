import { describe, expect, it } from "vitest";
import { GeminiError } from "../src/ai/errors.js";
import type {
  GenerateContentParams,
  GeminiClient,
  GeminiModelInfo,
  GenerateContentResponseLike,
} from "../src/ai/gemini.js";
import {
  createGeminiEngine,
  __engineInternals,
  type GeminiEngineOptions,
} from "../src/ai/model-engine.js";
import {
  createInMemoryModelHealthStore,
  type ModelHealthRecord,
} from "../src/ai/model-health.js";
import { nextPacificMidnight } from "../src/ai/quota.js";
import type { GenerateRequest } from "../src/ai/types.js";
import { createLogger } from "../src/core/logger.js";

const START = Date.UTC(2027, 0, 2, 12, 0, 0);
const SECRET_KEY = "AIzaSySyntheticEngineKey_0123456789";

type ResponseSpec = GenerateContentResponseLike | Error;
type Responder = (
  params: GenerateContentParams,
  callIndex: number,
) => ResponseSpec;

interface ModelBehavior {
  textProbe?: ResponseSpec | Responder;
  toolProbe?: ResponseSpec | Responder;
  main?: ResponseSpec | Responder;
}

type RequestKind = "text_probe" | "tool_probe" | "main";

interface RecordedCall {
  model: string;
  kind: RequestKind;
  params: GenerateContentParams;
}

function model(
  name: string,
  supportedActions: string[] = ["generateContent"],
): GeminiModelInfo {
  return {
    name: `models/${name}`,
    displayName: name,
    description: `Test model ${name}`,
    supportedActions,
  };
}

function textResponse(text: string): GenerateContentResponseLike {
  return {
    candidates: [{ content: { parts: [{ text }] } }],
    usageMetadata: {
      promptTokenCount: 10,
      candidatesTokenCount: 5,
      totalTokenCount: 15,
    },
    modelVersion: "test-version",
  };
}

function toolProbeResponse(name = "roys_probe"): GenerateContentResponseLike {
  return {
    candidates: [
      {
        content: {
          parts: [{ functionCall: { name, args: {} } }],
        },
      },
    ],
    usageMetadata: { totalTokenCount: 5 },
  };
}

function httpError(status: number, body: unknown): Error {
  const message = typeof body === "string" ? body : JSON.stringify(body);
  return Object.assign(new Error(message), { status });
}

function quotaBody(options: {
  limit: number;
  description: string;
  quotaId: string;
  model: string;
  retryDelay?: string;
  retryInText?: string;
}): string {
  const message = `Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: ${String(options.limit)}, model: ${options.model}, description: ${options.description}${options.retryInText !== undefined ? `\nPlease retry in ${options.retryInText}.` : ""}`;
  return JSON.stringify({
    error: {
      code: 429,
      message,
      status: "RESOURCE_EXHAUSTED",
      details: [
        {
          "@type": "type.googleapis.com/google.rpc.QuotaFailure",
          violations: [
            {
              quotaId: options.quotaId,
              quotaMetric:
                "generativelanguage.googleapis.com/generate_content_free_tier_requests",
              description: options.description,
            },
          ],
        },
        ...(options.retryDelay !== undefined
          ? [
              {
                "@type": "type.googleapis.com/google.rpc.RetryInfo",
                retryDelay: options.retryDelay,
              },
            ]
          : []),
      ],
    },
  });
}

function paidOnlyError(modelName: string): Error {
  return httpError(
    429,
    quotaBody({
      limit: 0,
      description: "Paid tier requests per minute limit exceeded",
      quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier",
      model: modelName,
      retryDelay: "78830s",
    }),
  );
}

function rpmError(modelName: string, limit = 5, retryDelay = "30s"): Error {
  return httpError(
    429,
    quotaBody({
      limit,
      description: "Generate content requests per minute (RPM) limit exceeded",
      quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier",
      model: modelName,
      retryDelay,
    }),
  );
}

function rpdError(modelName: string, limit = 20): Error {
  return httpError(
    429,
    quotaBody({
      limit,
      description: "Generate content requests per day (RPD) limit exceeded",
      quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier",
      model: modelName,
    }),
  );
}

function sequence(...items: ResponseSpec[]): Responder {
  let index = 0;
  return (_params, callIndex) => {
    const item = items[Math.min(index, items.length - 1)];
    index += 1;
    if (item === undefined) throw new Error("sequence exhausted");
    void callIndex;
    return item;
  };
}

function resolveSpec(
  spec: ResponseSpec | Responder,
  params: GenerateContentParams,
  callIndex: number,
): GenerateContentResponseLike {
  const value = typeof spec === "function" ? spec(params, callIndex) : spec;
  if (value instanceof Error) throw value;
  return value;
}

function requestKind(params: GenerateContentParams): RequestKind {
  const config = params.config ?? {};
  const tools = config.tools as
    Array<{ functionDeclarations?: Array<{ name?: string }> }> | undefined;
  const hasProbeTool = tools?.some((tool) =>
    tool.functionDeclarations?.some(
      (declaration) => declaration.name === "roys_probe",
    ),
  );
  if (hasProbeTool === true) return "tool_probe";
  if (
    typeof config.systemInstruction === "string" &&
    config.systemInstruction.includes("capability probe")
  ) {
    return "text_probe";
  }
  return "main";
}

function createFakeClient(
  catalog: GeminiModelInfo[],
  behaviors: Record<string, ModelBehavior> = {},
) {
  const calls: RecordedCall[] = [];
  const counters = new Map<string, number>();

  const client: GeminiClient = {
    models: {
      async list() {
        const entries = [...catalog];
        return {
          async *[Symbol.asyncIterator]() {
            for (const entry of entries) yield entry;
          },
        };
      },
      async generateContent(params) {
        const modelName = params.model;
        const kind = requestKind(params);
        calls.push({ model: modelName, kind, params });
        const key = `${modelName}:${kind}`;
        const callIndex = counters.get(key) ?? 0;
        counters.set(key, callIndex + 1);
        const behavior = behaviors[modelName] ?? {};
        if (kind === "text_probe") {
          if (behavior.textProbe !== undefined) {
            return resolveSpec(behavior.textProbe, params, callIndex);
          }
          return textResponse("OK");
        }
        if (kind === "tool_probe") {
          if (behavior.toolProbe !== undefined) {
            return resolveSpec(behavior.toolProbe, params, callIndex);
          }
          return toolProbeResponse();
        }
        if (behavior.main !== undefined) {
          return resolveSpec(behavior.main, params, callIndex);
        }
        return textResponse(`answer from ${modelName}`);
      },
    },
  };

  const mainCalls = (modelName?: string) =>
    calls.filter(
      (call) =>
        call.kind === "main" &&
        (modelName === undefined || call.model === modelName),
    );
  const probeCalls = (modelName?: string) =>
    calls.filter(
      (call) =>
        call.kind !== "main" &&
        (modelName === undefined || call.model === modelName),
    );

  return { client, calls, mainCalls, probeCalls };
}

function textRequest(
  text = "hello",
  overrides: Partial<GenerateRequest> = {},
): GenerateRequest {
  return {
    systemInstruction: "You are ROYS.",
    messages: [{ role: "user", parts: [{ type: "text", text }] }],
    tools: [],
    ...overrides,
  };
}

function toolRequest(text = "what time is it?"): GenerateRequest {
  return textRequest(text, {
    tools: [
      {
        name: "get_current_time",
        description: "Returns the current time.",
        parametersJsonSchema: { type: "object", properties: {} },
      },
    ],
  });
}

function setup(options: {
  models: GeminiModelInfo[];
  behaviors?: Record<string, ModelBehavior>;
  engine?: Partial<GeminiEngineOptions>;
  start?: number;
}) {
  let current = options.start ?? START;
  const logs: string[] = [];
  const sleeps: number[] = [];
  const logger = createLogger({
    level: "debug",
    write: (line) => logs.push(line),
  });
  const fake = createFakeClient(options.models, options.behaviors);
  const engine = createGeminiEngine({
    apiKey: SECRET_KEY,
    logger,
    client: fake.client,
    autoRefresh: false,
    verifyInBackground: false,
    now: () => current,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0,
    ...options.engine,
  });
  const parsedLogs = () =>
    logs.map((line) => JSON.parse(line) as Record<string, unknown>);
  return {
    engine,
    fake,
    logs,
    parsedLogs,
    sleeps,
    advance(ms: number) {
      current += ms;
    },
    current() {
      return current;
    },
  };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return error;
  }
}

describe("dynamic Gemini model engine", () => {
  it("discovers models via models.list and verifies eligibility, text and tool support", async () => {
    const ctx = setup({
      models: [
        model("gemini-free-pro"),
        model("gemini-paid-pro"),
        model("gemini-textonly-lite"),
        model("gemini-no-text"),
        model("gemini-image-preview"),
        model("gemini-embedding", ["embedContent"]),
        model("gemini-missing"),
      ],
      behaviors: {
        "gemini-paid-pro": { textProbe: paidOnlyError("gemini-paid-pro") },
        "gemini-textonly-lite": {
          toolProbe: httpError(
            400,
            "Function calling is not supported for this model.",
          ),
        },
        "gemini-no-text": { textProbe: textResponse("") },
        "gemini-missing": {
          textProbe: httpError(404, "models/gemini-missing is not found"),
        },
      },
    });

    await ctx.engine.initialize();
    await ctx.engine.flush();

    const report = ctx.engine.getModelHealthReport();
    expect(report.summary).toMatchObject({
      discovered: 7,
      eligible: 2,
      inPool: 2,
      available: 2,
      unverified: 0,
      ineligible: 5,
    });
    expect(report.models.map((entry) => entry.model)).toEqual([
      "gemini-embedding",
      "gemini-free-pro",
      "gemini-image-preview",
      "gemini-missing",
      "gemini-no-text",
      "gemini-paid-pro",
      "gemini-textonly-lite",
    ]);

    const byName = new Map(report.models.map((entry) => [entry.model, entry]));
    expect(byName.get("gemini-free-pro")).toMatchObject({
      freeTierEligibility: "eligible",
      status: "available",
      inPool: true,
      capabilities: { text: true, functionCalling: true },
    });
    expect(byName.get("gemini-textonly-lite")).toMatchObject({
      freeTierEligibility: "eligible",
      status: "available",
      inPool: true,
      capabilities: { text: true, functionCalling: false },
    });
    expect(byName.get("gemini-paid-pro")).toMatchObject({
      freeTierEligibility: "ineligible",
      eligibilityReason: "paid_only_zero_free_tier_quota",
      status: "disabled",
      inPool: false,
    });
    expect(byName.get("gemini-image-preview")).toMatchObject({
      freeTierEligibility: "ineligible",
      eligibilityReason: "not_a_text_chat_model",
    });
    expect(byName.get("gemini-embedding")).toMatchObject({
      freeTierEligibility: "ineligible",
      eligibilityReason: "not_a_text_chat_model",
    });
    expect(byName.get("gemini-no-text")).toMatchObject({
      freeTierEligibility: "ineligible",
      eligibilityReason: "no_text_output",
    });
    expect(byName.get("gemini-missing")).toMatchObject({
      freeTierEligibility: "ineligible",
      eligibilityReason: "model_not_available_to_project",
    });

    // Non-chat models are never probed.
    expect(ctx.fake.probeCalls("gemini-image-preview")).toHaveLength(0);
    expect(ctx.fake.probeCalls("gemini-embedding")).toHaveLength(0);

    const plain = await ctx.engine.generate(textRequest("hi"));
    expect(plain.modelUsed).toBe("gemini-free-pro");
    expect(plain.text).toBe("answer from gemini-free-pro");

    const withTools = await ctx.engine.generate(toolRequest());
    expect(withTools.modelUsed).toBe("gemini-free-pro");
    expect(ctx.engine.getActiveModel()).toBe("gemini-free-pro");

    const formatted = ctx.engine.formatModelHealthReport();
    expect(formatted).toContain("ROYS Gemini model health");
    expect(formatted).toContain("gemini-paid-pro");
    expect(formatted).not.toContain(SECRET_KEY);
  });

  it("fails over on an RPM 429 and avoids calling the exhausted model again", async () => {
    const ctx = setup({
      models: [model("gemini-a-pro"), model("gemini-b-lite")],
      behaviors: {
        "gemini-a-pro": {
          main: sequence(rpmError("gemini-a-pro", 5, "30s")),
        },
      },
    });
    await ctx.engine.initialize();

    const first = await ctx.engine.generate(textRequest());
    expect(first.modelUsed).toBe("gemini-b-lite");
    expect(first.text).toBe("answer from gemini-b-lite");
    expect(ctx.fake.mainCalls("gemini-a-pro")).toHaveLength(1);
    expect(ctx.fake.mainCalls("gemini-b-lite")).toHaveLength(1);

    const report = ctx.engine.getModelHealthReport();
    const a = report.models.find((entry) => entry.model === "gemini-a-pro")!;
    expect(a.status).toBe("quota_exhausted");
    expect(a.available).toBe(false);
    expect(a.failures).toBe(1);
    expect(a.lastError).toMatchObject({
      code: "rate_limited",
      status: 429,
      reason: "quota_rpm",
      quotaScopes: ["rpm"],
    });
    expect(a.cooldownRemainingMs).toBe(31_000);
    expect(a.quota.learnedLimits).toEqual({ rpm: 5 });

    const second = await ctx.engine.generate(textRequest());
    expect(second.modelUsed).toBe("gemini-b-lite");
    expect(ctx.fake.mainCalls("gemini-a-pro")).toHaveLength(1);
    expect(ctx.fake.mainCalls("gemini-b-lite")).toHaveLength(2);
  });

  it("cools a daily-quota 429 until the next Pacific midnight", async () => {
    const ctx = setup({
      models: [model("gemini-a-pro"), model("gemini-b-lite")],
      behaviors: {
        "gemini-a-pro": { main: sequence(rpdError("gemini-a-pro", 20)) },
      },
    });
    await ctx.engine.initialize();

    const result = await ctx.engine.generate(textRequest());
    expect(result.modelUsed).toBe("gemini-b-lite");

    const a = ctx.engine
      .getModelHealthReport()
      .models.find((entry) => entry.model === "gemini-a-pro")!;
    const expected = nextPacificMidnight(START) + 1000;
    expect(a.cooldownUntil).toBe(new Date(expected).toISOString());
    expect(a.quota.learnedLimits).toEqual({ rpd: 20 });
    expect(a.lastError?.quotaScopes).toEqual(["rpd"]);
  });

  it("fails over on 503, then recovers after cooldown with exponential backoff", async () => {
    const ctx = setup({
      models: [model("gemini-only-pro")],
      behaviors: {
        "gemini-only-pro": {
          main: sequence(
            httpError(503, "Service unavailable"),
            httpError(503, "Service unavailable"),
            textResponse("recovered"),
          ),
        },
      },
    });
    await ctx.engine.initialize();

    const first = await rejection(ctx.engine.generate(textRequest()));
    expect(first).toBeInstanceOf(GeminiError);
    expect((first as GeminiError).code).toBe("all_models_unavailable");
    expect((first as GeminiError).triedModels).toEqual(["gemini-only-pro"]);
    let record = ctx.engine
      .getModelHealthReport()
      .models.find((entry) => entry.model === "gemini-only-pro")!;
    expect(record.status).toBe("cooling_down");
    expect(record.cooldownRemainingMs).toBe(60_000);
    expect(record.failures).toBe(1);
    expect(record.consecutiveFailures).toBe(1);

    ctx.advance(61_000);
    const second = await rejection(ctx.engine.generate(textRequest()));
    expect((second as GeminiError).code).toBe("all_models_unavailable");
    record = ctx.engine
      .getModelHealthReport()
      .models.find((entry) => entry.model === "gemini-only-pro")!;
    expect(record.failures).toBe(2);
    expect(record.consecutiveFailures).toBe(2);
    // Second consecutive failure doubles the cooldown (60s -> 120s).
    expect(record.cooldownRemainingMs).toBe(120_000);
    expect(ctx.engine.getModelHealthReport().models[0]?.status).toBe(
      "cooling_down",
    );

    ctx.advance(121_000);
    const third = await ctx.engine.generate(textRequest());
    expect(third.text).toBe("recovered");
    expect(third.modelUsed).toBe("gemini-only-pro");
    record = ctx.engine
      .getModelHealthReport()
      .models.find((entry) => entry.model === "gemini-only-pro")!;
    expect(record.status).toBe("available");
    expect(record.available).toBe(true);
    expect(record.successes).toBe(1);
    expect(record.consecutiveFailures).toBe(0);
    expect(record.cooldownUntil).toBeUndefined();
    expect(ctx.fake.mainCalls("gemini-only-pro")).toHaveLength(3);
  });

  it("retries a 500 once on the same model before failing over", async () => {
    const successCtx = setup({
      models: [model("gemini-a-pro")],
      behaviors: {
        "gemini-a-pro": {
          main: sequence(
            httpError(500, "Internal error"),
            textResponse("retried ok"),
          ),
        },
      },
      engine: { baseRetryDelayMs: 100 },
    });
    await successCtx.engine.initialize();
    const success = await successCtx.engine.generate(textRequest());
    expect(success.text).toBe("retried ok");
    expect(success.modelUsed).toBe("gemini-a-pro");
    expect(successCtx.fake.mainCalls("gemini-a-pro")).toHaveLength(2);
    expect(successCtx.sleeps).toEqual([100]);
    expect(successCtx.engine.getModelHealthReport().models[0]?.failures).toBe(
      0,
    );

    const failoverCtx = setup({
      models: [model("gemini-a-pro"), model("gemini-b-lite")],
      behaviors: {
        "gemini-a-pro": {
          main: sequence(
            httpError(500, "Internal error"),
            httpError(500, "Internal error"),
          ),
        },
      },
      engine: { baseRetryDelayMs: 50 },
    });
    await failoverCtx.engine.initialize();
    const failover = await failoverCtx.engine.generate(textRequest());
    expect(failover.modelUsed).toBe("gemini-b-lite");
    expect(failoverCtx.fake.mainCalls("gemini-a-pro")).toHaveLength(2);
    expect(failoverCtx.fake.mainCalls("gemini-b-lite")).toHaveLength(1);
    expect(failoverCtx.sleeps).toEqual([50]);
    const a = failoverCtx.engine
      .getModelHealthReport()
      .models.find((entry) => entry.model === "gemini-a-pro")!;
    expect(a.status).toBe("cooling_down");
    expect(a.lastError).toMatchObject({
      code: "server_error",
      status: 500,
      reason: "http_500",
    });
  });

  it("removes a 404 model from the pool and fails over", async () => {
    const ctx = setup({
      models: [model("gemini-a-pro"), model("gemini-b-lite")],
      behaviors: {
        "gemini-a-pro": {
          main: sequence(httpError(404, "models/gemini-a-pro is not found")),
        },
      },
    });
    await ctx.engine.initialize();

    const result = await ctx.engine.generate(textRequest());
    expect(result.modelUsed).toBe("gemini-b-lite");

    const a = ctx.engine
      .getModelHealthReport()
      .models.find((entry) => entry.model === "gemini-a-pro")!;
    expect(a.freeTierEligibility).toBe("ineligible");
    expect(a.eligibilityReason).toBe("model_not_available_to_project");
    expect(a.inPool).toBe(false);
    expect(a.available).toBe(false);
    expect(a.lastError).toMatchObject({
      code: "invalid_request",
      status: 404,
      reason: "model_not_available_to_project",
    });

    await ctx.engine.generate(textRequest());
    expect(ctx.fake.mainCalls("gemini-a-pro")).toHaveLength(1);
  });

  it("fails over when a model rejects tools, keeps it for text-only use, and does not retry it for tools", async () => {
    const ctx = setup({
      models: [model("gemini-a-pro"), model("gemini-b-lite")],
      behaviors: {
        "gemini-a-pro": {
          main: sequence(
            httpError(400, "Function calling is not supported for this model."),
            textResponse("text only answer"),
          ),
        },
      },
      engine: { preferredModel: "gemini-a-pro" },
    });
    await ctx.engine.initialize();

    const withTools = await ctx.engine.generate(toolRequest());
    expect(withTools.modelUsed).toBe("gemini-b-lite");

    let a = ctx.engine
      .getModelHealthReport()
      .models.find((entry) => entry.model === "gemini-a-pro")!;
    expect(a.freeTierEligibility).toBe("eligible");
    expect(a.inPool).toBe(true);
    expect(a.status).toBe("available");
    expect(a.capabilities.functionCalling).toBe(false);
    expect(a.lastError).toMatchObject({
      code: "invalid_request",
      reason: "function_calling_unsupported",
    });

    await ctx.engine.generate(toolRequest());
    expect(ctx.fake.mainCalls("gemini-a-pro")).toHaveLength(1);
    expect(ctx.fake.mainCalls("gemini-b-lite")).toHaveLength(2);

    const noTools = await ctx.engine.generate(textRequest());
    expect(noTools.modelUsed).toBe("gemini-a-pro");
    expect(noTools.text).toBe("text only answer");
    expect(ctx.fake.mainCalls("gemini-a-pro")).toHaveLength(2);
    a = ctx.engine
      .getModelHealthReport()
      .models.find((entry) => entry.model === "gemini-a-pro")!;
    expect(a.successes).toBe(1);
  });

  it("throws a clear all-models-unavailable error with safe diagnostics when every model fails", async () => {
    const ctx = setup({
      models: [model("gemini-a-pro"), model("gemini-b-lite")],
      behaviors: {
        "gemini-a-pro": { main: sequence(rpmError("gemini-a-pro")) },
        "gemini-b-lite": {
          main: sequence(httpError(503, "Service unavailable")),
        },
      },
    });
    await ctx.engine.initialize();

    const error = await rejection(ctx.engine.generate(textRequest()));
    expect(error).toBeInstanceOf(GeminiError);
    const geminiError = error as GeminiError;
    expect(geminiError.code).toBe("all_models_unavailable");
    expect(geminiError.attempts).toBe(2);
    expect(geminiError.triedModels).toEqual(["gemini-a-pro", "gemini-b-lite"]);
    expect(geminiError.reason).toContain("gemini-a-pro:quota_rpm");
    expect(geminiError.reason).toContain(
      "gemini-b-lite:temporarily_unavailable",
    );
    expect(geminiError.message).toContain("No eligible free Gemini model");

    const failureLog = ctx
      .parsedLogs()
      .find(
        (line) =>
          line.message === "all eligible free Gemini models unavailable",
      );
    expect(failureLog?.attempts).toBe(2);
    expect(failureLog?.triedModels).toEqual(["gemini-a-pro", "gemini-b-lite"]);
    expect(Array.isArray(failureLog?.models)).toBe(true);
    expect(ctx.logs.join("\n")).not.toContain(SECRET_KEY);
  });

  it("does not fail over on a genuinely invalid request", async () => {
    const ctx = setup({
      models: [model("gemini-a-pro"), model("gemini-b-lite")],
      behaviors: {
        "gemini-a-pro": {
          main: sequence(
            httpError(400, "Request contains an invalid argument."),
          ),
        },
      },
    });
    await ctx.engine.initialize();

    const error = await rejection(ctx.engine.generate(textRequest()));
    expect(error).toBeInstanceOf(GeminiError);
    expect((error as GeminiError).code).toBe("invalid_request");
    expect((error as GeminiError).status).toBe(400);
    expect((error as GeminiError).triedModels).toEqual(["gemini-a-pro"]);
    expect(ctx.fake.mainCalls("gemini-b-lite")).toHaveLength(0);
  });

  it("preserves full conversation context and thought signatures when failing over", async () => {
    const ctx = setup({
      models: [model("gemini-a-pro"), model("gemini-b-lite")],
      behaviors: {
        "gemini-a-pro": { main: sequence(rpmError("gemini-a-pro")) },
      },
    });
    await ctx.engine.initialize();

    const request: GenerateRequest = {
      systemInstruction: "You are ROYS.",
      messages: [
        { role: "user", parts: [{ type: "text", text: "My budget is 500k." }] },
        {
          role: "model",
          parts: [
            {
              type: "toolCall",
              name: "remember_memory",
              args: { content: "budget 500k" },
              thoughtSignature: "sig-abc-123",
            },
          ],
        },
        {
          role: "user",
          parts: [
            {
              type: "toolResult",
              name: "remember_memory",
              output: '{"saved":true}',
            },
          ],
        },
        { role: "user", parts: [{ type: "text", text: "What next?" }] },
      ],
      tools: [
        {
          name: "remember_memory",
          description: "Saves a memory.",
          parametersJsonSchema: { type: "object", properties: {} },
        },
      ],
      taskHint: "reasoning",
    };

    const result = await ctx.engine.generate(request);
    expect(result.modelUsed).toBe("gemini-b-lite");
    const bCall = ctx.fake.mainCalls("gemini-b-lite")[0]!;
    expect(bCall.params.contents).toEqual([
      { role: "user", parts: [{ text: "My budget is 500k." }] },
      {
        role: "model",
        parts: [
          {
            functionCall: {
              name: "remember_memory",
              args: { content: "budget 500k" },
            },
            thoughtSignature: "sig-abc-123",
          },
        ],
      },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              name: "remember_memory",
              response: { output: '{"saved":true}' },
            },
          },
        ],
      },
      { role: "user", parts: [{ text: "What next?" }] },
    ]);
  });

  it("persists health state and reuses it across engine restarts without reprobing fresh models", async () => {
    const store = createInMemoryModelHealthStore();
    const first = setup({
      models: [model("gemini-a-pro"), model("gemini-b-lite")],
      behaviors: {
        "gemini-a-pro": { main: sequence(rpmError("gemini-a-pro")) },
      },
      engine: { healthStore: store },
    });
    await first.engine.initialize();
    const result = await first.engine.generate(textRequest());
    expect(result.modelUsed).toBe("gemini-b-lite");
    await first.engine.flush();

    const saved = store.snapshot();
    const savedA = saved.find((record) => record.model === "gemini-a-pro")!;
    expect(savedA.status).toBe("quota_exhausted");
    expect(savedA.quota.learnedLimits).toEqual({ rpm: 5 });
    expect(
      saved.find((record) => record.model === "gemini-b-lite")?.successes,
    ).toBe(1);

    const second = setup({
      models: [model("gemini-a-pro"), model("gemini-b-lite")],
      engine: { healthStore: store },
      start: first.current(),
    });
    await second.engine.initialize();
    // Fresh eligible verification is reused from persisted state.
    expect(second.fake.probeCalls()).toHaveLength(0);
    const reused = await second.engine.generate(textRequest());
    expect(reused.modelUsed).toBe("gemini-b-lite");
    expect(second.fake.mainCalls("gemini-a-pro")).toHaveLength(0);
  });

  it("handles discovery failures from models.list and suppresses secret leaks", async () => {
    const logs: string[] = [];
    const logger = createLogger({
      level: "debug",
      write: (line) => logs.push(line),
    });
    const client: GeminiClient = {
      models: {
        async list() {
          throw httpError(401, `API key ${SECRET_KEY} is invalid or expired`);
        },
        async generateContent() {
          return textResponse("should not be called");
        },
      },
    };
    const engine = createGeminiEngine({
      apiKey: SECRET_KEY,
      logger,
      client,
      autoRefresh: false,
      verifyInBackground: false,
      now: () => START,
    });
    await engine.initialize();

    const error = await rejection(engine.generate(textRequest()));
    expect(error).toBeInstanceOf(GeminiError);
    expect((error as GeminiError).code).toBe("unauthenticated");
    // Discovery failures are logged as structured metadata, never raw bodies.
    expect(logs.join("\n")).not.toContain(SECRET_KEY);
    expect(engine.getModelHealthReport().summary.discovered).toBe(0);
  });

  it("refreshes the dynamic catalogue as models are added and removed", async () => {
    const catalog = [model("gemini-a-pro")];
    const ctx = setup({
      models: catalog,
      engine: { preferredModel: "gemini-b-lite" },
    });
    await ctx.engine.initialize();
    expect((await ctx.engine.generate(textRequest("hi"))).modelUsed).toBe(
      "gemini-a-pro",
    );

    catalog.push(model("gemini-b-lite"));
    await ctx.engine.refreshModels({
      force: true,
      waitForVerification: true,
    });
    expect(ctx.engine.getModelHealthReport().summary.eligible).toBe(2);
    const fast = await ctx.engine.generate(
      textRequest("hi", { taskHint: "fast" }),
    );
    expect(fast.modelUsed).toBe("gemini-b-lite");

    catalog.splice(0, catalog.length, model("gemini-b-lite"));
    await ctx.engine.refreshModels({
      force: true,
      waitForVerification: true,
    });
    const report = ctx.engine.getModelHealthReport();
    const a = report.models.find((entry) => entry.model === "gemini-a-pro")!;
    expect(a.freeTierEligibility).toBe("ineligible");
    expect(a.eligibilityReason).toBe("not_in_current_catalogue");
    expect(a.inPool).toBe(false);
    expect((await ctx.engine.generate(textRequest())).modelUsed).toBe(
      "gemini-b-lite",
    );
  });

  it("restores daily quota counters only on a new Pacific quota day", async () => {
    const persisted: ModelHealthRecord = {
      model: "gemini-a-pro",
      discoveredAt: START - 1000,
      lastDiscoveredAt: START - 1000,
      lastCheckedAt: START - 1000,
      lastVerifiedAt: START - 1000,
      eligibility: "eligible",
      capabilities: { text: true, functionCalling: true },
      status: "available",
      inPool: true,
      consecutiveFailures: 0,
      successes: 0,
      failures: 0,
      quota: {
        learnedLimits: { rpd: 2 },
        dailyDate: "2027-01-02",
        dailyRequests: 2,
        dailyTokens: 0,
      },
    };
    const store = createInMemoryModelHealthStore([persisted]);
    const sameDay = setup({
      models: [model("gemini-a-pro")],
      engine: { healthStore: store },
    });
    await sameDay.engine.initialize();
    const blocked = await rejection(sameDay.engine.generate(textRequest()));
    expect((blocked as GeminiError).code).toBe("all_models_unavailable");
    expect(sameDay.fake.mainCalls("gemini-a-pro")).toHaveLength(0);
    expect(sameDay.engine.getModelHealthReport().models[0]?.status).toBe(
      "quota_exhausted",
    );

    const nextDayStart = Date.UTC(2027, 0, 3, 8, 0, 1);
    const nextDay = setup({
      models: [model("gemini-a-pro")],
      engine: { healthStore: store },
      start: nextDayStart,
    });
    await nextDay.engine.initialize();
    const result = await nextDay.engine.generate(textRequest());
    expect(result.modelUsed).toBe("gemini-a-pro");
    expect(
      nextDay.engine.getModelHealthReport().models[0]?.quota,
    ).toMatchObject({
      dailyDate: "2027-01-03",
      dailyRequests: 1,
    });
  });
});

describe("engine internals", () => {
  it("filters non-chat families and scores task hints", () => {
    expect(
      __engineInternals.isLikelyTextChatModel(model("gemini-3.8-flash")),
    ).toBe(true);
    expect(
      __engineInternals.isLikelyTextChatModel(model("gemini-2.5-flash-image")),
    ).toBe(false);
    expect(
      __engineInternals.isLikelyTextChatModel(model("gemini-embedding-001")),
    ).toBe(false);
    expect(
      __engineInternals.isLikelyTextChatModel({
        ...model("gemini-embedding", ["embedContent"]),
      }),
    ).toBe(false);

    const fastRecord = (): ModelHealthRecord => ({
      model: "gemini-3.5-flash-lite",
      discoveredAt: START,
      lastDiscoveredAt: START,
      eligibility: "eligible",
      capabilities: { text: true, functionCalling: true },
      status: "available",
      inPool: true,
      consecutiveFailures: 0,
      successes: 0,
      failures: 0,
      quota: {},
    });
    const reasoningRecord = (): ModelHealthRecord => ({
      ...fastRecord(),
      model: "gemini-3.8-pro",
    });
    expect(__engineInternals.inferTier(fastRecord())).toBe("fast");
    expect(__engineInternals.inferTier(reasoningRecord())).toBe("reasoning");
    expect(
      __engineInternals.scoreRecord(fastRecord(), "fast", START, undefined),
    ).toBeGreaterThan(
      __engineInternals.scoreRecord(
        reasoningRecord(),
        "fast",
        START,
        undefined,
      ),
    );
    expect(
      __engineInternals.scoreRecord(
        reasoningRecord(),
        "reasoning",
        START,
        undefined,
      ),
    ).toBeGreaterThan(
      __engineInternals.scoreRecord(
        fastRecord(),
        "reasoning",
        START,
        undefined,
      ),
    );
  });
});
