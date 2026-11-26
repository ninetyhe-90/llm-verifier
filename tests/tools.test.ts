/**
 * Tool-layer contract: the schemas advertised to MCP clients, the input
 * validation, and the end-to-end handlers (with a mocked judge model).
 *
 * This is what every host - MCP server, CLI, skill - actually executes,
 * so it is pinned here rather than per host.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findTool, TOOLS, type ToolContext } from "../src/tools.js";
import { setRecordsDir, type LLMClient } from "../src/verifier.js";
import { forbiddenClient, mockClient } from "./fixtures.js";

function ctxWith(client: LLMClient): ToolContext {
  return { getClient: () => client };
}

const noKeyCtx: ToolContext = {
  getClient() {
    throw new Error("no API key: getClient must not be reached");
  },
};

const criterion = { name: "correctness", description: "does it work" };

function tool(name: string) {
  const t = findTool(name);
  if (!t) throw new Error(`missing tool: ${name}`);
  return t;
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "llm-verifier-tools-"));
  setRecordsDir(tmpDir);
  process.env.LLM_VERIFIER_LOG = "silent";
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("tool registry", () => {
  it("exposes score, select and get_record", () => {
    expect(TOOLS.map((t) => t.name)).toEqual([
      "verifier_score",
      "verifier_select",
      "verifier_get_record",
    ]);
  });

  it("has unique names and commands", () => {
    expect(new Set(TOOLS.map((t) => t.name)).size).toBe(TOOLS.length);
    expect(new Set(TOOLS.map((t) => t.command)).size).toBe(TOOLS.length);
  });

  it("advertises a self-consistent JSON Schema per tool", () => {
    for (const t of TOOLS) {
      expect(t.title, t.name).toBeTruthy();
      expect(t.description.length, t.name).toBeGreaterThan(20);
      const schema = t.inputSchema as {
        type: string;
        required?: string[];
        properties: Record<string, { description?: string }>;
      };
      expect(schema.type, t.name).toBe("object");
      for (const key of schema.required ?? []) {
        expect(schema.properties, `${t.name}.${key}`).toHaveProperty(key);
      }
      for (const [key, prop] of Object.entries(schema.properties)) {
        expect(prop.description, `${t.name}.${key}`).toBeTruthy();
      }
    }
  });

  it("resolves tools by MCP name and by CLI command", () => {
    expect(findTool("verifier_score")).toBe(findTool("score"));
    expect(findTool("nope")).toBeUndefined();
  });
});

describe("verifier_score", () => {
  it("names the offending field on bad input", async () => {
    await expect(
      tool("score").run({ problem: "p", traceA: "a" }, noKeyCtx)
    ).rejects.toThrow(/input\.traceB/);
    await expect(
      tool("score").run(
        { problem: "p", traceA: "a", traceB: "b", criterion: { name: "x" } },
        noKeyCtx
      )
    ).rejects.toThrow(/input\.criterion\.description/);
  });

  it("returns scores, winner, recordId and the stage trace", async () => {
    const client = mockClient();
    const out = (await tool("score").run(
      {
        problem: "fix the bug",
        traceA: "A did it",
        traceB: "B did not",
        criterion,
        recordsDir: tmpDir,
      },
      ctxWith(client)
    )) as Record<string, unknown>;

    expect(client.calls).toHaveLength(1);
    expect(client.calls[0]).toContain("correctness");
    expect(out.winner).toBe("A");
    expect(out.scoreA as number).toBeGreaterThan(out.scoreB as number);
    expect(typeof out.recordId).toBe("string");
    expect(Object.keys(out.trace as object)).toHaveLength(5);
  });
});

describe("verifier_select", () => {
  const trials = [
    { trialName: "a", trace: "x" },
    { trialName: "b", trace: "y" },
    { trialName: "c", trace: "z" },
  ];

  it("defaults criterion.id to its name so cache keys stay stable", async () => {
    const out = (await tool("select").run(
      {
        problem: "p",
        trials: [
          { trialName: "a", trace: "x" },
          { trialName: "b", trace: "y" },
        ],
        criteria: [criterion],
        nReps: 1,
      },
      ctxWith(mockClient())
    )) as { scores: Record<string, unknown> };
    expect(Object.keys(out.scores)).toEqual(["correctness|task|0,1|0"]);
  });

  it("runs the full round robin and reports the winner", async () => {
    const client = mockClient();
    const out = (await tool("select").run(
      { problem: "p", trials, criteria: [criterion], nReps: 2 },
      ctxWith(client)
    )) as Record<string, unknown>;

    // C(3,2)=3 pairs x 1 criterion x 2 reps
    expect(client.calls).toHaveLength(6);
    expect(out.bestTrial).toBe("a");
    expect(out.bestIndex).toBe(0);
    expect(out.wins).toEqual({ a: 2, b: 1, c: 0 });
    expect(out.summary).toEqual({ freshCalls: 6, cacheHits: 0 });
  });

  it("requires a problem somewhere", async () => {
    await expect(
      tool("select").run({ trials, criteria: [criterion] }, noKeyCtx)
    ).rejects.toThrow(/input\.trials\[0\]\.problem is required/);
  });

  it("refuses a single trial instead of declaring it the winner", async () => {
    await expect(
      tool("select").run(
        { problem: "p", trials: [trials[0]], criteria: [criterion] },
        noKeyCtx
      )
    ).rejects.toThrow(/at least 2/);
  });

  it("writes a cache file, then re-runs with zero model calls", async () => {
    const cacheFile = join(tmpDir, "cache", "scores.json");
    const input = {
      problem: "p",
      trials,
      criteria: [criterion],
      nReps: 1,
      cacheFile,
    };

    const first = (await tool("select").run(input, ctxWith(mockClient()))) as {
      summary: unknown;
      bestTrial: string;
    };
    expect(first.summary).toEqual({ freshCalls: 3, cacheHits: 0 });
    expect(existsSync(cacheFile)).toBe(true);
    expect(Object.keys(JSON.parse(readFileSync(cacheFile, "utf-8")))).toHaveLength(3);

    // Second run: no API key available and the model is forbidden.
    const second = (await tool("select").run(input, ctxWith(forbiddenClient()))) as {
      summary: unknown;
      bestTrial: string;
    };
    expect(second.summary).toEqual({ freshCalls: 0, cacheHits: 3 });
    expect(second.bestTrial).toBe(first.bestTrial);
  });

  it("treats a missing cache file as an empty cache", async () => {
    const out = (await tool("select").run(
      {
        problem: "p",
        trials,
        criteria: [criterion],
        nReps: 1,
        cacheFile: join(tmpDir, "absent.json"),
      },
      ctxWith(mockClient())
    )) as { summary: unknown };
    expect(out.summary).toEqual({ freshCalls: 3, cacheHits: 0 });
  });
});

describe("verifier_get_record", () => {
  it("reads back the exact prompt and distribution of a scoring call", async () => {
    const scored = (await tool("score").run(
      {
        problem: "fix the bug",
        traceA: "A",
        traceB: "B",
        criterion,
        recordsDir: tmpDir,
      },
      ctxWith(mockClient())
    )) as { recordId: string; scoreA: number };

    const record = (await tool("record").run(
      { recordId: scored.recordId, recordsDir: tmpDir },
      noKeyCtx
    )) as Record<string, unknown>;

    expect(record.prompt).toContain("fix the bug");
    expect(record.computedScoreA).toBe(scored.scoreA);
    expect(record.cacheStatus).toBe("fresh-call");
  });

  it("fails loudly on an unknown recordId", async () => {
    await expect(
      tool("record").run({ recordId: "missing", recordsDir: tmpDir }, noKeyCtx)
    ).rejects.toThrow(/not found/);
  });
});
