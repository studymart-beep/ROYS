import { describe, expect, it } from "vitest";
import {
  dailyResetDelayMs,
  nextPacificMidnight,
  pacificDateKey,
  parseApiErrorPayload,
  parseDurationMs,
  parseQuotaError,
} from "../src/ai/quota.js";

function apiErrorBody(
  message: string,
  details: Array<Record<string, unknown>> = [],
): string {
  return JSON.stringify({
    error: {
      code: 429,
      message,
      status: "RESOURCE_EXHAUSTED",
      details,
    },
  });
}

describe("parseDurationMs", () => {
  it("parses RetryInfo second strings including fractions", () => {
    expect(parseDurationMs("78830s")).toBe(78_830_000);
    expect(parseDurationMs("1.5s")).toBe(1500);
    expect(parseDurationMs("0s")).toBe(0);
  });

  it("parses human readable h/m/s durations", () => {
    expect(parseDurationMs("21h45m23.166s")).toBe(
      21 * 3_600_000 + 45 * 60_000 + 23_166,
    );
    expect(parseDurationMs("2m")).toBe(120_000);
  });

  it("returns undefined for empty or malformed values", () => {
    expect(parseDurationMs("")).toBeUndefined();
    expect(parseDurationMs("soon")).toBeUndefined();
    expect(parseDurationMs("12x")).toBeUndefined();
  });
});

describe("parseQuotaError", () => {
  it("recognises a free-tier RPM 429 and extracts limit, scope and retry delay", () => {
    const raw = apiErrorBody(
      "Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 5, model: gemini-free, description: Generate content requests per minute (RPM) limit exceeded",
      [
        {
          "@type": "type.googleapis.com/google.rpc.QuotaFailure",
          violations: [
            {
              quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier",
              quotaMetric:
                "generativelanguage.googleapis.com/generate_content_free_tier_requests",
              quotaDimensions: { model: "gemini-free" },
              description:
                "Generate content requests per minute (RPM) limit exceeded",
            },
          ],
        },
        {
          "@type": "type.googleapis.com/google.rpc.RetryInfo",
          retryDelay: "30s",
        },
      ],
    );

    const parsed = parseQuotaError(raw);
    expect(parsed.paidOnly).toBe(false);
    expect(parsed.scopes).toContain("rpm");
    expect(parsed.limits.rpm).toBe(5);
    expect(parsed.retryDelayMs).toBe(30_000);
  });

  it("extracts the retry delay from the human readable message when RetryInfo is absent", () => {
    const raw = apiErrorBody(
      "Quota exceeded ... limit: 20, model: gemini-free, description: Generate content requests per day (RPD) limit exceeded. Please retry in 21h45m23.166s.",
      [
        {
          "@type": "type.googleapis.com/google.rpc.QuotaFailure",
          violations: [
            {
              quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier",
              quotaMetric:
                "generativelanguage.googleapis.com/generate_content_free_tier_requests",
              description:
                "Generate content requests per day (RPD) limit exceeded",
            },
          ],
        },
      ],
    );

    const parsed = parseQuotaError(raw);
    expect(parsed.paidOnly).toBe(false);
    expect(parsed.scopes).toContain("rpd");
    expect(parsed.limits.rpd).toBe(20);
    expect(parsed.retryDelayMs).toBe(21 * 3_600_000 + 45 * 60_000 + 23_166);
  });

  it("classifies token-per-minute and token-per-day quotas", () => {
    const tpm = parseQuotaError(
      apiErrorBody(
        "Quota exceeded ... limit: 250000, model: gemini-free, description: input tokens per minute limit exceeded",
        [
          {
            "@type": "type.googleapis.com/google.rpc.QuotaFailure",
            violations: [
              {
                quotaId: "GenerateContentInputTokensPerModelPerMinute-FreeTier",
                quotaMetric:
                  "generativelanguage.googleapis.com/input_token_count",
                description: "input tokens per minute limit exceeded",
              },
            ],
          },
        ],
      ),
    );
    expect(tpm.paidOnly).toBe(false);
    expect(tpm.scopes).toContain("tpm");
    expect(tpm.limits.tpm).toBe(250_000);

    const tpd = parseQuotaError(
      apiErrorBody(
        "Quota exceeded ... limit: 1000000, model: gemini-free, description: input tokens per day limit exceeded",
        [
          {
            "@type": "type.googleapis.com/google.rpc.QuotaFailure",
            violations: [
              {
                quotaId: "GenerateContentInputTokensPerModelPerDay-FreeTier",
                quotaMetric:
                  "generativelanguage.googleapis.com/input_token_count",
                description: "input tokens per day limit exceeded",
              },
            ],
          },
        ],
      ),
    );
    expect(tpd.paidOnly).toBe(false);
    expect(tpd.scopes).toContain("tpd");
    expect(tpd.limits.tpd).toBe(1_000_000);
  });

  it("recognises paid-only models from limit 0 and long RetryInfo", () => {
    const raw = apiErrorBody(
      "Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_paid_tier_input_token_count, limit: 0, model: gemini-pro-latest",
      [
        {
          "@type": "type.googleapis.com/google.rpc.QuotaFailure",
          violations: [
            {
              quotaId:
                "GenerateContentPaidTierInputTokensPerMinutePerProjectPerModel-FreeTier",
              quotaMetric:
                "generativelanguage.googleapis.com/generate_content_paid_tier_input_token_count",
              description: "Paid tier input tokens per minute limit exceeded",
            },
          ],
        },
        {
          "@type": "type.googleapis.com/google.rpc.RetryInfo",
          retryDelay: "78830s",
        },
      ],
    );

    const parsed = parseQuotaError(raw);
    expect(parsed.paidOnly).toBe(true);
    expect(parsed.retryDelayMs).toBe(78_830_000);
  });

  it("recognises explicit paid-tier wording even without a limit line", () => {
    const raw = apiErrorBody(
      "This model is not available on the free tier. Please enable billing.",
    );
    expect(parseQuotaError(raw).paidOnly).toBe(true);
  });

  it("does not misclassify a plain free-tier 429 as paid-only", () => {
    const raw = apiErrorBody(
      "Quota exceeded ... limit: 15, model: gemini-free, description: Generate content requests per minute (RPM) limit exceeded",
      [
        {
          "@type": "type.googleapis.com/google.rpc.QuotaFailure",
          violations: [
            {
              quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier",
              description:
                "Generate content requests per minute (RPM) limit exceeded",
            },
          ],
        },
      ],
    );
    expect(parseQuotaError(raw).paidOnly).toBe(false);
  });
});

