/**
 * Minimal Telegram Update model and defensive parsing.
 *
 * Only the fields ROYS actually uses are modelled. Everything arriving from
 * the network is `unknown` and must go through `parseUpdate` before it is
 * trusted - malformed payloads must never crash the process.
 */

export interface TelegramUser {
  id: number;
  isBot: boolean;
  firstName?: string;
  username?: string;
}

export interface TelegramChat {
  id: number;
  type: "private" | "group" | "supergroup" | "channel" | string;
}

export interface TelegramMessage {
  messageId: number;
  text?: string;
  from?: TelegramUser;
  chat: TelegramChat;
}

export interface TelegramUpdate {
  updateId: number;
  /** Present only for updates that carry a message. */
  message?: TelegramMessage;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseUser(value: unknown): TelegramUser | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.id !== "number") return undefined;

  const user: TelegramUser = {
    id: value.id,
    isBot: value.is_bot === true,
  };
  if (typeof value.first_name === "string") user.firstName = value.first_name;
  if (typeof value.username === "string") user.username = value.username;
  return user;
}

function parseChat(value: unknown): TelegramChat | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.id !== "number") return undefined;

  return {
    id: value.id,
    type: typeof value.type === "string" ? value.type : "unknown",
  };
}

function parseMessage(value: unknown): TelegramMessage | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.message_id !== "number") return undefined;

  const chat = parseChat(value.chat);
  if (!chat) return undefined;

  const message: TelegramMessage = {
    messageId: value.message_id,
    chat,
  };
  if (typeof value.text === "string") message.text = value.text;
  const from = parseUser(value.from);
  if (from) message.from = from;
  return message;
}

/**
 * Parse an untrusted value into a TelegramUpdate.
 *
 * Returns null when the value cannot be an update at all (wrong type,
 * missing `update_id`). Structurally valid updates that carry nothing ROYS
 * handles (edited messages, callbacks, updates with an unusable message)
 * parse successfully with `message` left undefined and are ignored later.
 */
export function parseUpdate(value: unknown): TelegramUpdate | null {
  if (!isRecord(value)) return null;
  if (typeof value.update_id !== "number") return null;

  const update: TelegramUpdate = { updateId: value.update_id };

  if ("message" in value) {
    const message = parseMessage(value.message);
    if (message) update.message = message;
  }

  return update;
}
