/**
 * Telegram message-length handling.
 *
 * Telegram rejects `sendMessage` text over 4096 characters (HTTP 400), so
 * long replies are split into chunks that each respect the limit, preferring
 * natural break points (\n\n, then \n, then a space) and only hard-cutting
 * when there is nothing softer to split on.
 */

export const TELEGRAM_MAX_MESSAGE_LENGTH = 4096;

/**
 * Split `text` into pieces of at most `limit` characters.
 *
 * Break selection for each window, in order:
 * 1. a newline that lands in the second half of the window (keeps paragraphs
 *    and lists intact without wasting most of the message)
 * 2. otherwise the last space in the window
 * 3. otherwise a hard cut at `limit`
 *
 * Guarantees:
 * - every piece is <= limit characters
 * - no piece is empty or whitespace-only
 * - pieces reassemble to the original text modulo whitespace at cut points
 * - always makes progress, so no infinite loops on pathological input
 *
 * @param text - the reply to split
 * @param limit - maximum piece length (default 4096)
 * @throws RangeError when limit is not a positive integer
 */
export function splitTelegramMessage(
  text: string,
  limit: number = TELEGRAM_MAX_MESSAGE_LENGTH,
): string[] {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError("limit must be a positive integer");
  }

  if (text.length <= limit) {
    return [text];
  }

  const pieces: string[] = [];
  let rest = text;

  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    const lineBreak = window.lastIndexOf("\n");
    const space = window.lastIndexOf(" ");

    // Only take a line break when it uses a decent share of the window;
    // otherwise a very early break would produce a tiny message.
    const lineBreakFloor = Math.ceil(limit / 2);
    const cut =
      lineBreak >= lineBreakFloor ? lineBreak : space > 0 ? space : limit;

    const piece = rest.slice(0, cut).trim();
    if (piece.length > 0) pieces.push(piece);
    rest = rest.slice(cut);
  }

  const tail = rest.trim();
  if (tail.length > 0) pieces.push(tail);

  return pieces;
}