describe("parseApiErrorPayload", () => {
  it("parses SDK JSON-stringified error messages recursively", () => {
    const nested = apiErrorBody("inner failure", [
      {
        "@type": "type.googleapis.com/google.rpc.RetryInfo",
        retryDelay: "5s",
      },
    ]);
    const payload = parseApiErrorPayload(
      JSON.stringify({ error: { message: nested } }),
    );
    expect(payload.text).toContain("inner failure");
    expect(payload.retryDelayMs).toBe(5000);
  });

  it("falls back to raw text for non-JSON errors", () => {
    const payload = parseApiErrorPayload("plain failure");
    expect(payload.text).toBe("plain failure");
    expect(payload.violations).toEqual([]);
  });
});

describe("Pacific quota reset helpers", () => {
  it("uses the Pacific calendar date at UTC midnight boundaries", () => {
    // 2027-01-02T07:59:59Z is 2027-01-01 23:59:59 PST.
    expect(pacificDateKey(Date.UTC(2027, 0, 2, 7, 59, 59))).toBe("2027-01-01");
    // 2027-01-02T08:00:00Z is 2027-01-02 00:00:00 PST.
    expect(pacificDateKey(Date.UTC(2027, 0, 2, 8, 0, 0))).toBe("2027-01-02");
  });

  it("computes next midnight in winter (PST, UTC-8)", () => {
    const now = Date.UTC(2027, 0, 2, 12, 0, 0);
    expect(nextPacificMidnight(now)).toBe(Date.UTC(2027, 0, 3, 8, 0, 0));
    expect(dailyResetDelayMs(now)).toBe(Date.UTC(2027, 0, 3, 8, 0, 1) - now);
  });

  it("computes next midnight in summer (PDT, UTC-7)", () => {
    const now = Date.UTC(2027, 6, 1, 12, 0, 0);
    expect(nextPacificMidnight(now)).toBe(Date.UTC(2027, 6, 2, 7, 0, 0));
  });

  it("handles spring-forward and fall-back transition days", () => {
    // 2027-03-14 is the US spring-forward day.
    const spring = Date.UTC(2027, 2, 14, 9, 0, 0);
    expect(nextPacificMidnight(spring)).toBe(Date.UTC(2027, 2, 15, 7, 0, 0));
    // 2027-11-07 is the US fall-back day.
    const fall = Date.UTC(2027, 10, 7, 12, 0, 0);
    expect(nextPacificMidnight(fall)).toBe(Date.UTC(2027, 10, 8, 8, 0, 0));
  });
});
