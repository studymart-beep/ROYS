import type { Logger } from "../core/logger.js";
import {
  buildGenerateContentParams,
  createGeminiSdkClient,
  parseGenerateResponse,
  type GeminiClient,
  type GeminiModelInfo,
} from "./gemini.js";
import {
  allModelsUnavailableError,
  classifyModelFailure,
  type ModelFailure,
} from "./model-errors.js";
import {
  buildModelHealthReport,
  createInMemoryModelHealthStore,
  deriveOperationalStatus,
  formatModelHealthReport,
  isModelAvailable,
  type ModelHealthRecord,
  type ModelHealthReport,
  type ModelHealthStore,
} from "./model-health.js";
import {
  nextPacificMidnight,
  pacificDateKey,
  type QuotaScope,
} from "./quota.js";
import { GeminiError } from "./errors.js";
import type {
  AiProvider,
  GenerateRequest,
  GenerateResult,
  TaskHint,
  ToolDeclaration,
} from "./types.js";

/**
 * Dynamic multi-model Gemini engine.
 *
 * - Discovers every model accessible to the configured API key via models.list
 * - Probes candidates to verify free-tier eligibility, text output and
 *   function-calling support (paid-only models report zero free-tier quota)
 * - Keeps a ranked dynamic pool (capability, task hint, health, latency)
 * - On 429 parses RPM/TPM/RPD/TPD quotas, cools the model and fails over
 * - On 503 marks temporarily unavailable; 500s retry with backoff then fail over
 * - On 404 / capability 400 removes the model from the pool and fails over
 * - Persists health/quota state and never exposes credentials
 * - Raises a clear temporary-unavailability error when everything is exhausted
 */

export interface GeminiEngineOptions {
  apiKey: string;
  logger: Logger;
  /** Optional preference hint only - never a single point of failure. */
  preferredModel?: string;
  /** Per-request timeout. Default 45s. */
  timeoutMs?: number;
  /** Longer timeout for discovery probes. Default 80s. */
  probeTimeoutMs?: number;
  /** Total time budget for trying models on one request. Default 50s. */
  requestBudgetMs?: number;
  /** Maximum models tried per request. Default 30. */
  maxModelsPerRequest?: number;
  /** Extra same-model attempts for transient 5xx (500/502/504). Default 1. */
  maxRetriesPerModel?: number;
  /** Base delay for controlled retries. Default 250ms. */
  baseRetryDelayMs?: number;
  /** Periodic catalogue refresh. Default 30 minutes. */
  discoveryIntervalMs?: number;
  /** Minimum spacing between forced catalogue refreshes. Default 30s. */
  minRefreshIntervalMs?: number;
  /** How long a verification result is trusted. Default 24h. */
  verificationTtlMs?: number;
  /** Background verification concurrency. Default 4. */
  verificationConcurrency?: number;
  /** Set false in tests to await verification during initialize/refresh. */
  verifyInBackground?: boolean;
  /** Test seams. */
  client?: GeminiClient;
  healthStore?: ModelHealthStore;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** Disable timers (tests). */
  autoRefresh?: boolean;
}

