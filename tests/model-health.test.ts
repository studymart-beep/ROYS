import { describe, expect, it } from "vitest";
import {
  buildModelHealthReport,
  createInMemoryModelHealthStore,
  deriveOperationalStatus,
  formatModelHealthReport,
  isModelAvailable,
  type ModelHealthRecord,
} from "../src/ai/model-health.js";

const NOW = Date.UTC(2027, 0, 2, 12, 0, 0);

function record(overrides: Partial<ModelHealthRecord> = {}): ModelHealthRecord {
  return {
    model: "gemini-free",
    discoveredAt: NOW - 60_000,
    lastDiscoveredAt: NOW,
    lastCheckedAt: NOW - 1000,
    lastVerifiedAt: NOW - 1000,
    eligibility: "eligible",
    capabilities: {
      text: true,
      functionCalling: true,
      methods: ["generateContent"],
    },
    status: "available",
    inPool: true,
    consecutiveFailures: 0,
    successes: 2,
    failures: 0,
    latencyMs: 1234,
    quota: { learnedLimits: { rpm: 5, rpd: 20 } },
    ...overrides,
  };
}

describe("model operational status", () => {
  it("reports an eligible pool model with no active cooldown as available", () => {
    const item = record();
    expect(deriveOperationalStatus(item, NOW)).toBe("available");
    expect(isModelAvailable(item, NOW)).toBe(true);
  });

  it("keeps ineligible and unverified models unavailable", () => {
    expect(
      deriveOperationalStatus(
        record({
          eligibility: "ineligible",
          status: "disabled",
          inPool: false,
        }),
        NOW,
      ),
    ).toBe("disabled");
    expect(
      deriveOperationalStatus(
        record({
          eligibility: "ineligible",
          status: "unavailable",
          inPool: false,
        }),
        NOW,
      ),
    ).toBe("unavailable");
    const unverified = record({
      eligibility: "unverified",
      status: "unverified",
      inPool: false,
    });
    expect(deriveOperationalStatus(unverified, NOW)).toBe("unverified");
    expect(isModelAvailable(unverified, NOW)).toBe(false);
  });

  it("reports active cooldowns as cooling_down or quota_exhausted", () => {
    const cooling = record({
      status: "cooling_down",
      cooldownUntil: NOW + 30_000,
    });
    expect(deriveOperationalStatus(cooling, NOW)).toBe("cooling_down");
    expect(isModelAvailable(cooling, NOW)).toBe(false);

    const quota = record({
      status: "quota_exhausted",
      cooldownUntil: NOW + 60_000,
    });
    expect(deriveOperationalStatus(quota, NOW)).toBe("quota_exhausted");
    expect(isModelAvailable(quota, NOW)).toBe(false);
  });

  it("returns models to available after cooldown expiry", () => {
    expect(
      deriveOperationalStatus(
        record({ status: "cooling_down", cooldownUntil: NOW - 1 }),
        NOW,
      ),
    ).toBe("available");
    expect(
      deriveOperationalStatus(
        record({ status: "quota_exhausted", cooldownUntil: NOW - 1 }),
        NOW,
      ),
    ).toBe("available");
  });

  it("treats verified text-only models as available for tool-free use", () => {
    const textOnly = record({
      capabilities: { text: true, functionCalling: false },
    });
    expect(deriveOperationalStatus(textOnly, NOW)).toBe("available");
    expect(isModelAvailable(textOnly, NOW)).toBe(true);
  });
});

