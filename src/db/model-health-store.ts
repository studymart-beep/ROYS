import type {
  FreeTierEligibility,
  ModelCapabilities,
  ModelHealthRecord,
  ModelHealthStore,
  ModelLastError,
  ModelOperationalStatus,
  ModelQuotaState,
} from "../ai/model-health.js";
import type { QuotaScope } from "../ai/quota.js";
import type { RoysDatabase } from "./client.js";
import { DatabaseError, throwIfDatabaseError } from "./errors.js";

/**
 * Supabase persistence for Gemini model health/quota state.
 *
 * The table is backend-only (service_role). Failures here are non-fatal to
 * chat: the engine logs a warning and keeps its in-memory state.
 */
export interface SupabaseModelHealthStoreOptions {
  db: RoysDatabase;
}

const TABLE = "gemini_model_health";

interface HealthRow {
  model_id: string;
  display_name: string | null;
  description: string | null;
  first_discovered_at: string;
  last_discovered_at: string;
  last_checked_at: string | null;
  last_verified_at: string | null;
  free_tier_eligibility: FreeTierEligibility;
  eligibility_reason: string | null;
  capabilities: ModelCapabilities;
  status: ModelOperationalStatus;
  in_pool: boolean;
  last_error: ModelLastError | null;
  cooldown_until: string | null;
  consecutive_failures: number;
  success_count: number;
  failure_count: number;
  latency_ms: number | null;
  quota: ModelQuotaState;
  last_used_at: string | null;
}

function iso(ms: number | undefined): string | null {
  return ms === undefined ? null : new Date(ms).toISOString();
}

function parseIso(value: unknown): number | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : 0;
}

const ELIGIBILITIES = new Set<FreeTierEligibility>([
  "eligible",
  "ineligible",
  "unverified",
]);
const STATUSES = new Set<ModelOperationalStatus>([
  "available",
  "cooling_down",
  "quota_exhausted",
  "unavailable",
  "disabled",
  "unverified",
]);

function parseCapabilities(value: unknown): ModelCapabilities {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { text: "unknown", functionCalling: "unknown" };
  }
  const record = value as Record<string, unknown>;
  const text =
    record.text === true || record.text === false ? record.text : "unknown";
  const functionCalling =
    record.functionCalling === true || record.functionCalling === false
      ? record.functionCalling
      : record.functionCalling === "unknown"
        ? "unknown"
        : "unknown";
  return {
    text,
    functionCalling,
    ...(typeof record.inputTokenLimit === "number"
      ? { inputTokenLimit: record.inputTokenLimit }
      : {}),
    ...(typeof record.outputTokenLimit === "number"
      ? { outputTokenLimit: record.outputTokenLimit }
      : {}),
    ...(typeof record.thinking === "boolean"
      ? { thinking: record.thinking }
      : {}),
    ...(Array.isArray(record.methods)
      ? {
          methods: record.methods.filter(
            (m): m is string => typeof m === "string",
          ),
        }
      : {}),
  };
}

function isQuotaScope(value: unknown): value is QuotaScope {
  return (
    value === "rpm" ||
    value === "tpm" ||
    value === "rpd" ||
    value === "tpd" ||
    value === "unknown"
  );
}

function parseQuota(value: unknown): ModelQuotaState {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  const record = value as Record<string, unknown>;
  const quota: ModelQuotaState = {};
  if (
    typeof record.learnedLimits === "object" &&
    record.learnedLimits !== null
  ) {
    const limits: Record<string, number> = {};
    for (const [scope, limit] of Object.entries(
      record.learnedLimits as Record<string, unknown>,
    )) {
      if (typeof limit === "number" && Number.isFinite(limit) && limit > 0) {
        limits[scope] = limit;
      }
    }
    quota.learnedLimits = limits;
  }
  if (typeof record.lastQuotaErrorAt === "number") {
    quota.lastQuotaErrorAt = record.lastQuotaErrorAt;
  }
  if (Array.isArray(record.lastQuotaScopes)) {
    quota.lastQuotaScopes = record.lastQuotaScopes.filter(isQuotaScope);
  }
  if (typeof record.dailyDate === "string") quota.dailyDate = record.dailyDate;
  if (typeof record.dailyRequests === "number") {
    quota.dailyRequests = record.dailyRequests;
  }
  if (typeof record.dailyTokens === "number") {
    quota.dailyTokens = record.dailyTokens;
  }
  return quota;
}

function parseLastError(value: unknown): ModelLastError | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.code !== "string" ||
    typeof record.reason !== "string" ||
    typeof record.at !== "number"
  ) {
    return undefined;
  }
  const quotaScopes = Array.isArray(record.quotaScopes)
    ? record.quotaScopes.filter(isQuotaScope)
    : undefined;
  return {
    code: record.code,
    reason: record.reason,
    at: record.at,
    ...(typeof record.status === "number" ? { status: record.status } : {}),
    ...(quotaScopes !== undefined && quotaScopes.length > 0
      ? { quotaScopes }
      : {}),
  };
}