export interface GeminiEngine extends AiProvider {
  initialize(): Promise<void>;
  start(): void;
  stop(): void;
  refreshModels(options?: {
    force?: boolean;
    waitForVerification?: boolean;
  }): Promise<void>;
  getModelHealthReport(): ModelHealthReport;
  formatModelHealthReport(): string;
  getActiveModel(): string | null;
  /** Await queued health persistence writes (tests / shutdown). */
  flush(): Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 45_000;
const DEFAULT_PROBE_TIMEOUT_MS = 80_000;
const DEFAULT_REQUEST_BUDGET_MS = 50_000;
const DEFAULT_MAX_MODELS_PER_REQUEST = 30;
const DEFAULT_MAX_RETRIES_PER_MODEL = 1;
const DEFAULT_BASE_RETRY_DELAY_MS = 250;
const DEFAULT_DISCOVERY_INTERVAL_MS = 30 * 60 * 1000;
const DEFAULT_MIN_REFRESH_INTERVAL_MS = 30_000;
const DEFAULT_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_VERIFICATION_CONCURRENCY = 4;
const TRANSIENT_COOLDOWN_CAP_MS = 30 * 60 * 1000;

const NON_CHAT_PATTERN =
  /(?:^|[-_.\s])(tts|text[- ]?to[- ]?speech|image|nano[- ]?banana|lyria|embedding|transcribe|native[- ]?audio|live|genie|decision|aqa|computer[- ]?use|deep[- ]?research|antigravity)(?:$|[-_.\s0-9])/i;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function normalizeModelId(name: string): string {
  return name.replace(/^models\//, "").trim();
}

function methodsOf(info: GeminiModelInfo): string[] {
  const raw = info.supportedActions ?? info.supportedGenerationMethods ?? [];
  return raw.filter((method): method is string => typeof method === "string");
}

function isLikelyTextChatModel(info: GeminiModelInfo): boolean {
  const id = normalizeModelId(info.name ?? "");
  if (id.length === 0) return false;
  if (!methodsOf(info).includes("generateContent")) return false;
  const haystack = `${id} ${info.displayName ?? ""} ${info.description ?? ""}`;
  if (NON_CHAT_PATTERN.test(haystack)) return false;
  return true;
}

type ModelTier = "reasoning" | "balanced" | "fast";

function inferTier(record: ModelHealthRecord): ModelTier {
  const id = record.model.toLowerCase();
  if (
    /(?:^|[-_.])(lite|gemma|mini|small|tiny|efficient)(?:$|[-_.\d])/.test(id)
  ) {
    return "fast";
  }
  if (
    /(?:^|[-_.])(helium|hydrogen|carbon|neon|argon|pro|ultra|max|reason|opus)(?:$|[-_.\d])/.test(
      id,
    )
  ) {
    return "reasoning";
  }
  return "balanced";
}

function inferGeneration(record: ModelHealthRecord): number {
  const match = /gemini-(\d+(?:\.\d+)?)/.exec(record.model);
  if (match?.[1] !== undefined) {
    const value = Number(match[1]);
    if (Number.isFinite(value)) return value;
  }
  return 3;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function scoreRecord(
  record: ModelHealthRecord,
  taskHint: TaskHint,
  now: number,
  preferredModel: string | undefined,
): number {
  const tier = inferTier(record);
  const generation = inferGeneration(record);
  let score = 0;

  if (taskHint === "reasoning") {
    if (tier === "reasoning") score += 3;
    else if (tier === "balanced") score += 1.6;
    else score += 0.3;
  } else if (taskHint === "fast") {
    if (tier === "fast") score += 3;
    else if (tier === "balanced") score += 1.3;
    else score += 0.2;
  } else if (tier === "balanced") score += 2;
  else if (tier === "reasoning") score += 1.7;
  else score += 1.4;

  score += clamp(generation, 0, 10) * 0.15;

  const lowerId = record.model.toLowerCase();
  if (lowerId.includes("preview")) score -= 0.15;
  if (/(robotics|computer|research)/.test(lowerId)) score -= 0.75;

  if (record.latencyMs !== undefined) {
    const latencyScore =
      taskHint === "fast"
        ? clamp((3000 - record.latencyMs) / 1500, -0.75, 2)
        : clamp((8000 - record.latencyMs) / 6000, -1, 0.9);
    score += latencyScore;
  }

  score -= record.consecutiveFailures * 0.75;
  if (
    record.lastError !== undefined &&
    now - record.lastError.at < 5 * 60 * 1000
  ) {
    score -= 0.25;
  }
  if (preferredModel !== undefined && record.model === preferredModel) {
    score += 1;
  }
  return score;
}

interface ProbeOutcome {
  ok: boolean;
  parsed?: ReturnType<typeof parseGenerateResponse>;
  latencyMs: number;
  failure?: ModelFailure;
}

interface EngineState {
  records: Map<string, ModelHealthRecord>;
  recentRequests: Map<string, number[]>;
  recentTokenEvents: Map<string, Array<{ at: number; tokens: number }>>;
  verificationInFlight: Map<string, Promise<void>>;
  persistTasks: Set<Promise<void>>;
}

function createTextProbeRequest(): GenerateRequest {
  return {
    systemInstruction:
      "You are a capability probe. Reply with the single word OK.",
    messages: [
      { role: "user", parts: [{ type: "text", text: "Reply with OK." }] },
    ],
    tools: [],
    taskHint: "fast",
  };
}

const PROBE_TOOL: ToolDeclaration = {
  name: "roys_probe",
  description: "Capability probe. Call this tool with no arguments.",
  parametersJsonSchema: { type: "object", properties: {} },
};

function createToolProbeRequest(): GenerateRequest {
  return {
    systemInstruction:
      "You are a capability probe. You must call the roys_probe tool.",
    messages: [
      {
        role: "user",
        parts: [
          {
            type: "text",
            text: "Call the roys_probe function now with no arguments. Do not answer in text.",
          },
        ],
      },
    ],
    tools: [PROBE_TOOL],
    taskHint: "fast",
  };
}

export function createGeminiEngine(options: GeminiEngineOptions): GeminiEngine {
  const {
    apiKey,
    logger,
    preferredModel,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
    requestBudgetMs = DEFAULT_REQUEST_BUDGET_MS,
    maxModelsPerRequest = DEFAULT_MAX_MODELS_PER_REQUEST,
    maxRetriesPerModel = DEFAULT_MAX_RETRIES_PER_MODEL,
    baseRetryDelayMs = DEFAULT_BASE_RETRY_DELAY_MS,
    discoveryIntervalMs = DEFAULT_DISCOVERY_INTERVAL_MS,
    minRefreshIntervalMs = DEFAULT_MIN_REFRESH_INTERVAL_MS,
    verificationTtlMs = DEFAULT_VERIFICATION_TTL_MS,
    verificationConcurrency = DEFAULT_VERIFICATION_CONCURRENCY,
    verifyInBackground = true,
    now = Date.now,
    sleep = defaultSleep,
    random = Math.random,
    autoRefresh = true,
  } = options;

  if (maxRetriesPerModel < 0) {
    throw new Error("maxRetriesPerModel must be >= 0");
  }
  if (maxModelsPerRequest < 1) {
    throw new Error("maxModelsPerRequest must be >= 1");
  }

  const client: GeminiClient =
    options.client ??
    createGeminiSdkClient({ apiKey, timeoutMs: probeTimeoutMs });
  const healthStore: ModelHealthStore =
    options.healthStore ?? createInMemoryModelHealthStore();

  const state: EngineState = {
    records: new Map(),
    recentRequests: new Map(),
    recentTokenEvents: new Map(),
    verificationInFlight: new Map(),
    persistTasks: new Set(),
  };

  let initialized: Promise<void> | undefined;
  let discoveryInFlight: Promise<void> | undefined;
  let backgroundVerification: Promise<void> | undefined;
  let lastDiscoveryAt: number | undefined;
  let lastDiscoveryError: GeminiError | undefined;
  let lastModelUsed: string | null = null;
  let refreshTimer: NodeJS.Timeout | undefined;
  let retryTimer: NodeJS.Timeout | undefined;
  let stopped = false;
  let persistFailureCount = 0;

  function queuePersist(record: ModelHealthRecord): void {
    const snapshot = structuredClone(record);
    const task = healthStore
      .save(snapshot)
      .catch((error: unknown) => {
        persistFailureCount += 1;
        // Log the first failure and then every 25th to avoid log spam.
        if (persistFailureCount === 1 || persistFailureCount % 25 === 0) {
          logger.warn("model health persistence failed", {
            model: snapshot.model,
            failureCount: persistFailureCount,
            error: error instanceof Error ? error.name : "unknown",
          });
        }
      })
      .finally(() => {
        state.persistTasks.delete(task);
      });
    state.persistTasks.add(task);
  }

  function ensureDailyQuota(record: ModelHealthRecord, at: number): void {
    const dateKey = pacificDateKey(at);
    if (record.quota.dailyDate !== dateKey) {
      record.quota.dailyDate = dateKey;
      record.quota.dailyRequests = 0;
      record.quota.dailyTokens = 0;
    }
  }

  function pruneRecent(model: string, at: number): void {
    const cutoff = at - 60_000;
    const requests = state.recentRequests.get(model);
    if (requests !== undefined) {
      const kept = requests.filter((time) => time > cutoff);
      state.recentRequests.set(model, kept);
    }
    const tokens = state.recentTokenEvents.get(model);
    if (tokens !== undefined) {
      state.recentTokenEvents.set(
        model,
        tokens.filter((event) => event.at > cutoff),
      );
    }
  }

  function noteOutboundAttempt(record: ModelHealthRecord, at: number): void {
    ensureDailyQuota(record, at);
    record.quota.dailyRequests = (record.quota.dailyRequests ?? 0) + 1;
    pruneRecent(record.model, at);
    const requests = state.recentRequests.get(record.model) ?? [];
    requests.push(at);
    state.recentRequests.set(record.model, requests);
  }

  function noteTokens(
    record: ModelHealthRecord,
    at: number,
    totalTokens: number | undefined,
  ): void {
    if (totalTokens === undefined || totalTokens <= 0) return;
    ensureDailyQuota(record, at);
    record.quota.dailyTokens = (record.quota.dailyTokens ?? 0) + totalTokens;
    pruneRecent(record.model, at);
    const events = state.recentTokenEvents.get(record.model) ?? [];
    events.push({ at, tokens: totalTokens });
    state.recentTokenEvents.set(record.model, events);
  }

  function localQuotaBlockUntil(
    record: ModelHealthRecord,
    at: number,
  ): number | undefined {
    ensureDailyQuota(record, at);
    pruneRecent(record.model, at);
    const limits = record.quota.learnedLimits ?? {};
    const dailyRequests = record.quota.dailyRequests ?? 0;
    const dailyTokens = record.quota.dailyTokens ?? 0;

    if (limits.rpd !== undefined && dailyRequests >= limits.rpd) {
      return Math.max(at + 1000, nextPacificMidnight(at) + 1000);
    }
    if (limits.tpd !== undefined && dailyTokens >= limits.tpd) {
      return Math.max(at + 1000, nextPacificMidnight(at) + 1000);
    }
    if (limits.rpm !== undefined) {
      const recent = state.recentRequests.get(record.model) ?? [];
      if (recent.length >= limits.rpm) {
        return Math.max(at + 1000, (recent[0] ?? at) + 60_000);
      }
    }
    if (limits.tpm !== undefined) {
      const events = state.recentTokenEvents.get(record.model) ?? [];
      const total = events.reduce((sum, event) => sum + event.tokens, 0);
      if (total >= limits.tpm) {
        return Math.max(at + 1000, (events[0]?.at ?? at) + 60_000);
      }
    }
    return undefined;
  }

  function applyLocalQuotaGuard(
    record: ModelHealthRecord,
    at: number,
  ): boolean {
    const blockUntil = localQuotaBlockUntil(record, at);
    if (blockUntil === undefined) return false;
    const limitKey =
      record.quota.learnedLimits?.rpd !== undefined &&
      (record.quota.dailyRequests ?? 0) >= record.quota.learnedLimits.rpd
        ? "rpd"
        : record.quota.learnedLimits?.tpd !== undefined &&
            (record.quota.dailyTokens ?? 0) >= record.quota.learnedLimits.tpd
          ? "tpd"
          : record.quota.learnedLimits?.rpm !== undefined
            ? "rpm"
            : "tpm";
    const daily = limitKey === "rpd" || limitKey === "tpd";
    const changed =
      record.cooldownUntil === undefined || blockUntil > record.cooldownUntil;
    if (changed) {
      record.cooldownUntil = blockUntil;
      record.status = daily ? "quota_exhausted" : "cooling_down";
      queuePersist(record);
    }
    return true;
  }

  function mergeLearnedLimits(
    record: ModelHealthRecord,
    limits: Partial<Record<QuotaScope, number>> | undefined,
  ): void {
    if (limits === undefined) return;
    const learned = { ...(record.quota.learnedLimits ?? {}) };
    let changed = false;
    for (const [scope, limit] of Object.entries(limits) as Array<
      [QuotaScope, number | undefined]
    >) {
      if (scope === "unknown" || limit === undefined || limit <= 0) continue;
      const current = learned[scope];
      learned[scope] = current === undefined ? limit : Math.min(current, limit);
      changed = true;
    }
    if (changed) record.quota.learnedLimits = learned;
  }

  function updateLatency(record: ModelHealthRecord, durationMs: number): void {
    const sample = Math.max(1, Math.round(durationMs));
    record.latencyMs =
      record.latencyMs === undefined
        ? sample
        : Math.round(record.latencyMs * 0.7 + sample * 0.3);
  }

  function recordNeedsVerification(
    record: ModelHealthRecord,
    at: number,
  ): boolean {
    if (record.cooldownUntil !== undefined && record.cooldownUntil > at) {
      return false;
    }
    if (record.eligibility === "unverified") return true;
    if (record.eligibility === "ineligible") {
      if (
        record.eligibilityReason === "not_a_text_chat_model" ||
        record.eligibilityReason === "not_in_current_catalogue"
      ) {
        return false;
      }
      if (record.lastCheckedAt === undefined) return true;
      return at - record.lastCheckedAt >= verificationTtlMs;
    }
    if (record.capabilities.text !== true) return true;
    if (record.capabilities.functionCalling === "unknown") return true;
    if (record.lastVerifiedAt === undefined) return true;
    return at - record.lastVerifiedAt >= verificationTtlMs;
  }

  function probePriority(record: ModelHealthRecord, at: number): number {
    return scoreRecord(record, "general", at, preferredModel);
  }

  function applyFailure(
    record: ModelHealthRecord,
    failure: ModelFailure,
    at: number,
    options: { countFailure: boolean; verifiedContext: boolean },
  ): void {
    if (options.countFailure) record.failures += 1;

    const isToolCapabilityFailure =
      failure.kind === "capability" && failure.toolUnsupported === true;

    if (isToolCapabilityFailure) {
      record.capabilities.functionCalling = false;
      if (record.capabilities.text === true) {
        record.eligibility = "eligible";
        record.eligibilityReason = undefined;
        record.inPool = true;
        record.status = "available";
        record.cooldownUntil = undefined;
        record.consecutiveFailures = 0;
        record.lastVerifiedAt = at;
      }
      record.lastError = {
        code: failure.code,
        reason: failure.reason,
        at,
        ...(failure.status !== undefined ? { status: failure.status } : {}),
      };
      record.lastCheckedAt = at;
      queuePersist(record);
      return;
    }

    const exp = Math.min(6, Math.max(0, record.consecutiveFailures));
    if (options.countFailure) record.consecutiveFailures += 1;

    if (failure.kind === "paid_only") {
      record.eligibility = "ineligible";
      record.eligibilityReason = "paid_only_zero_free_tier_quota";
      record.inPool = false;
      record.status = "disabled";
      record.cooldownUntil = at + failure.baseCooldownMs;
      mergeLearnedLimits(record, failure.learnedLimits);
    } else if (failure.kind === "not_found") {
      record.eligibility = "ineligible";
      record.eligibilityReason = "model_not_available_to_project";
      record.inPool = false;
      record.status = "unavailable";
      record.cooldownUntil = at + failure.baseCooldownMs;
    } else if (failure.kind === "capability") {
      record.eligibility = "ineligible";
      record.eligibilityReason = failure.reason;
      record.inPool = false;
      record.status = "disabled";
      record.cooldownUntil = at + failure.baseCooldownMs;
    } else if (failure.kind === "quota") {
      record.eligibility = "eligible";
      record.eligibilityReason = undefined;
      record.inPool = true;
      record.status = "quota_exhausted";
      record.cooldownUntil = at + failure.baseCooldownMs;
      mergeLearnedLimits(record, failure.learnedLimits);
      record.quota.lastQuotaErrorAt = at;
      if (failure.quotaScopes !== undefined) {
        record.quota.lastQuotaScopes = failure.quotaScopes;
      }
    } else {
      const cooldown = Math.min(
        TRANSIENT_COOLDOWN_CAP_MS,
        failure.baseCooldownMs * 2 ** exp,
      );
      if (record.eligibility === "unverified") {
        record.eligibility = "unverified";
        record.inPool = false;
      }
      if (record.status !== "quota_exhausted" || options.verifiedContext) {
        record.status = "cooling_down";
      }
      record.cooldownUntil = at + Math.max(1000, cooldown);
    }

    record.lastError = {
      code: failure.code,
      reason: failure.reason,
      at,
      ...(failure.status !== undefined ? { status: failure.status } : {}),
      ...(failure.quotaScopes !== undefined
        ? { quotaScopes: failure.quotaScopes }
        : {}),
    };
    record.lastCheckedAt = at;
    queuePersist(record);
  }

  async function runProbe(
    record: ModelHealthRecord,
    request: GenerateRequest,
    extraConfig: Record<string, unknown>,
  ): Promise<ProbeOutcome> {
    const started = now();
    noteOutboundAttempt(record, started);
    try {
      const response = await client.models.generateContent(
        buildGenerateContentParams(record.model, request, {
          maxOutputTokens: 512,
          temperature: 0,
          httpOptions: { timeout: probeTimeoutMs },
          ...extraConfig,
        }),
      );
      const parsed = parseGenerateResponse(response);
      const finished = now();
      noteTokens(record, finished, parsed.usage.totalTokens);
      return { ok: true, parsed, latencyMs: Math.max(0, finished - started) };
    } catch (error) {
      return {
        ok: false,
        latencyMs: Math.max(0, now() - started),
        failure: classifyModelFailure(error, now()),
      };
    }
  }

  async function doVerifyModel(record: ModelHealthRecord): Promise<void> {
    if (!client.models.list) {
      throw new Error("Gemini client does not support models.list");
    }
    const startedAt = now();
    const textOutcome = await runProbe(record, createTextProbeRequest(), {});
    const afterText = now();

    if (!textOutcome.ok || textOutcome.parsed === undefined) {
      const failure =
        textOutcome.failure ??
        classifyModelFailure(new Error("probe failed"), afterText);
      if (failure.kind === "auth") {
        lastDiscoveryError = new GeminiError("Gemini rejected the API key", {
          code: "unauthenticated",
          ...(failure.status !== undefined ? { status: failure.status } : {}),
        });
        record.lastError = {
          code: failure.code,
          reason: failure.reason,
          at: afterText,
          ...(failure.status !== undefined ? { status: failure.status } : {}),
        };
        record.lastCheckedAt = afterText;
        record.cooldownUntil = afterText + 5 * 60 * 1000;
        queuePersist(record);
        return;
      }
      applyFailure(record, failure, afterText, {
        countFailure: false,
        verifiedContext: false,
      });
      if (failure.kind === "quota") {
        // A non-zero free-tier quota error proves the model is free-tier
        // eligible even though we could not complete capability checks yet.
        record.eligibility = "eligible";
        record.eligibilityReason = "free_tier_eligible_quota_exhausted";
        record.inPool = false;
      }
      return;
    }

    const text = textOutcome.parsed.text;
    if (text === undefined || text.trim().length === 0) {
      applyFailure(
        record,
        {
          kind: "capability",
          code: "invalid_request",
          reason: "no_text_output",
          fatal: false,
          transientRetry: false,
          baseCooldownMs: 6 * 60 * 60 * 1000,
        },
        afterText,
        { countFailure: false, verifiedContext: false },
      );
      record.eligibility = "ineligible";
      record.eligibilityReason = "no_text_output";
      return;
    }

    record.capabilities.text = true;
    record.eligibility = "eligible";
    record.eligibilityReason = undefined;
    record.inPool = true;
    record.status = "available";
    record.cooldownUntil = undefined;
    record.lastCheckedAt = afterText;
    record.lastVerifiedAt = afterText;
    if (record.latencyMs === undefined) {
      updateLatency(record, textOutcome.latencyMs);
    }

    const toolOutcome = await runProbe(record, createToolProbeRequest(), {});
    const afterTool = now();

    if (toolOutcome.ok && toolOutcome.parsed !== undefined) {
      const calledTool = toolOutcome.parsed.toolCalls.some(
        (call) => call.name === "roys_probe",
      );
      record.capabilities.functionCalling = calledTool;
      record.status = "available";
      record.cooldownUntil = undefined;
      record.lastCheckedAt = afterTool;
      record.lastVerifiedAt = afterTool;
      if (!calledTool) {
        record.lastError = {
          code: "invalid_request",
          reason: "function_calling_not_confirmed",
          at: afterTool,
        };
      }
      queuePersist(record);
      return;
    }

    const failure =
      toolOutcome.failure ??
      classifyModelFailure(new Error("tool probe failed"), afterTool);
    if (failure.kind === "auth") {
      lastDiscoveryError = new GeminiError("Gemini rejected the API key", {
        code: "unauthenticated",
        ...(failure.status !== undefined ? { status: failure.status } : {}),
      });
      record.capabilities.functionCalling = "unknown";
      record.lastCheckedAt = afterTool;
      queuePersist(record);
      return;
    }
    if (failure.kind === "capability" || failure.toolUnsupported === true) {
      record.capabilities.functionCalling = false;
      record.status = "available";
      record.cooldownUntil = undefined;
      record.consecutiveFailures = 0;
      record.lastVerifiedAt = afterTool;
      record.lastCheckedAt = afterTool;
      record.lastError = {
        code: failure.code,
        reason: failure.reason,
        at: afterTool,
        ...(failure.status !== undefined ? { status: failure.status } : {}),
      };
      queuePersist(record);
      return;
    }

    record.capabilities.functionCalling = "unknown";
    applyFailure(record, failure, afterTool, {
      countFailure: false,
      verifiedContext: true,
    });
    record.eligibility = "eligible";
    record.eligibilityReason = undefined;
    // Text output is verified; keep it usable for no-tool requests.
    record.inPool = true;
    if (failure.kind !== "quota" && failure.kind !== "paid_only") {
      // Transient tool-probe failure: keep eligibility and retry later.
      record.cooldownUntil = afterTool + failure.baseCooldownMs;
      record.status = "cooling_down";
    }
    logger.debug("tool capability probe inconclusive", {
      model: record.model,
      reason: failure.reason,
      elapsedMs: afterTool - startedAt,
    });
  }

  function verifyModel(record: ModelHealthRecord): Promise<void> {
    const existing = state.verificationInFlight.get(record.model);
    if (existing !== undefined) return existing;
    const task = doVerifyModel(record)
      .catch((error: unknown) => {
        logger.warn("model verification failed", {
          model: record.model,
          error: error instanceof Error ? error.name : "unknown",
        });
      })
      .finally(() => {
        state.verificationInFlight.delete(record.model);
      });
    state.verificationInFlight.set(record.model, task);
    return task;
  }

  async function verifyPendingModels(
    at: number,
    concurrency: number,
  ): Promise<void> {
    const pending = [...state.records.values()]
      .filter((record) => recordNeedsVerification(record, at))
      .sort((a, b) => probePriority(b, at) - probePriority(a, at));
    if (pending.length === 0) return;

    let index = 0;
    const workers = Array.from(
      { length: Math.max(1, Math.min(concurrency, pending.length)) },
      async () => {
        while (index < pending.length) {
          const record = pending[index];
          index += 1;
          if (record === undefined) continue;
          await verifyModel(record);
        }
      },
    );
    await Promise.all(workers);
    schedulePendingVerificationRetry();
  }

  function schedulePendingVerificationRetry(): void {
    if (!autoRefresh || stopped) return;
    const at = now();
    let earliest: number | undefined;
    for (const record of state.records.values()) {
      if (
        record.cooldownUntil !== undefined &&
        record.cooldownUntil > at &&
        (record.eligibility === "unverified" ||
          (record.eligibility === "eligible" &&
            record.capabilities.functionCalling === "unknown"))
      ) {
        if (earliest === undefined || record.cooldownUntil < earliest) {
          earliest = record.cooldownUntil;
        }
      }
    }
    if (earliest === undefined) return;
    if (retryTimer !== undefined) clearTimeout(retryTimer);
    const delay = Math.max(1000, earliest - at);
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (stopped) return;
      void verifyPendingModels(now(), verificationConcurrency).catch(
        (error: unknown) => {
          logger.warn("scheduled model verification failed", {
            error: error instanceof Error ? error.name : "unknown",
          });
        },
      );
    }, delay);
    retryTimer.unref();
  }

  function updateRecordMetadata(
    record: ModelHealthRecord,
    info: GeminiModelInfo,
    at: number,
  ): void {
    record.lastDiscoveredAt = at;
    const displayName = info.displayName?.trim();
    if (displayName !== undefined && displayName.length > 0) {
      record.displayName = displayName.slice(0, 200);
    }
    const description = info.description?.trim();
    if (description !== undefined && description.length > 0) {
      record.description = description.slice(0, 500);
    }
    const methods = methodsOf(info);
    record.capabilities = {
      ...record.capabilities,
      ...(methods.length > 0 ? { methods } : {}),
      ...(typeof info.inputTokenLimit === "number"
        ? { inputTokenLimit: info.inputTokenLimit }
        : {}),
      ...(typeof info.outputTokenLimit === "number"
        ? { outputTokenLimit: info.outputTokenLimit }
        : {}),
      ...(typeof info.thinking === "boolean"
        ? { thinking: info.thinking }
        : {}),
    };
  }

  async function discoverAndVerify(options: {
    force: boolean;
    waitForVerification: boolean;
  }): Promise<void> {
    const at = now();
    if (
      !options.force &&
      lastDiscoveryAt !== undefined &&
      at - lastDiscoveryAt < minRefreshIntervalMs
    ) {
      return;
    }
    if (!client.models.list) {
      lastDiscoveryError = new GeminiError(
        "Gemini client does not support model discovery",
        { code: "unknown", reason: "models_list_unavailable" },
      );
      return;
    }

    let discovered: GeminiModelInfo[];
    try {
      const pager = await client.models.list({ config: { pageSize: 1000 } });
      discovered = [];
      for await (const info of pager) {
        discovered.push(info);
      }
    } catch (error) {
      const failure = classifyModelFailure(error, at);
      if (failure.kind === "auth") {
        lastDiscoveryError = new GeminiError("Gemini rejected the API key", {
          code: "unauthenticated",
          ...(failure.status !== undefined ? { status: failure.status } : {}),
          cause: error,
        });
      } else {
        lastDiscoveryError = new GeminiError("Gemini model discovery failed", {
          code: failure.code,
          reason: failure.reason,
          ...(failure.status !== undefined ? { status: failure.status } : {}),
          cause: error,
        });
      }
      lastDiscoveryAt = at;
      logger.warn("gemini model discovery failed", {
        code: failure.code,
        status: failure.status,
        reason: failure.reason,
      });
      return;
    }

    lastDiscoveryAt = at;
    lastDiscoveryError = undefined;

    const seen = new Set<string>();
    for (const info of discovered) {
      const model = normalizeModelId(info.name ?? "");
      if (model.length === 0) continue;
      seen.add(model);
      const existing = state.records.get(model);
      if (!isLikelyTextChatModel(info)) {
        if (existing !== undefined) {
          existing.inPool = false;
          existing.status = "disabled";
          existing.eligibility = "ineligible";
          existing.eligibilityReason = "not_a_text_chat_model";
          existing.capabilities = { text: false, functionCalling: false };
          existing.lastDiscoveredAt = at;
          queuePersist(existing);
        } else {
          const record: ModelHealthRecord = {
            model,
            discoveredAt: at,
            lastDiscoveredAt: at,
            eligibility: "ineligible",
            eligibilityReason: "not_a_text_chat_model",
            capabilities: { text: false, functionCalling: false },
            status: "disabled",
            inPool: false,
            consecutiveFailures: 0,
            successes: 0,
            failures: 0,
            quota: {},
          };
          updateRecordMetadata(record, info, at);
          state.records.set(model, record);
          queuePersist(record);
        }
        continue;
      }
      if (existing === undefined) {
        const record: ModelHealthRecord = {
          model,
          discoveredAt: at,
          lastDiscoveredAt: at,
          eligibility: "unverified",
          capabilities: { text: "unknown", functionCalling: "unknown" },
          status: "unverified",
          inPool: false,
          consecutiveFailures: 0,
          successes: 0,
          failures: 0,
          quota: {},
        };
        updateRecordMetadata(record, info, at);
        state.records.set(model, record);
        queuePersist(record);
      } else {
        // A previously de-listed model that is back is re-evaluated if its
        // verification is stale; otherwise keep its learned health state.
        if (
          existing.eligibilityReason === "not_a_text_chat_model" ||
          existing.eligibilityReason === "not_in_current_catalogue"
        ) {
          existing.eligibility = "unverified";
          existing.eligibilityReason = undefined;
          existing.status = "unverified";
          existing.inPool = false;
          existing.lastVerifiedAt = undefined;
          existing.lastCheckedAt = undefined;
          existing.cooldownUntil = undefined;
        }
        updateRecordMetadata(existing, info, at);
        queuePersist(existing);
      }
    }

    for (const record of state.records.values()) {
      if (seen.has(record.model)) continue;
      if (record.eligibilityReason === "not_in_current_catalogue") continue;
      record.inPool = false;
      record.status = "unavailable";
      record.eligibility = "ineligible";
      record.eligibilityReason = "not_in_current_catalogue";
      queuePersist(record);
    }

    const verifyAt = now();
    if (options.waitForVerification) {
      await verifyPendingModels(verifyAt, verificationConcurrency);
    } else {
      if (backgroundVerification === undefined) {
        backgroundVerification = verifyPendingModels(
          verifyAt,
          verificationConcurrency,
        )
          .catch((error: unknown) => {
            logger.warn("background model verification failed", {
              error: error instanceof Error ? error.name : "unknown",
            });
          })
          .finally(() => {
            backgroundVerification = undefined;
          });
      }
    }
  }

  async function refreshModels(
    options: { force?: boolean; waitForVerification?: boolean } = {},
  ): Promise<void> {
    const force = options.force ?? false;
    const waitForVerification =
      options.waitForVerification ?? !verifyInBackground;
    if (discoveryInFlight !== undefined) {
      await discoveryInFlight;
      if (waitForVerification && backgroundVerification !== undefined) {
        await backgroundVerification;
      }
      return;
    }
    discoveryInFlight = discoverAndVerify({ force, waitForVerification });
    try {
      await discoveryInFlight;
    } finally {
      discoveryInFlight = undefined;
    }
  }

  async function initialize(): Promise<void> {
    if (initialized !== undefined) return initialized;
    initialized = (async () => {
      try {
        const persisted = await healthStore.loadAll();
        const at = now();
        for (const record of persisted) {
          const normalized = normalizeModelId(record.model);
          if (normalized.length === 0) continue;
          const existing = state.records.get(normalized);
          if (existing === undefined) {
            record.model = normalized;
            state.records.set(normalized, record);
          }
        }
        if (persisted.length > 0) {
          logger.info("loaded persisted model health", {
            records: state.records.size,
            at: new Date(at).toISOString(),
          });
        }
      } catch (error) {
        logger.warn("could not load model health state; continuing in memory", {
          error: error instanceof Error ? error.name : "unknown",
        });
      }
      try {
        await refreshModels({
          force: true,
          waitForVerification: !verifyInBackground,
        });
      } catch (error) {
        logger.warn("initial model discovery failed", {
          error: error instanceof Error ? error.name : "unknown",
        });
      }
    })();
    return initialized;
  }

  function selectableCandidates(
    request: GenerateRequest,
    tried: Set<string>,
    at: number,
  ): Array<{ record: ModelHealthRecord; score: number }> {
    const needsTools = request.tools.length > 0;
    const taskHint = request.taskHint ?? "general";
    const candidates: Array<{ record: ModelHealthRecord; score: number }> = [];

    for (const record of state.records.values()) {
      if (tried.has(record.model)) continue;
      if (record.eligibility !== "eligible" || !record.inPool) continue;
      if (record.capabilities.text !== true) continue;
      if (record.status === "disabled" || record.status === "unavailable") {
        continue;
      }
      if (needsTools && record.capabilities.functionCalling !== true) continue;
      if (applyLocalQuotaGuard(record, at)) continue;
      if (record.cooldownUntil !== undefined && record.cooldownUntil > at) {
        continue;
      }
      candidates.push({
        record,
        score: scoreRecord(record, taskHint, at, preferredModel),
      });
    }

    candidates.sort((a, b) =>
      a.score === b.score
        ? a.record.model.localeCompare(b.record.model)
        : b.score - a.score,
    );
    return candidates;
  }

  function recordSuccess(
    record: ModelHealthRecord,
    result: GenerateResult,
    latencyMs: number,
    at: number,
  ): void {
    record.successes += 1;
    record.consecutiveFailures = 0;
    record.status = "available";
    record.cooldownUntil = undefined;
    record.lastUsedAt = at;
    updateLatency(record, latencyMs);
    if (record.eligibility !== "eligible") {
      record.eligibility = "eligible";
      record.eligibilityReason = undefined;
    }
    if (record.capabilities.text !== true) record.capabilities.text = true;
    record.inPool = true;
    lastModelUsed = record.model;
    applyLocalQuotaGuard(record, at);
    queuePersist(record);
    logger.debug("gemini model answered", {
      model: record.model,
      latencyMs: Math.round(latencyMs),
      hasText: result.text !== undefined,
      toolCallCount: result.toolCalls.length,
      modelVersion: result.modelVersion,
    });
  }

  async function attemptModel(
    record: ModelHealthRecord,
    request: GenerateRequest,
    requestStartedAt: number,
  ): Promise<
    | { ok: true; result: GenerateResult }
    | { ok: false; fatalError?: GeminiError; failure?: ModelFailure }
  > {
    let retry = 0;

    for (;;) {
      const remaining = requestBudgetMs - (now() - requestStartedAt);
      if (remaining <= 0) {
        return {
          ok: false,
          failure: {
            kind: "timeout",
            code: "timeout",
            reason: "request_budget_exhausted",
            fatal: false,
            transientRetry: false,
            baseCooldownMs: 15_000,
          },
        };
      }

      const started = now();
      noteOutboundAttempt(record, started);
      try {
        const response = await client.models.generateContent(
          buildGenerateContentParams(record.model, request, {
            httpOptions: { timeout: timeoutMs },
          }),
        );
        const parsed = parseGenerateResponse(response);
        const finished = now();
        noteTokens(record, finished, parsed.usage.totalTokens);

        if (
          (parsed.text === undefined || parsed.text.trim().length === 0) &&
          parsed.toolCalls.length === 0
        ) {
          const emptyFailure = classifyModelFailure(
            new GeminiError("Gemini returned neither text nor tool calls", {
              code: "unknown",
            }),
            finished,
          );
          applyFailure(record, emptyFailure, finished, {
            countFailure: true,
            verifiedContext: true,
          });
          return { ok: false, failure: emptyFailure };
        }

        const result: GenerateResult = {
          toolCalls: parsed.toolCalls,
          modelUsed: record.model,
        };
        if (parsed.text !== undefined && parsed.text.trim().length > 0) {
          result.text = parsed.text;
        }
        if (parsed.modelVersion !== undefined) {
          result.modelVersion = parsed.modelVersion;
        }
        recordSuccess(
          record,
          result,
          Math.max(0, finished - started),
          finished,
        );
        return { ok: true, result };
      } catch (error) {
        const failedAt = now();
        const failure = classifyModelFailure(error, failedAt);
        if (failure.fatal) {
          if (failure.kind === "auth") {
            return {
              ok: false,
              fatalError: new GeminiError("Gemini rejected the API key", {
                code: "unauthenticated",
                ...(failure.status !== undefined
                  ? { status: failure.status }
                  : {}),
                cause: error,
                triedModels: [record.model],
                reason: failure.reason,
              }),
            };
          }
          return {
            ok: false,
            fatalError: new GeminiError(
              "Gemini rejected the request as invalid",
              {
                code: "invalid_request",
                ...(failure.status !== undefined
                  ? { status: failure.status }
                  : {}),
                cause: error,
                triedModels: [record.model],
                reason: failure.reason,
              },
            ),
          };
        }

        if (failure.transientRetry && retry < maxRetriesPerModel) {
          retry += 1;
          const delay =
            baseRetryDelayMs * 2 ** (retry - 1) +
            Math.floor(random() * baseRetryDelayMs);
          logger.warn("gemini server error; retrying same model", {
            model: record.model,
            status: failure.status,
            code: failure.code,
            retry,
            delayMs: delay,
          });
          await sleep(delay);
          continue;
        }

        applyFailure(record, failure, failedAt, {
          countFailure: true,
          verifiedContext: true,
        });
        return { ok: false, failure };
      }
    }
  }

  async function ensureSelectableCandidate(
    request: GenerateRequest,
    tried: Set<string>,
  ): Promise<void> {
    const needsTools = request.tools.length > 0;
    for (let guard = 0; guard < 100; guard += 1) {
      const at = now();
      const direct = selectableCandidates(request, tried, at);
      if (direct.length > 0) return;

      const inFlight = [...state.verificationInFlight.values()];
      const pending = [...state.records.values()]
        .filter((record) => recordNeedsVerification(record, at))
        .filter((record) => !state.verificationInFlight.has(record.model))
        .sort((a, b) => probePriority(b, at) - probePriority(a, at));
      if (pending.length > 0) {
        const next = pending[0];
        if (next === undefined) return;
        await verifyModel(next);
        continue;
      }
      if (inFlight.length > 0) {
        await Promise.race(inFlight);
        continue;
      }
      // No verification in flight or pending. If this pool could still
      // satisfy the request eventually, stop trying for this request.
      const anyPotential = [...state.records.values()].some((record) => {
        if (record.eligibility !== "eligible" || !record.inPool) return false;
        if (record.capabilities.text !== true) return false;
        if (needsTools && record.capabilities.functionCalling !== true) {
          return false;
        }
        return true;
      });
      if (!anyPotential) return;
      return;
    }
  }

  function buildDiagnostics(
    tried: Set<string>,
    failures: Map<string, ModelFailure>,
    at: number,
  ): { summary: string; entries: Array<Record<string, unknown>> } {
    const entries: Array<Record<string, unknown>> = [];
    const parts: string[] = [];

    if (tried.size > 0) {
      for (const model of tried) {
        const record = state.records.get(model);
        const failure = failures.get(model);
        const status = record
          ? deriveOperationalStatus(record, at)
          : "unavailable";
        const reason = failure?.reason ?? record?.lastError?.reason ?? "failed";
        parts.push(`${model}:${reason}`);
        entries.push({
          model,
          status,
          reason,
          ...(failure?.status !== undefined
            ? { httpStatus: failure.status }
            : {}),
          ...(failure?.quotaScopes !== undefined
            ? { quotaScopes: failure.quotaScopes }
            : {}),
          ...(record?.cooldownUntil !== undefined && record.cooldownUntil > at
            ? { cooldownRemainingMs: record.cooldownUntil - at }
            : {}),
        });
      }
    } else {
      for (const record of [...state.records.values()]
        .filter((item) => item.eligibility === "eligible")
        .sort((a, b) => a.model.localeCompare(b.model))) {
        const status = deriveOperationalStatus(record, at);
        const reason = record.lastError?.reason ?? status;
        parts.push(`${record.model}:${reason}`);
        entries.push({
          model: record.model,
          status,
          reason,
          ...(record.cooldownUntil !== undefined && record.cooldownUntil > at
            ? { cooldownRemainingMs: record.cooldownUntil - at }
            : {}),
        });
      }
    }

    const summary = parts.slice(0, 12).join(", ").slice(0, 500);
    return { summary, entries };
  }

  function setRefreshTimer(): void {
    if (!autoRefresh || stopped || refreshTimer !== undefined) return;
    refreshTimer = setInterval(() => {
      if (stopped) return;
      void refreshModels({ force: true, waitForVerification: false }).catch(
        (error: unknown) => {
          logger.warn("periodic model refresh failed", {
            error: error instanceof Error ? error.name : "unknown",
          });
        },
      );
    }, discoveryIntervalMs);
    refreshTimer.unref();
  }

  function collectHealthReport(): ModelHealthReport {
    return buildModelHealthReport(state.records.values(), {
      now: now(),
      lastModelUsed,
    });
  }

  return {
    async initialize() {
      await initialize();
      if (discoveryInFlight !== undefined) await discoveryInFlight;
    },

    start() {
      stopped = false;
      setRefreshTimer();
      void initialize().catch((error: unknown) => {
        logger.warn("model engine initialization failed", {
          error: error instanceof Error ? error.name : "unknown",
        });
      });
    },

    stop() {
      stopped = true;
      if (refreshTimer !== undefined) clearInterval(refreshTimer);
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      refreshTimer = undefined;
      retryTimer = undefined;
    },

    async refreshModels(opts = {}) {
      await initialize();
      await refreshModels({
        force: opts.force ?? true,
        waitForVerification: opts.waitForVerification,
      });
    },

    getModelHealthReport(): ModelHealthReport {
      return collectHealthReport();
    },

    formatModelHealthReport(): string {
      return formatModelHealthReport(collectHealthReport());
    },

    getActiveModel(): string | null {
      return collectHealthReport().activeModel;
    },

    async flush() {
      while (state.persistTasks.size > 0) {
        await Promise.allSettled([...state.persistTasks]);
      }
      if (backgroundVerification !== undefined) {
        await backgroundVerification;
      }
    },

    async generate(request: GenerateRequest): Promise<GenerateResult> {
      await initialize();

      const startedAt = now();
      const tried = new Set<string>();
      const failures = new Map<string, ModelFailure>();
      let attempts = 0;

      if (
        selectableCandidates(request, tried, now()).length === 0 &&
        (state.verificationInFlight.size > 0 ||
          [...state.records.values()].some((record) =>
            recordNeedsVerification(record, now()),
          ))
      ) {
        await ensureSelectableCandidate(request, tried);
      }

      // If the catalogue is stale or nothing is verified yet, refresh once.
      if (
        selectableCandidates(request, tried, now()).length === 0 &&
        (lastDiscoveryAt === undefined ||
          now() - lastDiscoveryAt >= minRefreshIntervalMs)
      ) {
        await refreshModels({ force: true, waitForVerification: false });
        await ensureSelectableCandidate(request, tried);
      }

      while (attempts < maxModelsPerRequest) {
        const candidates = selectableCandidates(request, tried, now());
        const next = candidates[0];
        if (next === undefined) break;
        tried.add(next.record.model);
        attempts += 1;
        if (attempts > 1) {
          logger.info("gemini model failover", {
            model: next.record.model,
            attempt: attempts,
            triedModels: [...tried],
            taskHint: request.taskHint ?? "general",
          });
        }
        const outcome = await attemptModel(next.record, request, startedAt);
        if (outcome.ok) {
          logger.info("gemini request succeeded", {
            model: next.record.model,
            attempt: attempts,
            triedModels: [...tried],
          });
          return outcome.result;
        }
        if (outcome.fatalError !== undefined) {
          const fatal = outcome.fatalError;
          logger.error("gemini request failed permanently", {
            model: next.record.model,
            code: fatal.code,
            status: fatal.status,
            reason: fatal.reason,
            triedModels: [...tried],
          });
          throw fatal;
        }
        if (outcome.failure !== undefined) {
          failures.set(next.record.model, outcome.failure);
          logger.warn("gemini model failed; switching model", {
            model: next.record.model,
            kind: outcome.failure.kind,
            code: outcome.failure.code,
            status: outcome.failure.status,
            reason: outcome.failure.reason,
            quotaScopes: outcome.failure.quotaScopes,
            attempt: attempts,
          });
        }
      }

      if (lastDiscoveryError?.code === "unauthenticated") {
        throw lastDiscoveryError;
      }

      const diagnostics = buildDiagnostics(tried, failures, now());
      logger.error("all eligible free Gemini models unavailable", {
        attempts,
        triedModels: [...tried],
        models: diagnostics.entries,
        reason: diagnostics.summary,
      });
      throw allModelsUnavailableError(
        [...tried],
        diagnostics.summary.length > 0
          ? diagnostics.summary
          : "no eligible free models are currently available",
        attempts,
      );
    },
  };
}

/** Exposed for unit tests of scoring/tier heuristics. */
export const __engineInternals = {
  inferTier,
  inferGeneration,
  isLikelyTextChatModel,
  scoreRecord,
  NON_CHAT_PATTERN,
  isModelAvailable,
};
