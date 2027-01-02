import type { QuotaScope } from "./quota.js";

/**
 * Persistent per-model health and quota state.
 *
 * Records are project-scoped (Gemini quotas are per project + model; adding
 * another API key in the same project does not add quota). They contain no
 * prompts, responses or credentials.
 */

export type FreeTierEligibility = "eligible" | "ineligible" | "unverified";

export type ModelOperationalStatus =
  | "available"
  | "cooling_down"
  | "quota_exhausted"
  | "unavailable"
  | "disabled"
  | "unverified";

export type CapabilitySupport = boolean | "unknown";

export interface ModelCapabilities {
  text: CapabilitySupport;
  functionCalling: CapabilitySupport;
  inputTokenLimit?: number;
  outputTokenLimit?: number;
  thinking?: boolean;
  methods?: string[];
}

export interface ModelLastError {
  code: string;
  status?: number;
  reason: string;
  at: number;
  quotaScopes?: QuotaScope[];
}

export interface ModelQuotaState {
  learnedLimits?: Partial<Record<QuotaScope, number>>;
  lastQuotaErrorAt?: number;
  lastQuotaScopes?: QuotaScope[];
  dailyDate?: string;
  dailyRequests?: number;
  dailyTokens?: number;
}

export interface ModelHealthRecord {
  model: string;
  displayName?: string;
  description?: string;
  discoveredAt: number;
  lastDiscoveredAt: number;
  lastCheckedAt?: number;
  lastVerifiedAt?: number;
  eligibility: FreeTierEligibility;
  eligibilityReason?: string;
  capabilities: ModelCapabilities;
  status: ModelOperationalStatus;
  /** True only for verified free-tier models with usable capabilities. */
  inPool: boolean;
  lastError?: ModelLastError;
  cooldownUntil?: number;
  consecutiveFailures: number;
  successes: number;
  failures: number;
  /** Exponential moving average of successful request latency. */
  latencyMs?: number;
  quota: ModelQuotaState;
  lastUsedAt?: number;
}

export interface ModelHealthStore {
  loadAll(): Promise<ModelHealthRecord[]>;
  save(record: ModelHealthRecord): Promise<void>;
}

export interface InMemoryModelHealthStore extends ModelHealthStore {
  snapshot(): ModelHealthRecord[];
}

function cloneRecord(record: ModelHealthRecord): ModelHealthRecord {
  return structuredClone(record);
}

export function createInMemoryModelHealthStore(
  initial: ModelHealthRecord[] = [],
): InMemoryModelHealthStore {
  const records = new Map<string, ModelHealthRecord>();
  for (const record of initial) {
    records.set(record.model, cloneRecord(record));
  }
  return {
    async loadAll() {
      return [...records.values()].map(cloneRecord);
    },
    async save(record) {
      records.set(record.model, cloneRecord(record));
    },
    snapshot() {
      return [...records.values()].map(cloneRecord);
    },
  };
}

export interface ModelHealthReportEntry {
  model: string;
  displayName?: string;
  discovered: true;
  freeTierEligibility: FreeTierEligibility;
  eligibilityReason?: string;
  capabilities: ModelCapabilities;
  inPool: boolean;
  active: boolean;
  status: ModelOperationalStatus;
  available: boolean;
  cooldownUntil?: string;
  cooldownRemainingMs?: number;
  lastError?: Omit<ModelLastError, "at"> & { at: string };
  successes: number;
  failures: number;
  consecutiveFailures: number;
  latencyMs?: number;
  lastUsedAt?: string;
  quota: ModelQuotaState;
}

export interface ModelHealthReport {
  generatedAt: string;
  activeModel: string | null;
  lastModelUsed: string | null;
  summary: {
    discovered: number;
    eligible: number;
    inPool: number;
    available: number;
    coolingDown: number;
    quotaExhausted: number;
    unverified: number;
    ineligible: number;
  };
  models: ModelHealthReportEntry[];
}

export function isModelAvailable(
  record: ModelHealthRecord,
  now: number,
): boolean {
  return (
    record.inPool &&
    record.eligibility === "eligible" &&
    record.capabilities.text === true &&
    (record.cooldownUntil === undefined || record.cooldownUntil <= now) &&
    record.status !== "disabled" &&
    record.status !== "unavailable"
  );
}

export function deriveOperationalStatus(
  record: ModelHealthRecord,
  now: number,
): ModelOperationalStatus {
  if (record.eligibility === "ineligible") {
    return record.status === "unavailable" ? "unavailable" : "disabled";
  }
  if (record.eligibility === "unverified") return "unverified";
  if (record.cooldownUntil !== undefined && record.cooldownUntil > now) {
    return record.status === "quota_exhausted"
      ? "quota_exhausted"
      : "cooling_down";
  }
  if (
    record.status === "available" ||
    record.status === "quota_exhausted" ||
    record.status === "cooling_down"
  ) {
    return record.inPool &&
      record.eligibility === "eligible" &&
      record.capabilities.text === true
      ? "available"
      : record.status;
  }
  return record.status;
}

export interface BuildReportOptions {
  now: number;
  lastModelUsed?: string | null;
}

