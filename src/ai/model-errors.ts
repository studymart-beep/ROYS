import { GeminiError, type GeminiErrorCode } from "./errors.js";
import {
  dailyResetDelayMs,
  parseApiErrorPayload,
  parseQuotaError,
  type QuotaScope,
} from "./quota.js";

/**
 * Failure classification for a single Gemini model call.
 *
 * The multi-model engine uses this to decide whether to cool a model down,
 * switch to another eligible model, retry the same model, or stop and report
 * a request-level failure (bad key / genuinely invalid request).
 */
export type ModelFailureKind =
  | "auth"
  | "invalid_request"
  | "capability"
  | "paid_only"
  | "not_found"
  | "quota"
  | "unavailable"
  | "server_error"
  | "timeout"
  | "network"
  | "empty_response"
  | "unknown";

export interface ModelFailure {
  kind: ModelFailureKind;
  code: GeminiErrorCode;
  status?: number;
  reason: string;
  /** Request-level failures must not be retried on another model. */
  fatal: boolean;
  /** A short same-model retry with backoff is allowed (HTTP 500 etc.). */
  transientRetry: boolean;
  /** Base cooldown before the model may be tried again. */
  baseCooldownMs: number;
  /** Absolute retry delay from Google (429 RetryInfo), if provided. */
  retryAfterMs?: number;
  /** Quota scopes that were reported exhausted. */
  quotaScopes?: QuotaScope[];
  /** Learned positive limits from the 429 body (0 means paid-only). */
  learnedLimits?: Partial<Record<QuotaScope, number>>;
  /** Model is paid-only / has zero free-tier quota. */
  paidOnly?: boolean;
  /** The failure is specific to function-calling / tool format support. */
  toolUnsupported?: boolean;
}

export const DEFAULT_COOLDOWN_MS = {
  serverError: 15_000,
  unavailable: 60_000,
  timeout: 15_000,
  network: 15_000,
  empty: 30_000,
  capability: 6 * 60 * 60 * 1000,
  notFound: 6 * 60 * 60 * 1000,
  paidOnly: 24 * 60 * 60 * 1000,
} as const;

function errorStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const record = error as { status?: unknown; statusCode?: unknown };
  if (typeof record.status === "number") return record.status;
  if (typeof record.statusCode === "number") return record.statusCode;
  return undefined;
}

function rawErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    const cause =
      error.cause instanceof Error && error.cause.message !== error.message
        ? `\n${error.cause.message}`
        : "";
    return `${error.message}${cause}`;
  }
  return String(error);
}

function quotaCooldownMs(
  scopes: QuotaScope[],
  retryDelayMs: number | undefined,
  now: number,
): number {
  const daily = scopes.includes("rpd") || scopes.includes("tpd");
  if (retryDelayMs !== undefined && Number.isFinite(retryDelayMs)) {
    // Add a small buffer so the next request lands after Google's reset.
    return Math.min(24 * 60 * 60 * 1000, Math.max(1000, retryDelayMs + 1000));
  }
  if (daily) return dailyResetDelayMs(now);
  return 60_000;
}