function rowToRecord(row: unknown): ModelHealthRecord {
  if (typeof row !== "object" || row === null) {
    throw new DatabaseError("schema", {
      operation: "loadModelHealth",
      attempts: 1,
    });
  }
  const data = row as Partial<HealthRow>;
  const model = asString(data.model_id);
  const eligibility = ELIGIBILITIES.has(
    data.free_tier_eligibility as FreeTierEligibility,
  )
    ? (data.free_tier_eligibility as FreeTierEligibility)
    : undefined;
  const status = STATUSES.has(data.status as ModelOperationalStatus)
    ? (data.status as ModelOperationalStatus)
    : undefined;
  if (
    model === undefined ||
    eligibility === undefined ||
    status === undefined
  ) {
    throw new DatabaseError("schema", {
      operation: "loadModelHealth",
      attempts: 1,
    });
  }
  const discoveredAt = parseIso(data.first_discovered_at);
  const lastDiscoveredAt = parseIso(data.last_discovered_at);
  if (discoveredAt === undefined || lastDiscoveredAt === undefined) {
    throw new DatabaseError("schema", {
      operation: "loadModelHealth",
      attempts: 1,
    });
  }
  const lastCheckedAt = parseIso(data.last_checked_at);
  const lastVerifiedAt = parseIso(data.last_verified_at);
  const cooldownUntil = parseIso(data.cooldown_until);
  const lastUsedAt = parseIso(data.last_used_at);
  const lastError = parseLastError(data.last_error);
  return {
    model,
    ...(asString(data.display_name) !== undefined
      ? { displayName: asString(data.display_name) }
      : {}),
    ...(asString(data.description) !== undefined
      ? { description: asString(data.description) }
      : {}),
    discoveredAt,
    lastDiscoveredAt,
    ...(lastCheckedAt !== undefined ? { lastCheckedAt } : {}),
    ...(lastVerifiedAt !== undefined ? { lastVerifiedAt } : {}),
    eligibility,
    ...(asString(data.eligibility_reason) !== undefined
      ? { eligibilityReason: asString(data.eligibility_reason) }
      : {}),
    capabilities: parseCapabilities(data.capabilities),
    status,
    inPool: data.in_pool === true,
    ...(lastError !== undefined ? { lastError } : {}),
    ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
    consecutiveFailures: asCount(data.consecutive_failures),
    successes: asCount(data.success_count),
    failures: asCount(data.failure_count),
    ...(typeof data.latency_ms === "number" && Number.isFinite(data.latency_ms)
      ? { latencyMs: data.latency_ms }
      : {}),
    quota: parseQuota(data.quota),
    ...(lastUsedAt !== undefined ? { lastUsedAt } : {}),
  };
}

function recordToRow(record: ModelHealthRecord): HealthRow {
  return {
    model_id: record.model,
    display_name: record.displayName ?? null,
    description: record.description ?? null,
    first_discovered_at: new Date(record.discoveredAt).toISOString(),
    last_discovered_at: new Date(record.lastDiscoveredAt).toISOString(),
    last_checked_at: iso(record.lastCheckedAt),
    last_verified_at: iso(record.lastVerifiedAt),
    free_tier_eligibility: record.eligibility,
    eligibility_reason: record.eligibilityReason ?? null,
    capabilities: record.capabilities,
    status: record.status,
    in_pool: record.inPool,
    last_error: record.lastError ?? null,
    cooldown_until: iso(record.cooldownUntil),
    consecutive_failures: record.consecutiveFailures,
    success_count: record.successes,
    failure_count: record.failures,
    latency_ms:
      record.latencyMs === undefined ? null : Math.round(record.latencyMs),
    quota: record.quota,
    last_used_at: iso(record.lastUsedAt),
  };
}

export function createSupabaseModelHealthStore(
  options: SupabaseModelHealthStoreOptions,
): ModelHealthStore {
  const { db } = options;

  return {
    async loadAll() {
      const response = await db.from(TABLE).select("*").retry(false);
      throwIfDatabaseError(response, "loadModelHealth");
      const rows: unknown = response.data;
      if (!Array.isArray(rows)) {
        throw new DatabaseError("schema", {
          operation: "loadModelHealth",
          attempts: 1,
        });
      }
      return rows.map(rowToRecord);
    },

    async save(record) {
      const response = await db
        .from(TABLE)
        .upsert(recordToRow(record), { onConflict: "model_id" })
        .retry(false);
      throwIfDatabaseError(response, "saveModelHealth");
    },
  };
}
