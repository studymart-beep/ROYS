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
 * Shared Gemini SDK transport helpers + the legacy single-model provider.
 *
 * Production uses the dynamic multi-model engine (`model-engine.ts`), which
 * calls the same `GeminiClient` primitives (models.list + generateContent).
 * The single-model provider remains exported for compatibility and tests.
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

export interface GeminiModelInfo {
  name?: string;
  displayName?: string;
  description?: string;
  version?: string;
  inputTokenLimit?: number;
  outputTokenLimit?: number;
  /** SDK name for REST `supportedGenerationMethods`. */
  supportedActions?: string[];
  /** Raw REST field, accepted from fakes too. */
  supportedGenerationMethods?: string[];
  thinking?: boolean;
}

export interface GenerateContentParams {
  model: string;
  contents: Content[];
  config?: Record<string, unknown>;
}

export interface GeminiUsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  totalTokenCount?: number;
}

export interface ResponsePartLike {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
}

export interface GenerateContentResponseLike {
  text?: string;
  functionCalls?: Array<{
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  }>;
  candidates?: Array<{
    content?: { parts?: ResponsePartLike[] };
    finishReason?: string;
  }>;
  usageMetadata?: GeminiUsageMetadata;
  modelVersion?: string;
}

/** The subset of the SDK client the engine uses (mockable in tests). */
export interface GeminiClient {
  models: {
    generateContent(
      params: GenerateContentParams,
    ): Promise<GenerateContentResponseLike>;
    list?(params?: {
      config?: { pageSize?: number; pageToken?: string };
    }): Promise<AsyncIterable<GeminiModelInfo>>;
  };
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_DELAY_MS = 500;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Build a production Gemini client backed by the official SDK. */
export function createGeminiSdkClient(options: {
  apiKey: string;
  timeoutMs: number;
}): GeminiClient {
  const sdk = new GoogleGenAI({
    apiKey: options.apiKey,
    httpOptions: { timeout: options.timeoutMs },
  });
  return sdk as unknown as GeminiClient;
}

/** Our text/tool parts -> SDK `Part` objects. */
export function toSdkPart(part: AiPart): Part {
  switch (part.type) {
    case "text":
      return { text: part.text };
    case "toolCall": {
      const functionCall: Part["functionCall"] = {
        name: part.name,
        args: part.args,
      };
      if (part.id !== undefined) functionCall.id = part.id;
      const sdkPart: Part = { functionCall };
      if (part.thoughtSignature !== undefined) {
        sdkPart.thoughtSignature = part.thoughtSignature;
      }
      return sdkPart;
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

export function toSdkContents(messages: AiMessage[]): Content[] {
  return messages.map((message) => ({
    role: message.role,
    parts: message.parts.map(toSdkPart),
  }));
}

/** Build the exact generateContent parameters for one model attempt. */
export function buildGenerateContentParams(
  model: string,
  request: GenerateRequest,
  extraConfig: Record<string, unknown> = {},
): GenerateContentParams {
  return {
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
      ...extraConfig,
    },
  };
}

export interface ParsedGenerateResponse {
  text?: string;
  toolCalls: GenerateResult["toolCalls"];
  modelVersion?: string;
  usage: {
    promptTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
  };
}

/**
 * Parse text, function calls (including thought signatures) and token usage
 * from either the real SDK response or the lightweight fakes used in tests.
 */
export function parseGenerateResponse(
  response: GenerateContentResponseLike,
): ParsedGenerateResponse {
  const candidates = response.candidates;
  const parts = candidates?.[0]?.content?.parts;

  let text = "";
  let foundTextPart = false;
  const toolCalls: GenerateResult["toolCalls"] = [];

  if (parts !== undefined) {
    for (const part of parts) {
      if (part.thought === true) continue;
      if (typeof part.text === "string") {
        text += part.text;
        foundTextPart = true;
      }
      const call = part.functionCall;
      if (
        call !== undefined &&
        typeof call.name === "string" &&
        call.name.length > 0
      ) {
        toolCalls.push({
          type: "toolCall",
          ...(call.id !== undefined ? { id: call.id } : {}),
          name: call.name,
          args: call.args ?? {},
          ...(part.thoughtSignature !== undefined
            ? { thoughtSignature: part.thoughtSignature }
            : {}),
        });
      }
    }
  } else if (typeof response.text === "string") {
    text = response.text;
    foundTextPart = true;
  }

  if (toolCalls.length === 0 && parts === undefined && response.functionCalls) {
    for (const call of response.functionCalls) {
      if (typeof call.name !== "string" || call.name.length === 0) continue;
      toolCalls.push({
        type: "toolCall",
        ...(call.id !== undefined ? { id: call.id } : {}),
        name: call.name,
        args: call.args ?? {},
      });
    }
  }

  const usageMeta = response.usageMetadata;
  const parsed: ParsedGenerateResponse = {
    toolCalls,
    usage: {
      ...(typeof usageMeta?.promptTokenCount === "number"
        ? { promptTokens: usageMeta.promptTokenCount }
        : {}),
      ...(typeof usageMeta?.candidatesTokenCount === "number"
        ? { outputTokens: usageMeta.candidatesTokenCount }
        : {}),
      ...(typeof usageMeta?.totalTokenCount === "number"
        ? { totalTokens: usageMeta.totalTokenCount }
        : {}),
    },
  };
  if (foundTextPart && text.trim().length > 0) parsed.text = text;
  if (response.modelVersion !== undefined) {
    parsed.modelVersion = response.modelVersion;
  }
  return parsed;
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
    options.client ?? createGeminiSdkClient({ apiKey, timeoutMs });

  async function callOnce(
    request: GenerateRequest,
  ): Promise<GenerateContentResponseLike> {
    return client.models.generateContent(
      buildGenerateContentParams(model, request),
    );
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

        const parsed = parseGenerateResponse(response);
        const text = parsed.text;
        const toolCalls = parsed.toolCalls;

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
          modelVersion: parsed.modelVersion,
        });

        const result: GenerateResult = { toolCalls };
        if (text !== undefined && text.trim().length > 0) result.text = text;
        if (parsed.modelVersion !== undefined) {
          result.modelVersion = parsed.modelVersion;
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
