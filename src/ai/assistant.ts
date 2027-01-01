import type { Logger } from "../core/logger.js";
import type { ConversationStore } from "./conversation.js";
import { GeminiError } from "./errors.js";
import { ROYS_SYSTEM_INSTRUCTION } from "./system-prompt.js";
import type { ToolRegistry } from "./tools.js";
import { executeTool } from "./tools.js";
import type { AiMessage, AiProvider, AiToolCallPart } from "./types.js";

/**
 * The assistant: natural-language conversation + a bounded tool loop.
 *
 * Flow for one owner message:
 * 1. load persisted text history for the chat
 * 2. append the user's message and ask Gemini (with system instructions and
 *    the registered tool declarations)
 * 3. if the model requests tools, execute them (validated, never throwing),
 *    feed the results back, and ask again - at most `maxToolRounds` rounds
 * 4. persist the final user/assistant text pair and return the answer
 *
 * Tool transcripts stay ephemeral: only text turns reach the store, so a
 * future Supabase-backed store needs no special handling for tool parts.
 *
 * Nothing is persisted when a request fails - the next attempt resends the
 * message instead of leaving a half-written turn behind.
 */

export const DEFAULT_MAX_TOOL_ROUNDS = 5;

export interface AssistantDeps {
  provider: AiProvider;
  store: ConversationStore;
  registry: ToolRegistry;
  logger: Logger;
  maxToolRounds?: number;
}

export interface Assistant {
  /** Produce ROYS' reply to one owner message. Throws `GeminiError`. */
  respond(chatId: number, text: string): Promise<string>;
  /** Forget a chat's conversation (used by /start). */
  reset(chatId: number): Promise<void>;
}

export function createAssistant(deps: AssistantDeps): Assistant {
  const maxToolRounds = deps.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS;

  if (!Number.isInteger(maxToolRounds) || maxToolRounds < 1) {
    throw new Error("maxToolRounds must be an integer >= 1");
  }

  return {
    async respond(chatId, text) {
      const userMessage: AiMessage = {
        role: "user",
        parts: [{ type: "text", text }],
      };

      const history = await deps.store.getHistory(chatId);
      const messages: AiMessage[] = [...history, userMessage];

      for (let round = 0; round <= maxToolRounds; round += 1) {
        const result = await deps.provider.generate({
          systemInstruction: ROYS_SYSTEM_INSTRUCTION,
          messages,
          tools: deps.registry.declarations(),
        });

        if (result.toolCalls.length === 0) {
          const answer = result.text;
          if (answer === undefined || answer.trim().length === 0) {
            // The provider guarantees text or tool calls; defend anyway so
            // the caller never sends an empty Telegram message.
            throw new GeminiError("Assistant produced an empty answer", {
              code: "unknown",
            });
          }

          await deps.store.append(chatId, [
            userMessage,
            { role: "model", parts: [{ type: "text", text: answer }] },
          ]);

          deps.logger.debug("assistant answered", {
            chatId,
            rounds: round,
            answerLength: answer.length,
          });
          return answer;
        }

        // Model asked for tools: record the calls, run them, feed results
        // back, and continue the loop.
        if (round >= maxToolRounds) {
          // No tool-execution rounds left and still no text answer.
          deps.logger.error("assistant tool loop limit reached", {
            chatId,
            maxToolRounds,
          });
          throw new GeminiError(
            "Tool-use round limit reached before the assistant produced an answer",
            { code: "unknown" },
          );
        }

        const callParts = result.toolCalls as AiToolCallPart[];
        messages.push({ role: "model", parts: callParts });

        const resultParts = [];
        for (const call of callParts) {
          const execution = await executeTool(
            deps.registry,
            {
              ...(call.id !== undefined ? { id: call.id } : {}),
              name: call.name,
              args: call.args,
            },
            { logger: deps.logger },
          );
          resultParts.push({
            type: "toolResult" as const,
            ...(call.id !== undefined ? { id: call.id } : {}),
            name: execution.name,
            ...(execution.ok
              ? { output: execution.output ?? "" }
              : { error: execution.error ?? "tool failed" }),
          });
        }

        // Gemini expects function responses in a user-role content.
        messages.push({ role: "user", parts: resultParts });
      }

      const limitError = new GeminiError(
        "Tool-use round limit reached before the assistant produced an answer",
        { code: "unknown" },
      );
      deps.logger.error("assistant tool loop limit reached", {
        chatId,
        maxToolRounds,
      });
      throw limitError;
    },

    async reset(chatId) {
      await deps.store.clear(chatId);
      deps.logger.info("conversation reset", { chatId });
    },
  };
}
