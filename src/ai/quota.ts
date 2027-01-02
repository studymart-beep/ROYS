/**
 * Gemini quota error parsing and quota-window helpers.
 *
 * Google reports free-tier quota exhaustion as HTTP 429 with a structured
 * `error.details` array (QuotaFailure + RetryInfo) and human-readable bullet
 * lines inside `error.message`, for example:
 *
 *   Quota exceeded for metric: .../generate_content_free_tier_requests,
 *   limit: 20, model: gemini-helium, description: Generate content requests
 *   per day limit exceeded on Free Tier.
 *
 * Paid-only models report free-tier limits of `0`. We parse these live
 * responses so ROYS never relies on a hardcoded list of paid or free models.
 */

export type QuotaScope = "rpm" | "tpm" | "rpd" | "tpd" | "unknown";

export interface QuotaViolation {
  scope: QuotaScope;
  limit?: number;
  metric?: string;
  quotaId?: string;
}

export interface ParsedQuotaError {
  /** True when the project has zero free-tier quota (paid-only model). */
  paidOnly: boolean;
  violations: QuotaViolation[];
  scopes: QuotaScope[];
  limits: Partial<Record<QuotaScope, number>>;
  retryDelayMs?: number;
}

export interface ApiErrorPayload {
  /** Combined human-readable text (error.message + detail descriptions). */
  text: string;
  violations: Array<{
    quotaId?: string;
    quotaMetric?: string;
    description?: string;
  }>;
  retryDelayMs?: number;
}

interface UnknownRecord {
  [key: string]: unknown;
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Parse durations such as "78830s", "1.5s" or "21h45m23.166s" to ms. */
export function parseDurationMs(value: string): number | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;

  const isoLike = /^(\d+(?:\.\d+)?)s$/.exec(trimmed);
  if (isoLike) {
    const seconds = Number(isoLike[1]);
    return Number.isFinite(seconds) && seconds >= 0
      ? Math.ceil(seconds * 1000)
      : undefined;
  }

  const parts = [...trimmed.matchAll(/(\d+(?:\.\d+)?)(h|m|s)/g)];
  if (parts.length === 0) return undefined;
  let totalMs = 0;
  for (const part of parts) {
    const amount = Number(part[1]);
    if (!Number.isFinite(amount)) return undefined;
    if (part[2] === "h") totalMs += amount * 3_600_000;
    if (part[2] === "m") totalMs += amount * 60_000;
    if (part[2] === "s") totalMs += amount * 1000;
  }
  return Math.ceil(totalMs);
}

function collectPayload(value: unknown, payload: ApiErrorPayload): void {
  if (!isRecord(value)) return;

  const errorObject = isRecord(value.error) ? value.error : value;
  const message = asString(errorObject.message);
  if (message !== undefined) {
    // The SDK stores the full JSON body as the Error message; the nested
    // `error.message` is the readable human text.
    if (message.trim().startsWith("{")) {
      try {
        const nested: unknown = JSON.parse(message);
        if (isRecord(nested)) {
          collectPayload(nested, payload);
          return;
        }
      } catch {
        // Not JSON; fall through and treat it as plain text.
      }
    }
    payload.text += `\n${message}`;
  }

  const details = errorObject.details;
  if (!Array.isArray(details)) return;

  for (const detail of details) {
    if (!isRecord(detail)) continue;
    const type = asString(detail["@type"]) ?? "";
    if (type.includes("QuotaFailure") && Array.isArray(detail.violations)) {
      for (const violation of detail.violations) {
        if (!isRecord(violation)) continue;
        payload.violations.push({
          quotaId: asString(violation.quotaId),
          quotaMetric: asString(violation.quotaMetric),
          description: asString(violation.description),
        });
      }
    }
    if (type.includes("RetryInfo")) {
      const delay = asString(detail.retryDelay);
      if (delay !== undefined) {
        payload.retryDelayMs = parseDurationMs(delay);
      }
    }
  }
}

/** Extract readable text, quota violations and retry delay from an error. */
export function parseApiErrorPayload(rawMessage: string): ApiErrorPayload {
  const payload: ApiErrorPayload = { text: "", violations: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawMessage);
  } catch {
    payload.text = rawMessage;
  }
  if (parsed !== undefined) {
    collectPayload(parsed, payload);
  }

  // "Please retry in 21h45m23.166s." is present in the readable message.
  const retryMatch = /Please retry in ([0-9hms.]+)/i.exec(payload.text);
  if (payload.retryDelayMs === undefined && retryMatch?.[1] !== undefined) {
    payload.retryDelayMs = parseDurationMs(retryMatch[1]);
  }

  payload.text = payload.text.trim();
  return payload;
}

function scopeFromText(text: string): QuotaScope {
  const lower = text.toLowerCase();
  const perDay = lower.includes("per day") || lower.includes("daily");
  const perMinute =
    lower.includes("per minute") || lower.includes("per-minute");
  const tokens =
    lower.includes("input token") ||
    lower.includes("input_token") ||
    lower.includes("token_count") ||
    lower.includes("tokens per");

  if (perDay && tokens) return "tpd";
  if (perDay) return "rpd";
  if (perMinute && tokens) return "tpm";
  if (perMinute) return "rpm";
  if (lower.includes("per day")) return "rpd";
  return "unknown";
}

