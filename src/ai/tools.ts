import { z } from "zod";
import type { Logger } from "../core/logger.js";
import { DatabaseError } from "../db/errors.js";
import type { ToolDeclaration } from "./types.js";

/**
 * Tool-calling architecture.
 *
 * Tools are registered explicitly on a registry; nothing the model asks for
 * runs unless it was registered here with a Zod input schema. Execution is
 * defensive: unknown names, invalid arguments and throwing tools all come
 * back as structured errors to the model instead of crashing the request.
 *
 * Production registers real business tools here: current time, owner-scoped
 * long-term memory, CRM, public web research, background tasks/schedules and
 * honest integration status. External sends, payments and ad-account actions
 * are intentionally not registered.
 */

/** Telegram/Gemini constraint: [a-zA-Z_][a-zA-Z0-9_.:-]* up to 127 chars. */
const TOOL_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_.:-]{0,127}$/;

/**
 * Trusted context supplied by the assistant, never by the model. Tools that
 * act on the owner's data (such as long-term memory) require `source`.
 */
export interface ToolSourceContext {
  ownerId: string;
  chatId?: number;
  updateId?: number;
  messageId?: number;
}

export interface ToolContext {
  logger: Logger;
  source?: ToolSourceContext;
}

export interface ToolDefinition<TInput = unknown> {
  name: string;
  description: string;
  /** Runtime validation of the arguments object the model produced. */
  parameters: z.ZodType<TInput>;
  execute(input: TInput, context: ToolContext): Promise<string>;
}

export interface ToolExecutionResult {
  name: string;
  ok: boolean;
  /** Model-facing payload: exactly one of output/error is set. */
  output?: string;
  error?: string;
}

export interface ToolRegistry {
  register(tool: ToolDefinition): void;
  get(name: string): ToolDefinition | undefined;
  /** Declarations advertised to the model on every request. */
  declarations(): ToolDeclaration[];
  size(): number;
}

function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema) as Record<string, unknown>;
  // Gemini accepts raw JSON Schema; drop the draft marker for cleanliness.
  delete json.$schema;
  return json;
}

/**
 * Create a registry, optionally pre-populated.
 *
 * @throws Error on invalid or duplicate tool definitions - a programming
 * mistake must fail at startup, not silently at request time.
 */
export function createToolRegistry(
  initial: ToolDefinition[] = [],
): ToolRegistry {
  const tools = new Map<string, ToolDefinition>();

  const register = (tool: ToolDefinition): void => {
    if (!TOOL_NAME_PATTERN.test(tool.name)) {
      throw new Error(
        `Invalid tool name "${tool.name}": must match ${TOOL_NAME_PATTERN.source}`,
      );
    }
    if (tool.description.trim().length === 0) {
      throw new Error(`Tool "${tool.name}" must have a non-empty description`);
    }
    if (tools.has(tool.name)) {
      throw new Error(`Tool "${tool.name}" is already registered`);
    }
    tools.set(tool.name, tool);
  };

  for (const tool of initial) {
    register(tool);
  }

  return {
    register,
    get: (name) => tools.get(name),
    declarations: () =>
      [...tools.values()].map((tool) => ({
        name: tool.name,
        description: tool.description,
        parametersJsonSchema: toJsonSchema(tool.parameters),
      })),
    size: () => tools.size,
  };
}

/**
 * Execute a tool call coming from the model.
 *
 * Never throws: every failure mode becomes `{ ok: false, error }` so the
 * model can recover and the webhook stays healthy.
 */
export async function executeTool(
  registry: ToolRegistry,
  call: { id?: string; name: string; args: Record<string, unknown> },
  context: ToolContext,
): Promise<ToolExecutionResult> {
  const tool = registry.get(call.name);

  if (!tool) {
    context.logger.warn("tool call for unregistered tool", {
      toolName: call.name,
    });
    return {
      name: call.name,
      ok: false,
      error: `Unknown tool: ${call.name}`,
    };
  }

  const parsed = tool.parameters.safeParse(call.args ?? {});
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    context.logger.warn("tool call failed input validation", {
      toolName: tool.name,
      issueCount: parsed.error.issues.length,
    });
    return {
      name: tool.name,
      ok: false,
      error: `Invalid arguments for ${tool.name}: ${issues}`,
    };
  }

  try {
    const output = await tool.execute(parsed.data, context);
    context.logger.info("tool executed", { toolName: tool.name });
    return { name: tool.name, ok: true, output };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const logFields: Record<string, unknown> = {
      toolName: tool.name,
      error: message,
    };
    if (error instanceof DatabaseError) {
      logFields.code = error.code;
      logFields.operation = error.operation;
      logFields.attempts = error.attempts;
      if (error.status !== undefined) logFields.status = error.status;
    }
    context.logger.error("tool execution failed", logFields);
    return { name: tool.name, ok: false, error: `Tool failed: ${message}` };
  }
}

/** The one tool available today: the current date/time (real, no fake data). */
export function createCurrentTimeTool(): ToolDefinition<z.output<z.ZodObject>> {
  const parameters = z.object({});

  return {
    name: "get_current_time",
    description:
      "Returns the current date and time in UTC. Use it whenever the owner asks about today, deadlines or scheduling.",
    parameters,
    execute: async () => {
      const now = new Date();
      return JSON.stringify({
        utc: now.toISOString(),
        date: now.toISOString().slice(0, 10),
        time: now.toISOString().slice(11, 19),
        weekday: now.toLocaleDateString("en-US", {
          weekday: "long",
          timeZone: "UTC",
        }),
      });
    },
  };
}
