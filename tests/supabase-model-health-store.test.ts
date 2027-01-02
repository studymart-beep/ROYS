import { describe, expect, it } from "vitest";
import type { ModelHealthRecord } from "../src/ai/model-health.js";
import { createSupabaseModelHealthStore } from "../src/db/model-health-store.js";
import { DatabaseError } from "../src/db/errors.js";
import { createFakeSupabase } from "./helpers/fake-supabase.js";

const NOW = Date.UTC(2027, 0, 2, 12, 0, 0);

function record(overrides: Partial<ModelHealthRecord> = {}): ModelHealthRecord {
  return {
    model: "gemini-a-pro",
    displayName: "Gemini A Pro",
    description: "Test model",
    discoveredAt: NOW - 60_000,
    lastDiscoveredAt: NOW,
    lastCheckedAt: NOW - 1000,
    lastVerifiedAt: NOW - 1000,
    eligibility: "eligible",
    capabilities: {
      text: true,
      functionCalling: true,
      inputTokenLimit: 1_000_000,
      outputTokenLimit: 65_536,
      thinking: true,
      methods: ["generateContent", "countTokens"],
    },
    status: "available",
    inPool: true,
    lastError: {
      code: "rate_limited",
      status: 429,
      reason: "quota_rpm",
      at: NOW - 5000,
      quotaScopes: ["rpm"],
    },
    cooldownUntil: NOW + 30_000,
    consecutiveFailures: 1,
    successes: 3,
    failures: 2,
    latencyMs: 1234.6,
    quota: {
      learnedLimits: { rpm: 5, rpd: 20 },
      lastQuotaErrorAt: NOW - 5000,
      lastQuotaScopes: ["rpm"],
      dailyDate: "2027-01-02",
      dailyRequests: 4,
      dailyTokens: 1000,
    },
    lastUsedAt: NOW - 2000,
    ...overrides,
  };
}

describe("Supabase model health store", () => {
  it("upserts and loads health records keyed by model_id", async () => {
    const fake = createFakeSupabase();
    const store = createSupabaseModelHealthStore({ db: fake.db });

    const first = record();
    const second = record({
      model: "gemini-b-lite",
      status: "quota_exhausted",
      cooldownUntil: NOW + 60_000,
      eligibility: "eligible",
      lastError: {
        code: "rate_limited",
        status: 429,
        reason: "quota_rpd",
        at: NOW - 1000,
        quotaScopes: ["rpd"],
      },
      quota: { learnedLimits: { rpd: 20 } },
    });

    await store.save(first);
    await store.save(second);
    // Upsert applies by primary key model_id rather than duplicating rows.
    await store.save({ ...first, successes: 4 });
    await store.save({ ...first, successes: 4 });

    expect(fake.state.geminiModelHealth).toHaveLength(2);
    expect(fake.state.geminiModelHealth[0]).toMatchObject({
      model_id: "gemini-a-pro",
      display_name: "Gemini A Pro",
      free_tier_eligibility: "eligible",
      status: "available",
      in_pool: true,
      consecutive_failures: 1,
      success_count: 4,
      failure_count: 2,
      latency_ms: 1235,
      quota: { learnedLimits: { rpm: 5, rpd: 20 } },
    });

    const loaded = await store.loadAll();
    expect(loaded).toHaveLength(2);
    const loadedA = loaded.find((item) => item.model === "gemini-a-pro");
    const loadedB = loaded.find((item) => item.model === "gemini-b-lite");
    expect(loadedA).toMatchObject({
      model: "gemini-a-pro",
      displayName: "Gemini A Pro",
      discoveredAt: NOW - 60_000,
      lastDiscoveredAt: NOW,
      lastCheckedAt: NOW - 1000,
      lastVerifiedAt: NOW - 1000,
      eligibility: "eligible",
      status: "available",
      inPool: true,
      consecutiveFailures: 1,
      successes: 4,
      failures: 2,
      latencyMs: 1235,
      cooldownUntil: NOW + 30_000,
      lastUsedAt: NOW - 2000,
      lastError: {
        code: "rate_limited",
        status: 429,
        reason: "quota_rpm",
        at: NOW - 5000,
        quotaScopes: ["rpm"],
      },
      quota: {
        learnedLimits: { rpm: 5, rpd: 20 },
        lastQuotaErrorAt: NOW - 5000,
        lastQuotaScopes: ["rpm"],
        dailyDate: "2027-01-02",
        dailyRequests: 4,
        dailyTokens: 1000,
      },
    });
    expect(loadedB).toMatchObject({
      model: "gemini-b-lite",
      status: "quota_exhausted",
      cooldownUntil: NOW + 60_000,
    });
  });

  it("handles records with optional fields absent", async () => {
    const fake = createFakeSupabase();
    const store = createSupabaseModelHealthStore({ db: fake.db });
    const minimal: ModelHealthRecord = {
      model: "gemini-minimal",
      discoveredAt: NOW,
      lastDiscoveredAt: NOW,
      eligibility: "unverified",
      capabilities: { text: "unknown", functionCalling: "unknown" },
      status: "unverified",
      inPool: false,
      consecutiveFailures: 0,
      successes: 0,
      failures: 0,
      quota: {},
    };
    await store.save(minimal);
    const [loaded] = await store.loadAll();
    expect(loaded).toEqual(minimal);
  });

  it("surfaces database errors as DatabaseError with operation metadata", async () => {
    const fake = createFakeSupabase();
    const store = createSupabaseModelHealthStore({ db: fake.db });

    fake.failNext({
      method: "POST",
      table: "gemini_model_health",
      status: 503,
      errorBody: { message: "sensitive database detail" },
    });
    const saveError = await store
      .save(record())
      .catch((error: unknown) => error);
    expect(saveError).toBeInstanceOf(DatabaseError);
    expect((saveError as DatabaseError).code).toBe("unavailable");
    expect((saveError as DatabaseError).operation).toBe("saveModelHealth");
    expect(String(saveError)).not.toContain("sensitive database detail");

    fake.failNext({
      method: "GET",
      table: "gemini_model_health",
      status: 500,
      errorBody: { message: "sensitive database detail" },
    });
    const loadError = await store.loadAll().catch((error: unknown) => error);
    expect(loadError).toBeInstanceOf(DatabaseError);
    expect((loadError as DatabaseError).operation).toBe("loadModelHealth");
  });

  it("rejects malformed stored rows as schema errors", async () => {
    const fake = createFakeSupabase();
    const store = createSupabaseModelHealthStore({ db: fake.db });
    fake.state.geminiModelHealth.push({
      model_id: "",
      display_name: null,
      description: null,
      first_discovered_at: "not-a-date",
      last_discovered_at: "not-a-date",
      last_checked_at: null,
      last_verified_at: null,
      free_tier_eligibility: "eligible",
      eligibility_reason: null,
      capabilities: {},
      status: "available",
      in_pool: true,
      last_error: null,
      cooldown_until: null,
      consecutive_failures: 0,
      success_count: 0,
      failure_count: 0,
      latency_ms: null,
      quota: {},
      last_used_at: null,
    });
    const error = await store.loadAll().catch((error: unknown) => error);
    expect(error).toBeInstanceOf(DatabaseError);
    expect((error as DatabaseError).code).toBe("schema");
  });
});
