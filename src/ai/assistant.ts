import type { Logger } from "../core/logger.js";
import type {
  ConversationContext,
  ConversationStore,
  ConversationTurnMetadata,
} from "./conversation.js";
import { GeminiError } from "./errors.js";
import { ROYS_SYSTEM_INSTRUCTION } from "./system-prompt.js";
import type { ToolContext, ToolRegistry } from "./tools.js";
import { executeTool } from "./tools.js";
import type {
  AiMessage,
  AiProvider,
  AiToolCallPart,
  TaskHint,
} from "./types.js";

/**
 * The assistant: natural-language conversation + a bounded tool loop.
 *
 * Flow for one owner message:
 * 1. if the Telegram update was already answered, return the stored reply
 * 2. load persisted text history for the chat
 * 3. append the user's message and ask Gemini (with system instructions and
 *    the registered tool declarations)
 * 4. if the model requests tools, execute them (validated, never throwing),
 *    feed the results back, and ask again - at most `maxToolRounds` rounds
 * 5. persist the final user/assistant text pair and return the answer
 *
 * Tool transcripts stay ephemeral: only text turns reach the store.
 *
 * Nothing is persisted when a Gemini request fails - the next attempt resends
 * the message instead of leaving a half-written turn behind. Database errors
 * propagate as `DatabaseError` so the Telegram layer reports them honestly.
 */

export const DEFAULT_MAX_TOOL_ROUNDS = 5;

const REASONING_PATTERN =
  /\b(real[- ]?estate|realtor|property|properties|listing|listings|personal(?:i[sz]ed)?|outreach|campaign|strategy|strategic|analy[sz]e|analysis|research|plan|planning|proposal|negotiat\w*|compare|evaluate|brainstorm|sequence|follow[- ]?up|objection\w*|pitch|draft|rewrite|improv\w*|positioning|qualif\w*|client acquisition|lead generation|marketing)\b/i;

const FAST_PATTERN =
  /^(?:hi|hello|hey|thanks|thank you|ok|okay|yes|no|sure|what(?:'s| is) the time|current time|what time is it|today(?:'s)? date|what(?:'s| is) the date|who are you)\b[\s!.?]*$/i;

/**
 * Classify a user turn into a routing hint for the multi-model engine.
 * Complex, personalised or multi-step work goes to stronger models; trivial
 * greetings and clock/date checks prefer fast models. Everything else uses
 * the balanced default.
 */
export function classifyTaskHint(text: string): TaskHint {
  const trimmed = text.trim();
  if (trimmed.length === 0) return "general";
  if (FAST_PATTERN.test(trimmed)) return "fast";
  if (trimmed.length >= 240 || REASONING_PATTERN.test(trimmed)) {
    return "reasoning";
  }
  if (trimmed.length <= 40 && trimmed.split(/\s+/).length <= 6) return "fast";
  return "general";
}

export interface AssistantDeps {
  provider: AiProvider;
  store: ConversationStore;
  registry: ToolRegistry;
  logger: Logger;
  maxToolRounds?: number;
  /** Optional provider of relevant saved business memory for a turn. */
  contextProvider?: (
    context: ConversationContext,
    text: string,
  ) => Promise<string | null>;
}

export interface AssistantTurnOptions {
  updateId?: number;
  messageId?: number;
}

export interface Assistant {
  /** Produce ROYS' reply to one owner message. Throws Gemini/DatabaseError. */
  respond(
    context: ConversationContext,
    text: string,
    options?: AssistantTurnOptions,
  ): Promise<string>;
  /** Forget a chat's conversation (used by /start). */
  reset(context: ConversationContext): Promise<void>;
}

export function createAssistant(deps: AssistantDeps): Assistant {
  const maxToolRounds = deps.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS;

  if (!Number.isInteger(maxToolRounds) || maxToolRounds < 1) {
    throw new Error("maxToolRounds must be an integer >= 1");
  }

  return {
    async respond(context, text, options = {}) {
      const metadata: ConversationTurnMetadata = {};
      if (options.updateId !== undefined) metadata.updateId = options.updateId;
      if (options.messageId !== undefined)
        metadata.messageId = options.messageId;

      if (options.updateId !== undefined && deps.store.findReplyForUpdate) {
        const stored = await deps.store.findReplyForUpdate(
          context,
          options.updateId,
        );
        if (stored !== null) {
          deps.logger.debug("assistant reused stored reply", {
            chatId: context.chatId,
            updateId: options.updateId,
            answerLength: stored.length,
          });
          return stored;
        }
      }

      const userMessage: AiMessage = {
        role: "user",
        parts: [{ type: "text", text }],
      };

      let memoryContext: string | null = null;
      if (deps.contextProvider) {
        try {
          const loaded = await deps.contextProvider(context, text);
          if (loaded !== null && loaded.trim().length > 0) {
            memoryContext = loaded.trim();
          }
        } catch (error) {
          deps.logger.warn("assistant memory context unavailable", {
            chatId: context.chatId,
            error: error instanceof Error ? error.name : "unknown",
          });
        }
      }
      const systemInstruction =
        memoryContext === null
          ? ROYS_SYSTEM_INSTRUCTION
          : [
              ROYS_SYSTEM_INSTRUCTION,
              "",
              "Relevant saved business memories (retrieved from the owner's long-term memory; may be incomplete):",
              memoryContext,
            ].join("\n");

      const history = await deps.store.getHistory(context);
      const messages: AiMessage[] = [...history, userMessage];
      const taskHint = classifyTaskHint(text);

      const toolContext: ToolContext = {
        logger: deps.logger,
        source: {
          ownerId: context.ownerId,
          chatId: context.chatId,
          ...(options.updateId !== undefined
            ? { updateId: options.updateId }
            : {}),
          ...(options.messageId !== undefined
            ? { messageId: options.messageId }
            : {}),
        },
      };

      for (let round = 0; round <= maxToolRounds; round += 1) {
        const result = await deps.provider.generate({
          systemInstruction,
          messages,
          tools: deps.registry.declarations(),
          taskHint,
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

          await deps.store.append(
            context,
            [
              userMessage,
              { role: "model", parts: [{ type: "text", text: answer }] },
            ],
            Object.keys(metadata).length > 0 ? metadata : undefined,
          );

          deps.logger.debug("assistant answered", {
            chatId: context.chatId,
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
            chatId: context.chatId,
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
            toolContext,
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
        chatId: context.chatId,
        maxToolRounds,
      });
      throw limitError;
    },

    async reset(context) {
      await deps.store.clear(context);
      deps.logger.info("conversation reset", { chatId: context.chatId });
    },
  };
}
