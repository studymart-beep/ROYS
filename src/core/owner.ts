import type { Env } from "../config/env.js";

export type TelegramUserId = string | number;

const DIGITS = /^\d+$/;

/** Normalise a Telegram user id to its canonical decimal string form. */
export function normaliseTelegramUserId(id: TelegramUserId): string {
  return String(id).trim();
}

/**
 * Authorisation gate for the initial single-owner release.
 *
 * Returns true only for the owner id configured in TELEGRAM_OWNER_ID.
 * Designed so multi-user support later becomes a change to this module
 * (e.g. a set of ids or a database lookup) without touching callers.
 *
 * Comparison is string-based: Telegram ids are exact integers and must not
 * pass through floating point conversion.
 */
export function isAuthorisedOwner(
  env: Pick<Env, "TELEGRAM_OWNER_ID">,
  userId: TelegramUserId,
): boolean {
  const candidate = normaliseTelegramUserId(userId);

  if (!DIGITS.test(candidate)) {
    return false;
  }

  return candidate === env.TELEGRAM_OWNER_ID;
}