describe("buildModelHealthReport", () => {
  it("includes discovered models, eligibility, capabilities, status and counters", () => {
    const eligible = record({
      model: "gemini-a",
      successes: 4,
      failures: 1,
      lastUsedAt: NOW - 500,
    });
    const quota = record({
      model: "gemini-b",
      status: "quota_exhausted",
      cooldownUntil: NOW + 60_000,
      lastError: {
        code: "rate_limited",
        status: 429,
        reason: "quota_rpd",
        at: NOW - 1000,
        quotaScopes: ["rpd"],
      },
      quota: { learnedLimits: { rpd: 20 }, lastQuotaScopes: ["rpd"] },
    });
    const paid = record({
      model: "gemini-paid",
      eligibility: "ineligible",
      eligibilityReason: "paid_only_zero_free_tier_quota",
      status: "disabled",
      inPool: false,
      capabilities: { text: "unknown", functionCalling: "unknown" },
    });

    const report = buildModelHealthReport([eligible, quota, paid], {
      now: NOW,
      lastModelUsed: "gemini-a",
    });

    expect(report.activeModel).toBe("gemini-a");
    expect(report.lastModelUsed).toBe("gemini-a");
    expect(report.summary).toEqual({
      discovered: 3,
      eligible: 2,
      inPool: 2,
      available: 1,
      coolingDown: 0,
      quotaExhausted: 1,
      unverified: 0,
      ineligible: 1,
    });
    expect(report.models.map((entry) => entry.model)).toEqual([
      "gemini-a",
      "gemini-b",
      "gemini-paid",
    ]);
    const a = report.models[0]!;
    expect(a.active).toBe(true);
    expect(a.freeTierEligibility).toBe("eligible");
    expect(a.capabilities.functionCalling).toBe(true);
    expect(a.successes).toBe(4);
    expect(a.failures).toBe(1);
    expect(a.lastUsedAt).toBe(new Date(NOW - 500).toISOString());
    expect(a.available).toBe(true);

    const b = report.models[1]!;
    expect(b.active).toBe(false);
    expect(b.status).toBe("quota_exhausted");
    expect(b.available).toBe(false);
    expect(b.cooldownUntil).toBe(new Date(NOW + 60_000).toISOString());
    expect(b.cooldownRemainingMs).toBe(60_000);
    expect(b.lastError).toMatchObject({
      code: "rate_limited",
      reason: "quota_rpd",
      status: 429,
      at: new Date(NOW - 1000).toISOString(),
      quotaScopes: ["rpd"],
    });
    expect(b.quota.learnedLimits).toEqual({ rpd: 20 });

    const paidReport = report.models[2]!;
    expect(paidReport.freeTierEligibility).toBe("ineligible");
    expect(paidReport.eligibilityReason).toBe("paid_only_zero_free_tier_quota");
    expect(paidReport.available).toBe(false);
  });

  it("falls back to the first available model when there is no last-used model", () => {
    const report = buildModelHealthReport(
      [
        record({ model: "gemini-b" }),
        record({
          model: "gemini-a",
          eligibility: "ineligible",
          status: "disabled",
          inPool: false,
        }),
      ],
      { now: NOW },
    );
    expect(report.activeModel).toBe("gemini-b");
    expect(report.models.find((m) => m.model === "gemini-b")?.active).toBe(
      true,
    );
  });
});

describe("formatModelHealthReport", () => {
  it("formats a plain-text operator report without secrets", () => {
    const report = buildModelHealthReport(
      [
        record({
          model: "gemini-a",
          lastError: {
            code: "server_error",
            status: 503,
            reason: "temporarily_unavailable",
            at: NOW - 1000,
          },
          status: "cooling_down",
          cooldownUntil: NOW + 45_000,
          failures: 2,
          successes: 5,
        }),
      ],
      { now: NOW, lastModelUsed: "gemini-a" },
    );
    const text = formatModelHealthReport(report);
    expect(text).toContain("ROYS Gemini model health");
    expect(text).toContain("Active model: gemini-a");
    expect(text).toContain("Discovered: 1 | eligible: 1");
    expect(text).toContain("- gemini-a [ACTIVE]");
    expect(text).toContain("tools");
    expect(text).toContain("cooling_down");
    expect(text).toContain("ok 5 / fail 2");
    expect(text).toContain("cooldown 45s");
    expect(text).toContain(
      "last error server_error:temporarily_unavailable (503)",
    );
    expect(text).not.toContain("AIza");
  });
});

describe("in-memory model health store", () => {
  it("loads and saves defensive clones", async () => {
    const store = createInMemoryModelHealthStore([record()]);
    const loaded = await store.loadAll();
    loaded[0]!.successes = 99;
    expect((await store.loadAll())[0]!.successes).toBe(2);

    const updated = record({ successes: 3, model: "gemini-new" });
    await store.save(updated);
    updated.successes = 100;
    const snapshot = store.snapshot();
    expect(snapshot.find((r) => r.model === "gemini-new")?.successes).toBe(3);
  });
});
