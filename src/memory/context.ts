import type { MemoryService } from "./types.js";

/**
 * Relevant long-term memory provider used to give the assistant and background
 * task runner durable business context without injecting the entire memory
 * store. Retrieval errors are swallowed and logged by callers so a memory
 * outage never blocks an answer.
 */
export interface MemoryContextOptions {
  /** Maximum active memories to include. */
  limit?: number;
  /** Maximum characters of formatted context output. */
  maxChars?: number;
}

export function createMemoryContextProvider(
  memory: Pick<MemoryService, "recall">,
  options: MemoryContextOptions = {},
): (ownerId: string, query: string) => Promise<string | null> {
  const limit = Math.max(1, Math.min(25, options.limit ?? 8));
  const maxChars = Math.max(500, Math.min(20_000, options.maxChars ?? 6000));

  return async (ownerId, query) => {
    const trimmed = query.trim().slice(0, 300);
    const memories = await memory.recall(ownerId, {
      ...(trimmed.length > 0 ? { query: trimmed } : {}),
      limit,
    });
    if (memories.length === 0) return null;
    const blocks = memories.map((item) => {
      const label = item.title ?? item.dedupeKey ?? item.kind;
      const kindLabel = item.kind.replace(/_/g, " ");
      return `[${kindLabel}] ${label}: ${item.content}`;
    });
    const combined = blocks.join("\n");
    return combined.length > maxChars
      ? `${combined.slice(0, maxChars - 20)}\n[truncated]`
      : combined;
  };
}
