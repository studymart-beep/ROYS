import { GoogleGenAI, type Content, type Part } from "@google/genai";
import type { Logger } from "../core/logger.js";
import { GeminiError, toGeminiError } from "./errors.js";
import type {
  AiMessage,
  AiPart,
  AiProvider,
  GenerateRequest,
  GenerateResult,
} from "./types.js";

/**
 * Gemini provider built on the official `@google/genai` SDK.
 *
 * Responsibilities kept here (and nowhere else):
 * - translate our provider-neutral `AiMessage[]` into SDK contents/parts
 * - per-request timeout via `httpOptions.timeout`
 * - bounded retries with exponential backoff + jitter, only for codes in
 *   `RETRYABLE_CODES` (rate limit, timeout, network, 5xx)
 * - normalise every failure into `GeminiError`
 *
 * Never logs: the API key, prompt contents, or full response bodies.
 */

export interface GeminiProviderOptions {
  apiKey: string;
  model: string;
  /** Per-attempt timeout handed to the SDK. Default 30s. */
  timeoutMs?: number;
  /** Total attempts (1 = no retries). Default 3. */
  maxRetries?: number;
  /** Base delay for exponential backoff. Default 500ms. */
  baseDelayMs?: number;
  logger: Logger;
  /** Test seams - production uses setTimeout / Math.random. */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** Pre-built client (tests inject a fake; production constructs one). */
  client?: GeminiClient;
}

/** The subset of the SDK client the provider uses (mockable in tests). */
export interface GeminiClient {
  models: {
    generateContent(params: {
      model: string;
      contents: Content[];
      config?: Record<string, unknown>;
    }): Promise<GenerateContentResponseLike>;
  };
}

export interface GenerateContentResponseLike {
  text?: string;
  functionCalls?: Array<{
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  }>;
  modelVersion?: string;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_DELAY_MS = 500;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Our text/tool parts -> SDK `Part` objects. */
function toSdkPart(part: AiPart): Part {
  switch (part.type) {
    case "text":
      return { text: part.text };
    case "toolCall": {
      const functionCall: Part["functionCall"] = {
        name: part.name,
        args: part.args,
      };
      if (part.id !== undefined) functionCall.id = part.id;
      return { functionCall };
    }
    case "toolResult": {
      // The SDK documents `output`/`error` as the canonical response keys.
      const response: Record<string, unknown> =
        part.error !== undefined
          ? { error: part.error }
          : { output: part.output ?? "" };
      const functionResponse: NonNullable<Part["functionResponse"]> = {
        name: part.name,
        response,
      };
      if (part.id !== undefined) functionResponse.id = part.id;
      return { functionResponse };
    }
  }
}

function toSdkContents(messages: AiMessage[]): Content[] {
  return messages.map((message) => ({
    role: message.role,
    parts: message.parts.map(toSdkPart),
  }));
}

export function createGeminiProvider(
  options: GeminiProviderOptions,
): AiProvider {
  const {
    apiKey,
    model,
    logger,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxRetries = DEFAULT_MAX_RETRIES,
    baseDelayMs = DEFAULT_BASE_DELAY_MS,
    sleep = defaultSleep,
    random = Math.random,
  } = options;

  if (maxRetries < 1) {
    throw new Error("maxRetries must be >= 1");
  }

  const client: GeminiClient =
    options.client ??
    (new GoogleGenAI({
      apiKey,
      httpOptions: { timeout: timeoutMs },
    }) as unknown as GeminiClient);

  async function callOnce(
    request: GenerateRequest,
  ): Promise<GenerateContentResponseLike> {
    return client.models.generateContent({
      model,
      contents: toSdkContents(request.messages),
      config: {
        systemInstruction: request.systemInstruction,
        // Empty array would be rejected by the API; omit instead.
        ...(request.tools.length > 0
          ? {
              tools: [
                {
                  functionDeclarations: request.tools.map((tool) => ({
                    name: tool.name,
                    description: tool.description,
                    parametersJsonSchema: tool.parametersJsonSchema,
                  })),
                },
              ],
            }
          : {}),
      },
    });
  }

  return {
    async generate(request: GenerateRequest): Promise<GenerateResult> {
      let attempts = 0;

      while (attempts < maxRetries) {
        attempts += 1;

        let response: GenerateContentResponseLike;
        try {
          response = await callOnce(request);
        } catch (error) {
          const geminiError = toGeminiError(error, attempts);

          if (!geminiError.retryable || attempts >= maxRetries) {
            logger.error("gemini request failed", {
              code: geminiError.code,
              status: geminiError.status,
              attempts,
              retryable: geminiError.retryable,
            });
            throw geminiError;
          }

          const delay = baseDelayMs * 2 ** (attempts - 1);
          const jitter = Math.floor(random() * baseDelayMs);
          logger.warn("gemini request failed, retrying", {
            code: geminiError.code,
            status: geminiError.status,
            attempt: attempts,
            delayMs: delay + jitter,
          });
          await sleep(delay + jitter);
          continue;
        }

        const text =
          typeof response.text === "string" ? response.text : undefined;
        const toolCalls = (response.functionCalls ?? [])
          .filter(
            (call) => typeof call.name === "string" && call.name.length > 0,
          )
          .map((call) => ({
            type: "toolCall" as const,
            ...(call.id !== undefined ? { id: call.id } : {}),
            name: call.name as string,
            args: call.args ?? {},
          }));

        if (
          (text === undefined || text.trim().length === 0) &&
          toolCalls.length === 0
        ) {
          // Empty output is not worth retrying: the model produced nothing.
          const emptyError = new GeminiError(
            "Gemini returned neither text nor tool calls",
            { code: "unknown", attempts },
          );
          logger.error("gemini request failed", {
            code: emptyError.code,
            attempts,
          });
          throw emptyError;
        }

        logger.debug("gemini request succeeded", {
          attempts,
          hasText: text !== undefined && text.trim().length > 0,
          toolCallCount: toolCalls.length,
          modelVersion: response.modelVersion,
        });

        const result: GenerateResult = { toolCalls };
        if (text !== undefined && text.trim().length > 0) result.text = text;
        if (response.modelVersion !== undefined) {
          result.modelVersion = response.modelVersion;
        }
        return result;
      }

      // Unreachable: the loop either returns or throws.
      throw new GeminiError("Gemini request gave up", {
        code: "unknown",
        attempts,
      });
    },
  };
}
