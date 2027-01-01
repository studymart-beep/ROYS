import { describe, expect, it } from "vitest";
import { createLogger } from "../src/core/logger.js";

function collect(level: Parameters<typeof createLogger>[0]["level"]) {
  const lines: string[] = [];
  const logger = createLogger({ level, write: (line) => lines.push(line) });
  return { logger, lines };
}

describe("createLogger", () => {
  it("emits one JSON object per line", () => {
    const { logger, lines } = collect("info");
    logger.info("hello", { port: 3000 });

    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(parsed.level).toBe("info");
    expect(parsed.message).toBe("hello");
    expect(parsed.port).toBe(3000);
    expect(typeof parsed.time).toBe("string");
  });

  it("filters out levels below the configured threshold", () => {
    const { logger, lines } = collect("warn");
    logger.debug("d");
    logger.info("i");
    logger.warn("w");
    logger.error("e");

    expect(
      lines.map((line) => (JSON.parse(line) as { level: string }).level),
    ).toEqual(["warn", "error"]);
  });

  it("emits everything at debug level", () => {
    const { logger, lines } = collect("debug");
    logger.debug("d");
    logger.error("e");
    expect(lines).toHaveLength(2);
  });
});