export function buildModelHealthReport(
  records: Iterable<ModelHealthRecord>,
  options: BuildReportOptions,
): ModelHealthReport {
  const now = options.now;
  const all = [...records].sort((a, b) => a.model.localeCompare(b.model));

  const entries: ModelHealthReportEntry[] = all.map((record) => {
    const status = deriveOperationalStatus(record, now);
    const available = status === "available" && isModelAvailable(record, now);
    const cooldownRemainingMs =
      record.cooldownUntil !== undefined && record.cooldownUntil > now
        ? record.cooldownUntil - now
        : undefined;
    const lastError: ModelHealthReportEntry["lastError"] =
      record.lastError !== undefined
        ? {
            ...record.lastError,
            at: new Date(record.lastError.at).toISOString(),
          }
        : undefined;
    return {
      model: record.model,
      ...(record.displayName !== undefined
        ? { displayName: record.displayName }
        : {}),
      discovered: true,
      freeTierEligibility: record.eligibility,
      ...(record.eligibilityReason !== undefined
        ? { eligibilityReason: record.eligibilityReason }
        : {}),
      capabilities: record.capabilities,
      inPool: record.inPool,
      active: false,
      status,
      available,
      ...(record.cooldownUntil !== undefined && record.cooldownUntil > now
        ? { cooldownUntil: new Date(record.cooldownUntil).toISOString() }
        : {}),
      ...(cooldownRemainingMs !== undefined ? { cooldownRemainingMs } : {}),
      ...(lastError !== undefined ? { lastError } : {}),
      successes: record.successes,
      failures: record.failures,
      consecutiveFailures: record.consecutiveFailures,
      ...(record.latencyMs !== undefined
        ? { latencyMs: record.latencyMs }
        : {}),
      ...(record.lastUsedAt !== undefined
        ? { lastUsedAt: new Date(record.lastUsedAt).toISOString() }
        : {}),
      quota: record.quota,
    };
  });

  const availableModels = entries.filter((entry) => entry.available);
  const lastModelUsed = options.lastModelUsed ?? null;
  const activeModel =
    lastModelUsed !== null &&
    all.some((record) => record.model === lastModelUsed)
      ? lastModelUsed
      : (availableModels[0]?.model ?? null);
  for (const entry of entries) {
    entry.active = entry.model === activeModel;
  }

  return {
    generatedAt: new Date(now).toISOString(),
    activeModel,
    lastModelUsed,
    summary: {
      discovered: entries.length,
      eligible: entries.filter(
        (entry) => entry.freeTierEligibility === "eligible",
      ).length,
      inPool: entries.filter((entry) => entry.inPool).length,
      available: availableModels.length,
      coolingDown: entries.filter((entry) => entry.status === "cooling_down")
        .length,
      quotaExhausted: entries.filter(
        (entry) => entry.status === "quota_exhausted",
      ).length,
      unverified: entries.filter(
        (entry) => entry.freeTierEligibility === "unverified",
      ).length,
      ineligible: entries.filter(
        (entry) => entry.freeTierEligibility === "ineligible",
      ).length,
    },
    models: entries,
  };
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  if (totalSeconds < 60) return `${String(totalSeconds)}s`;
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return `${String(minutes)}m`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  if (hours < 24) return `${String(hours)}h${String(remMinutes)}m`;
  const days = Math.floor(hours / 24);
  return `${String(days)}d${String(hours % 24)}h`;
}

/** Plain-text report for Telegram / logs (no Markdown, no secrets). */
export function formatModelHealthReport(report: ModelHealthReport): string {
  const lines: string[] = [
    "ROYS Gemini model health",
    `Generated: ${report.generatedAt}`,
    `Active model: ${report.activeModel ?? "none"}`,
    `Discovered: ${String(report.summary.discovered)} | eligible: ${String(report.summary.eligible)} | in pool: ${String(report.summary.inPool)} | available: ${String(report.summary.available)}`,
    `Cooling down: ${String(report.summary.coolingDown)} | quota exhausted: ${String(report.summary.quotaExhausted)} | unverified: ${String(report.summary.unverified)} | ineligible: ${String(report.summary.ineligible)}`,
    "",
  ];

  for (const entry of report.models) {
    const tools =
      entry.capabilities.functionCalling === true
        ? "tools"
        : entry.capabilities.functionCalling === false
          ? "no-tools"
          : "tools?";
    const cooldown =
      entry.cooldownRemainingMs !== undefined
        ? ` | cooldown ${formatDuration(entry.cooldownRemainingMs)}`
        : "";
    const lastError =
      entry.lastError !== undefined
        ? ` | last error ${entry.lastError.code}:${entry.lastError.reason}${entry.lastError.status !== undefined ? ` (${String(entry.lastError.status)})` : ""}`
        : "";
    const latency =
      entry.latencyMs !== undefined
        ? ` | ${String(Math.round(entry.latencyMs))}ms`
        : "";
    lines.push(
      `- ${entry.model}${entry.active ? " [ACTIVE]" : ""} | ${entry.freeTierEligibility}${entry.eligibilityReason !== undefined ? ` (${entry.eligibilityReason})` : ""} | ${tools} | ${entry.status} | ok ${String(entry.successes)} / fail ${String(entry.failures)}${latency}${cooldown}${lastError}`,
    );
  }
  return lines.join("\n");
}
