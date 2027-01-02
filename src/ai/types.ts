/**
 * Shared AI-layer types.
 *
 * These deliberately mirror what the assistant needs rather than the Gemini
 * SDK's own types, so the provider can be swapped (or mocked in tests)
 * without leaking SDK shapes into the rest of the codebase.
 */

export type AiRole = "user" | "model";

export interface AiTextPart {
  type: "text";
  text: string;
}

/** The model wants a tool executed. */
export interface AiToolCallPart {
  type: "toolCall";
  id?: string;
  name: string;
  args: Record<string, unknown>;
  /**
   * Opaque Gemini thought signature attached to a function-call part.
   * Gemini 3+ models require it to be sent back with the function call on
   * the next tool round; dropping it makes follow-up requests fail with 400.
   */
  thoughtSignature?: string;
}

/** Result of a tool execution, fed back to the model. */
export interface AiToolResultPart {
  type: "toolResult";
  id?: string;
  name: string;
  /** Exactly one of these is set. */
  output?: string;
  error?: string;
}

export type AiPart = AiTextPart | AiToolCallPart | AiToolResultPart;

export interface AiMessage {
  role: AiRole;
  parts: AiPart[];
}

/** A tool as advertised to the model. */
export interface ToolDeclaration {
  name: string;
  description: string;
  /** JSON Schema for the arguments object (OpenAPI 3.0-style subset). */
  parametersJsonSchema: Record<string, unknown>;
}

/** Routing hint from the assistant: pick stronger models for hard work. */
export type TaskHint = "reasoning" | "general" | "fast";

export interface GenerateRequest {
  systemInstruction: string;
  messages: AiMessage[];
  /** Empty when no tools are registered. */
  tools: ToolDeclaration[];
  /** Optional routing hint; defaults to "general". */
  taskHint?: TaskHint;
}

export interface GenerateResult {
  /** Final natural-language answer (may be absent when tools were called). */
  text?: string;
  toolCalls: AiToolCallPart[];
  modelVersion?: string;
  /** Exact model id that produced this result (set by the model engine). */
  modelUsed?: string;
}

/** The one method the assistant needs from an AI provider. */
export interface AiProvider {
  generate(request: GenerateRequest): Promise<GenerateResult>;
}