function scopeFromViolation(
  quotaId: string | undefined,
  quotaMetric: string | undefined,
  description: string | undefined,
): QuotaScope {
  const combined = [quotaId, quotaMetric, description]
    .filter((part): part is string => part !== undefined)
    .join(" ");
  const fromText = scopeFromText(combined);
  if (fromText !== "unknown") return fromText;

  const lower = combined.toLowerCase();
  if (lower.includes("perday")) {
    return lower.includes("token") ? "tpd" : "rpd";
  }
  if (lower.includes("perminute")) {
    return lower.includes("token") ? "tpm" : "rpm";
  }
  return "unknown";
}

/** Parse a Gemini 429 error message/body into quota diagnostics. */
export function parseQuotaError(rawMessage: string): ParsedQuotaError {
  const payload = parseApiErrorPayload(rawMessage);
  const limits: Partial<Record<QuotaScope, number>> = {};
  const violations: QuotaViolation[] = [];

  // Collect limits from lines like "limit: 20, model: ..., description: ...".
  const limitPattern = /limit:\s*(\d+)([^\n]*)/gi;
  for (const match of payload.text.matchAll(limitPattern)) {
    const limit = Number(match[1]);
    if (!Number.isFinite(limit)) continue;
    const following = match[2] ?? "";
    const window = /(per minute|per day|daily|per-minute)/i.exec(following);
    const context =
      window !== null
        ? following.slice(Math.max(0, window.index - 80), window.index + 60)
        : following;
    let scope = scopeFromText(context);
    if (scope === "unknown") {
      // Fall back to the nearest preceding metric name.
      const before = payload.text.slice(
        Math.max(0, (match.index ?? 0) - 180),
        match.index ?? 0,
      );
      scope = scopeFromText(before);
    }
    violations.push({ scope, limit });
    if (scope !== "unknown") {
      const current = limits[scope];
      limits[scope] = current === undefined ? limit : Math.min(current, limit);
    }
  }

  // Structured QuotaFailure details are reliable for scope even when the
  // human text format changes.
  for (const detail of payload.violations) {
    const scope = scopeFromViolation(
      detail.quotaId,
      detail.quotaMetric,
      detail.description,
    );
    const existing = violations.find(
      (violation) =>
        violation.scope === scope && violation.quotaId === undefined,
    );
    if (existing) {
      existing.quotaId = detail.quotaId;
      existing.metric = detail.quotaMetric;
      continue;
    }
    const matchingLimit = scope === "unknown" ? undefined : limits[scope];
    violations.push({
      scope,
      ...(matchingLimit !== undefined ? { limit: matchingLimit } : {}),
      ...(detail.quotaId !== undefined ? { quotaId: detail.quotaId } : {}),
      ...(detail.quotaMetric !== undefined
        ? { metric: detail.quotaMetric }
        : {}),
    });
  }

  const parsedLimits = Object.values(limits).filter(
    (value): value is number => value !== undefined,
  );
  const text = payload.text.toLowerCase();
  const explicitPaidOnly =
    /not available (?:on|in) the free tier|free tier[^.\n]*not (?:available|supported)|not supported on (?:the )?free tier|requires? (?:a )?paid|paid[- ]only/i.test(
      text,
    );
  const paidOnly =
    explicitPaidOnly ||
    (parsedLimits.length > 0 && parsedLimits.every((limit) => limit === 0)) ||
    /limit:\s*0\b/.test(text);

  const scopes = [
    ...new Set(
      violations
        .map((violation) => violation.scope)
        .filter((scope): scope is QuotaScope => scope !== "unknown"),
    ),
  ];

  return {
    paidOnly,
    violations,
    scopes,
    limits,
    ...(payload.retryDelayMs !== undefined
      ? { retryDelayMs: payload.retryDelayMs }
      : {}),
  };
}

const PACIFIC_TIME_ZONE = "America/Los_Angeles";

export interface PacificParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export function pacificParts(ms: number): PacificParts {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: PACIFIC_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = formatter.formatToParts(new Date(ms));
  const get = (type: Intl.DateTimeFormatPartTypes): number => {
    const value = parts.find((part) => part.type === type)?.value;
    return value === undefined ? 0 : Number(value);
  };
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour") % 24,
    minute: get("minute"),
    second: get("second"),
  };
}

/** Calendar day in Google's quota timezone (America/Los_Angeles). */
export function pacificDateKey(ms: number): string {
  const parts = pacificParts(ms);
  return `${String(parts.year)}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}

/** Epoch milliseconds of the next midnight in Google's quota timezone. */
export function nextPacificMidnight(ms: number): number {
  const parts = pacificParts(ms);
  const targetAsUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day + 1,
    0,
    0,
    0,
  );

  const timeZoneOffsetAt = (instant: number): number => {
    const local = pacificParts(instant);
    const localAsUtc = Date.UTC(
      local.year,
      local.month - 1,
      local.day,
      local.hour,
      local.minute,
      local.second,
    );
    return localAsUtc - Math.floor(instant / 1000) * 1000;
  };

  let guess = targetAsUtc;
  for (let i = 0; i < 3; i += 1) {
    guess = targetAsUtc - timeZoneOffsetAt(guess);
  }
  return guess;
}

/** Milliseconds until the next Pacific midnight, at least one second. */
export function dailyResetDelayMs(ms: number): number {
  return Math.max(1000, nextPacificMidnight(ms) - ms + 1000);
}