/** Classify anything thrown by a single model call. */
export function classifyModelFailure(
  error: unknown,
  now: number,
): ModelFailure {
  if (error instanceof GeminiError) {
    if (error.code === "all_models_unavailable") {
      return {
        kind: "unavailable",
        code: "all_models_unavailable",
        reason: error.reason ?? "all_models_unavailable",
        fatal: false,
        transientRetry: false,
        baseCooldownMs: 0,
        ...(error.status !== undefined ? { status: error.status } : {}),
      };
    }
    if (error.code === "unauthenticated" || error.code === "invalid_request") {
      const message = rawErrorMessage(error).toLowerCase();
      const toolIssue = /function.?call|tool|thought.?signature/.test(message);
      return {
        kind: error.code === "unauthenticated" ? "auth" : "invalid_request",
        code: error.code,
        reason: error.code,
        fatal: true,
        transientRetry: false,
        baseCooldownMs: 0,
        ...(error.status !== undefined ? { status: error.status } : {}),
        ...(toolIssue ? { toolUnsupported: true } : {}),
      };
    }
  }

  const name = error instanceof Error ? error.name : "";
  const causeName =
    error instanceof Error && error.cause instanceof Error
      ? error.cause.name
      : "";
  if (
    name === "TimeoutError" ||
    name === "AbortError" ||
    causeName === "TimeoutError"
  ) {
    return {
      kind: "timeout",
      code: "timeout",
      reason: "timeout",
      fatal: false,
      transientRetry: false,
      baseCooldownMs: DEFAULT_COOLDOWN_MS.timeout,
    };
  }

  const raw = rawErrorMessage(error);
  const status = errorStatus(error);
  const payload = parseApiErrorPayload(raw);
  const text = payload.text.length > 0 ? payload.text : raw;
  const lower = text.toLowerCase();

  if (
    status === 401 ||
    (status !== undefined &&
      (status === 400 || status === 403) &&
      /api[ _-]?key|invalid authentication|unauthenticated|credential/.test(
        lower,
      ))
  ) {
    return {
      kind: "auth",
      code: "unauthenticated",
      reason: "authentication_failed",
      fatal: true,
      transientRetry: false,
      baseCooldownMs: 0,
      ...(status !== undefined ? { status } : {}),
    };
  }

  if (status === 429) {
    const quota = parseQuotaError(raw);
    if (quota.paidOnly) {
      return {
        kind: "paid_only",
        code: "invalid_request",
        status,
        reason: "paid_only_zero_free_tier_quota",
        fatal: false,
        transientRetry: false,
        baseCooldownMs: DEFAULT_COOLDOWN_MS.paidOnly,
        ...(quota.retryDelayMs !== undefined
          ? { retryAfterMs: quota.retryDelayMs }
          : {}),
        quotaScopes: quota.scopes,
        learnedLimits: quota.limits,
        paidOnly: true,
      };
    }
    const scopes: QuotaScope[] =
      quota.scopes.length > 0 ? quota.scopes : ["unknown"];
    const retryAfterMs = quota.retryDelayMs;
    const cooldown = quotaCooldownMs(scopes, retryAfterMs, now);
    return {
      kind: "quota",
      code: "rate_limited",
      status,
      reason: `quota_${scopes.join("_")}`,
      fatal: false,
      transientRetry: false,
      baseCooldownMs: cooldown,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      quotaScopes: scopes,
      learnedLimits: quota.limits,
    };
  }

  if (status === 404) {
    return {
      kind: "not_found",
      code: "invalid_request",
      status,
      reason: "model_not_available_to_project",
      fatal: false,
      transientRetry: false,
      baseCooldownMs: DEFAULT_COOLDOWN_MS.notFound,
    };
  }

  if (status === 408) {
    return {
      kind: "timeout",
      code: "timeout",
      status,
      reason: "http_timeout",
      fatal: false,
      transientRetry: false,
      baseCooldownMs: DEFAULT_COOLDOWN_MS.timeout,
    };
  }

  if (status === 503) {
    return {
      kind: "unavailable",
      code: "server_error",
      status,
      reason: "temporarily_unavailable",
      fatal: false,
      transientRetry: false,
      baseCooldownMs: DEFAULT_COOLDOWN_MS.unavailable,
    };
  }

  if (status !== undefined && status >= 500) {
    return {
      kind: "server_error",
      code: "server_error",
      status,
      reason: `http_${status}`,
      fatal: false,
      transientRetry: status === 500 || status === 502 || status === 504,
      baseCooldownMs: DEFAULT_COOLDOWN_MS.serverError,
    };
  }

  if (status === 400 || status === 403 || status === 422) {
    if (
      /unknown model|invalid model|model.*(?:not found|not supported|unavailable)|no longer available|is not found|not available to new users|unsupported model/.test(
        lower,
      )
    ) {
      return {
        kind: "not_found",
        code: "invalid_request",
        status,
        reason: "model_not_available_to_project",
        fatal: false,
        transientRetry: false,
        baseCooldownMs: DEFAULT_COOLDOWN_MS.notFound,
      };
    }

    if (
      /function.?call|function.?declaration|thought.?signature|tool.?call|tool.?use|tools?\b|tool.?config/.test(
        lower,
      ) &&
      /not supported|unsupported|does not support|missing|cannot|only supports|invalid/.test(
        lower,
      )
    ) {
      return {
        kind: "capability",
        code: "invalid_request",
        status,
        reason: "function_calling_unsupported",
        fatal: false,
        transientRetry: false,
        baseCooldownMs: DEFAULT_COOLDOWN_MS.capability,
        toolUnsupported: true,
      };
    }

    if (
      /(?:only supports|does not support|unsupported|not supported|incompatible|unknown name|invalid value|cannot find field)/.test(
        lower,
      )
    ) {
      return {
        kind: "capability",
        code: "invalid_request",
        status,
        reason: "incompatible_request_format",
        fatal: false,
        transientRetry: false,
        baseCooldownMs: DEFAULT_COOLDOWN_MS.capability,
      };
    }

    if (status === 403) {
      return {
        kind: "unavailable",
        code: "unauthenticated",
        status,
        reason: "permission_denied",
        fatal: false,
        transientRetry: false,
        baseCooldownMs: 5 * 60 * 1000,
      };
    }

    return {
      kind: "invalid_request",
      code: "invalid_request",
      status,
      reason: "invalid_request",
      fatal: true,
      transientRetry: false,
      baseCooldownMs: 0,
    };
  }

  if (error instanceof TypeError) {
    return {
      kind: "network",
      code: "network",
      reason: "network_error",
      fatal: false,
      transientRetry: false,
      baseCooldownMs: DEFAULT_COOLDOWN_MS.network,
    };
  }

  if (
    error instanceof GeminiError &&
    /neither text nor tool calls/i.test(error.message)
  ) {
    return {
      kind: "empty_response",
      code: "unknown",
      reason: "empty_response",
      fatal: false,
      transientRetry: false,
      baseCooldownMs: DEFAULT_COOLDOWN_MS.empty,
    };
  }

  return {
    kind: "unknown",
    code: "unknown",
    reason: "unexpected_error",
    fatal: false,
    transientRetry: false,
    baseCooldownMs: 5000,
    ...(status !== undefined ? { status } : {}),
  };
}

/** Build the final GeminiError when every eligible model has been exhausted. */
export function allModelsUnavailableError(
  triedModels: string[],
  diagnostics: string,
  attempts: number,
): GeminiError {
  return new GeminiError(
    `No eligible free Gemini model is currently available (${diagnostics})`,
    {
      code: "all_models_unavailable",
      attempts,
      triedModels,
      reason: diagnostics,
    },
  );
}
