import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createLogger } from "../src/core/logger.js";
import {
  createCurrentTimeTool,
  createToolRegistry,
  executeTool,
  type ToolDefinition,
} from "../src/ai/tools.js";

function capturingLogger() {
  const lines: string[] = [];
  const logger = createLogger({
    level: "debug",
    write: (line) => lines.push(line),
  });
  const parsed = () =>
    lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  return { logger, parsed };
}

const lookupTool: ToolDefinition<{ id: string }> = {
  name: "lookup_business",
  description: "Looks up a business by id",
  parameters: z.object({ id: z.string().min(1) }),
  execute: async (input) => JSON.stringify({ id: input.id, found: true }),
};

describe("tool registry", () => {
  it("registers a tool and exposes its declaration", () => {
    const registry = createToolRegistry([lookupTool]);

    expect(registry.size()).toBe(1);
    expect(registry.get("lookup_business")).toBe(lookupTool);

    const declarations = registry.declarations();
    expect(declarations).toHaveLength(1);
    expect(declarations[0]!.name).toBe("lookup_business");
    expect(declarations[0]!.description).toBe("Looks up a business by id");
    expect(declarations[0]!.parametersJsonSchema).toMatchObject({
      type: "object",
      properties: { id: { type: "string" } },
    });
    // Gemini accepts raw JSON Schema; the draft marker is stripped.
    expect(declarations[0]!.parametersJsonSchema).not.toHaveProperty("$schema");
  });

  it("starts empty when no tools are provided", () => {
    expect(createToolRegistry().size()).toBe(0);
    expect(createToolRegistry().declarations()).toEqual([]);
  });

  it("rejects an invalid tool name", () => {
    expect(() =>
      createToolRegistry([{ ...lookupTool, name: "1starts-with-digit" }]),
    ).toThrow(/Invalid tool name/);
    expect(() =>
      createToolRegistry([{ ...lookupTool, name: "has spaces" }]),
    ).toThrow(/Invalid tool name/);
    expect(() =>
      createToolRegistry([{ ...lookupTool, name: "x".repeat(129) }]),
    ).toThrow(/Invalid tool name/);
  });

  it("rejects an empty description", () => {
    expect(() =>
      createToolRegistry([{ ...lookupTool, description: "   " }]),
    ).toThrow(/non-empty description/);
  });

  it("rejects duplicate registrations", () => {
    expect(() => createToolRegistry([lookupTool, lookupTool])).toThrow(
      /already registered/,
    );

    const registry = createToolRegistry([lookupTool]);
    expect(() => registry.register(lookupTool)).toThrow(/already registered/);
  });
});

describe("executeTool", () => {
  it("validates input and runs the tool", async () => {
    const { logger, parsed } = capturingLogger();
    const registry = createToolRegistry([lookupTool]);

    const result = await executeTool(
      registry,
      { name: "lookup_business", args: { id: "abc" } },
      { logger },
    );

    expect(result).toEqual({
      name: "lookup_business",
      ok: true,
      output: '{"id":"abc","found":true}',
    });
    expect(parsed().some((line) => line.message === "tool executed")).toBe(
      true,
    );
  });

  it("rejects an unknown tool without throwing", async () => {
    const { logger, parsed } = capturingLogger();
    const registry = createToolRegistry([lookupTool]);

    const result = await executeTool(
      registry,
      { name: "discover_leads", args: {} },
      { logger },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain("Unknown tool: discover_leads");
    expect(
      parsed().some(
        (line) => line.message === "tool call for unregistered tool",
      ),
    ).toBe(true);
  });

  it("rejects invalid arguments with the failing field named", async () => {
    const { logger } = capturingLogger();
    const registry = createToolRegistry([lookupTool]);

    const result = await executeTool(
      registry,
      { name: "lookup_business", args: { id: 42 } },
      { logger },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain("Invalid arguments");
    expect(result.error).toContain("id");
  });

  it("rejects a completely wrong argument shape", async () => {
    const { logger } = capturingLogger();
    const registry = createToolRegistry([lookupTool]);

    const result = await executeTool(
      registry,
      { name: "lookup_business", args: { unexpected: true } },
      { logger },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain("id");
  });

  it("contains a throwing tool instead of failing the request", async () => {
    const { logger, parsed } = capturingLogger();
    const exploding: ToolDefinition = {
      name: "explodes",
      description: "Throws every time",
      parameters: z.object({}),
      execute: async () => {
        throw new Error("kaboom");
      },
    };
    const registry = createToolRegistry([exploding]);

    const result = await executeTool(
      registry,
      { name: "explodes", args: {} },
      { logger },
    );

    expect(result).toEqual({
      name: "explodes",
      ok: false,
      error: "Tool failed: kaboom",
    });
    expect(
      parsed().some((line) => line.message === "tool execution failed"),
    ).toBe(true);
  });

  it("treats missing args as an empty object", async () => {
    const { logger } = capturingLogger();
    const registry = createToolRegistry([
      { ...lookupTool, parameters: z.object({}) },
    ]);

    const result = await executeTool(
      registry,
      { name: "lookup_business", args: undefined as never },
      { logger },
    );

    expect(result.ok).toBe(true);
  });
});

describe("get_current_time", () => {
  it("returns a real, well-formed UTC timestamp", async () => {
    const { logger } = capturingLogger();
    const tool = createCurrentTimeTool();
    const registry = createToolRegistry([tool]);

    expect(tool.name).toBe("get_current_time");

    const result = await executeTool(
      registry,
      { name: "get_current_time", args: {} },
      { logger },
    );

    expect(result.ok).toBe(true);
    const payload = JSON.parse(result.output!) as {
      utc: string;
      date: string;
      time: string;
      weekday: string;
    };
    expect(Number.isNaN(Date.parse(payload.utc))).toBe(false);
    expect(payload.utc).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
    );
    expect(payload.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(payload.weekday.length).toBeGreaterThan(0);
    // The value must be close to now, not a placeholder.
    expect(Math.abs(Date.now() - Date.parse(payload.utc))).toBeLessThan(60_000);
  });

  it("accepts any argument shape the model might send", async () => {
    const { logger } = capturingLogger();
    const registry = createToolRegistry([createCurrentTimeTool()]);

    const result = await executeTool(
      registry,
      { name: "get_current_time", args: { timezone: "Europe/London" } },
      { logger },
    );

    expect(result.ok).toBe(true);
  });
});
