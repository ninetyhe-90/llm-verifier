/**
 * MCP protocol surface: tools are discoverable and errors come back as
 * tool errors rather than crashing the server. Uses the SDK's in-memory
 * transport, so no process is spawned and no model is called.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../src/mcp.js";
import { setRecordsDir } from "../src/verifier.js";

let client: Client;
let tmpDir: string;

function firstText(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> })
    .content;
  return content?.find((c) => c.type === "text")?.text ?? "";
}

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "llm-verifier-mcp-"));
  setRecordsDir(tmpDir);
  process.env.LLM_VERIFIER_LOG = "silent";

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = buildServer();
  client = new Client({ name: "llm-verifier-test", version: "0.0.0" });
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
});

afterAll(async () => {
  await client.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("mcp tools/list", () => {
  it("advertises the three verifier tools with input schemas", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([
      "verifier_score",
      "verifier_select",
      "verifier_get_record",
    ]);
    for (const t of tools) {
      expect(t.description, t.name).toBeTruthy();
      expect(t.inputSchema.type, t.name).toBe("object");
    }
  });
});

describe("mcp tools/call", () => {
  it("reports an unknown tool as a tool error", async () => {
    const result = await client.callTool({ name: "verifier_nope", arguments: {} });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain("unknown tool");
  });

  it("returns validation failures as tool errors, not crashes", async () => {
    const result = await client.callTool({
      name: "verifier_score",
      arguments: { problem: "p", traceA: "a" },
    });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain("input.traceB");
  });

  it("reports a missing record as a tool error", async () => {
    const result = await client.callTool({
      name: "verifier_get_record",
      arguments: { recordId: "missing", recordsDir: tmpDir },
    });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toMatch(/not found/);
  });

  it("stays usable after an error", async () => {
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(3);
  });
});
