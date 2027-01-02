import { describe, expect, it } from "vitest";
import { GeminiError, redactSecrets } from "../src/ai/errors.js";
import {
  allModelsUnavailableError,
  classifyModelFailure,
} from "../src/ai/model-errors.js";
import { parseQuotaError } from "../src/ai/quota.js";

const NOW = Date.UTC(2027, 0, 2, 12, 0, 0);

function httpError(status: number, body: unknown = "boom"): Error {
  const message = typeof body === "string" ? body : JSON.stringify(body);
  return Object.assign(new Error(message), { status });
}

function quotaBody(options: {
  limit: number | string;
  description: string;
  quotaId: string;
  retryDelay?: string;
  includeLimitLine?: boolean;
}): string {
  const lines = [
    `Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests${options.includeLimitLine === false ? "" : `, limit: ${String(options.limit)}, model: gemini-test, description: ${options.description}`}`,
  ];
  return JSON.stringify({
    error: {
      code: 429,
      message: lines.join("\n"),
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

describe("classifyModelFailure", () => {
  it("classifies a free-tier RPM 429 as a quota failure with a retry-derived cooldown", () => {
    const body = quotaBody({
      limit: 5,
      description: "Generate content requests per minute (RPM) limit exceeded",
      quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier",
      retryDelay: "30s",
    });
    const failure = classifyModelFailure(httpError(429, body), NOW);

    expect(failure.kind).toBe("quota");
    expect(failure.code).toBe("rate_limited");
    expect(failure.fatal).toBe(false);
    expect(failure.transientRetry).toBe(false);
    expect(failure.quotaScopes).toContain("rpm");
    expect(failure.learnedLimits?.rpm).toBe(5);
    expect(failure.baseCooldownMs).toBe(31_000);
  });

  it("uses the next Pacific midnight for daily quota failures without RetryInfo", () => {
    const body = quotaBody({
      limit: 20,
      description: "Generate content requests per day (RPD) limit exceeded",
      quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier",
    });
    const failure = classifyModelFailure(httpError(429, body), NOW);

    expect(failure.kind).toBe("quota");
    expect(failure.quotaScopes).toContain("rpd");
    expect(failure.learnedLimits?.rpd).toBe(20);
    // 2027-01-03 08:00:00Z is the next Pacific midnight plus a 1s buffer.
    expect(NOW + failure.baseCooldownMs).toBe(Date.UTC(2027, 0, 3, 8, 0, 1));
  });

  it("classifies zero-limit paid-tier 429s as paid_only, not quota", () => {
    const body = quotaBody({
      limit: 0,
      description: "Paid tier input tokens per minute limit exceeded",
      quotaId:
        "GenerateContentPaidTierInputTokensPerMinutePerProjectPerModel-FreeTier",
      retryDelay: "78830s",
    });
    const failure = classifyModelFailure(httpError(429, body), NOW);

    expect(failure.kind).toBe("paid_only");
    expect(failure.paidOnly).toBe(true);
    expect(failure.fatal).toBe(false);
    expect(failure.reason).toBe("paid_only_zero_free_tier_quota");
    expect(failure.baseCooldownMs).toBe(24 * 60 * 60 * 1000);
    expect(failure.retryAfterMs).toBe(78_830_000);
    // A zero limit must not become a learned positive quota limit.
    expect(failure.learnedLimits?.rpm ?? 0).toBeLessThanOrEqual(0);
  });

  it("classifies 503 as temporarily unavailable and 500 as a retryable server error", () => {
    const unavailable = classifyModelFailure(httpError(503), NOW);
    expect(unavailable.kind).toBe("unavailable");
    expect(unavailable.code).toBe("server_error");
    expect(unavailable.fatal).toBe(false);
    expect(unavailable.transientRetry).toBe(false);
    expect(unavailable.baseCooldownMs).toBe(60_000);

    const server = classifyModelFailure(httpError(500), NOW);
    expect(server.kind).toBe("server_error");
    expect(server.fatal).toBe(false);
    expect(server.transientRetry).toBe(true);
    expect(server.baseCooldownMs).toBe(15_000);

    expect(classifyModelFailure(httpError(502), NOW).transientRetry).toBe(true);
    expect(classifyModelFailure(httpError(504), NOW).transientRetry).toBe(true);
  });

  it("classifies 404 as not_found and non-fatal so the engine can fail over", () => {
    const failure = classifyModelFailure(
      httpError(404, "models/gemini-x is not found"),
      NOW,
    );
    expect(failure.kind).toBe("not_found");
    expect(failure.fatal).toBe(false);
    expect(failure.reason).toBe("model_not_available_to_project");
  });

  it("classifies tool/function-calling 400s as capability failures", () => {
    const failure = classifyModelFailure(
      httpError(
        400,
        "Function call is missing a thought_signature in functionCall parts. This is required for tools to work correctly.",
      ),
      NOW,
    );
    expect(failure.kind).toBe("capability");
    expect(failure.toolUnsupported).toBe(true);
    expect(failure.fatal).toBe(false);

    const unsupported = classifyModelFailure(
      httpError(400, "Function calling is not supported for this model."),
      NOW,
    );
    expect(unsupported.kind).toBe("capability");
    expect(unsupported.toolUnsupported).toBe(true);
  });

  it("classifies genuinely invalid requests as fatal", () => {
    const failure = classifyModelFailure(
      httpError(400, "Request contains an invalid argument."),
      NOW,
    );
    expect(failure.kind).toBe("invalid_request");
    expect(failure.fatal).toBe(true);
  });

  it("classifies authentication failures as fatal", () => {
    expect(classifyModelFailure(httpError(401), NOW).kind).toBe("auth");
    const badKey = classifyModelFailure(
      httpError(400, "API key not valid. Please pass a valid API key."),
      NOW,
    );
    expect(badKey.kind).toBe("auth");
    expect(badKey.fatal).toBe(true);
  });

  it("classifies timeouts and network failures as non-fatal", () => {
    const timeout = Object.assign(new Error("aborted"), {
      name: "TimeoutError",
    });
    expect(classifyModelFailure(timeout, NOW).kind).toBe("timeout");
    expect(classifyModelFailure(new TypeError("fetch failed"), NOW).kind).toBe(
      "network",
    );
    expect(classifyModelFailure(httpError(408), NOW).kind).toBe("timeout");
  });

  it("defensively classifies wrapped all_models_unavailable errors", () => {
    const failure = classifyModelFailure(
      allModelsUnavailableError(["gemini-a"], "gemini-a:quota_rpd", 1),
      NOW,
    );
    expect(failure.kind).toBe("unavailable");
    expect(failure.code).toBe("all_models_unavailable");
  });
});

describe("allModelsUnavailableError", () => {
  it("carries safe diagnostics and tried models", () => {
    const error = allModelsUnavailableError(
      ["gemini-a", "gemini-b"],
      "gemini-a:quota_rpm, gemini-b:temporarily_unavailable",
      2,
    );
    expect(error).toBeInstanceOf(GeminiError);
    expect(error.code).toBe("all_models_unavailable");
    expect(error.triedModels).toEqual(["gemini-a", "gemini-b"]);
    expect(error.attempts).toBe(2);
    expect(error.retryable).toBe(true);
    expect(error.message).toContain("gemini-a:quota_rpm");
  });
});

describe("redactSecrets", () => {
  it("removes credential-shaped tokens from diagnostic text", () => {
    const text =
      "failed with AIzaSySyntheticSecretValue_0123456789 and AQ.SyntheticAuthBody_0123456789";
    const redacted = redactSecrets(text);
    expect(redacted).not.toContain("AIzaSySyntheticSecretValue");
    expect(redacted).not.toContain("AQ.SyntheticAuthBody");
    expect(redacted).toContain("[redacted-key]");
  });
});

describe("quota parsing integration", () => {
  it("parses the same paid-tier body identically through parseQuotaError", () => {
    const body = quotaBody({
      limit: 0,
      description: "Paid tier requests per minute limit exceeded",
      quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier",
      retryDelay: "78830s",
    });
    const parsed = parseQuotaError(body);
    expect(parsed.paidOnly).toBe(true);
    expect(parsed.retryDelayMs).toBe(78_830_000);
  });
});
