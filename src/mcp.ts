/**
 * MCP stdio server.
 *
 * This is the primary integration surface: any MCP-capable agent runtime
 * (Codex, Claude Code, CodeBuddy/Workbuddy, DSH, Hermes, ...) can spawn
 * `llm-verifier mcp` and get the verifier_* tools.
 *
 * stdout carries JSON-RPC frames only. All diagnostics go to stderr
 * (see log() in verifier.ts).
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { createContext, findTool, TOOLS } from "./tools.js";
import { log, type ProviderConfig } from "./verifier.js";
import { PACKAGE_NAME, packageVersion } from "./version.js";

export function buildServer(overrides: Partial<ProviderConfig> = {}): Server {
  const server = new Server(
    { name: PACKAGE_NAME, version: packageVersion() },
    { capabilities: { tools: {} } }
  );
  const ctx = createContext(overrides);

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map((t) => ({
      name: t.name,
      title: t.title,
      description: t.description,
      inputSchema: t.inputSchema,
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const tool = findTool(name);
    if (!tool) {
      return {
        isError: true,
        content: [
          {
            type: "text" as const,
            text:
              `unknown tool: ${name}. available: ` +
              TOOLS.map((t) => t.name).join(", "),
          },
        ],
      };
    }
    try {
      const result = await tool.run(args ?? {}, ctx);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
      };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      log(`${tool.name} failed: ${message}`);
      return {
        isError: true,
        content: [{ type: "text" as const, text: `${tool.name} failed: ${message}` }],
      };
    }
  });

  return server;
}

export async function startMcpServer(
  overrides: Partial<ProviderConfig> = {}
): Promise<void> {
  const server = buildServer(overrides);
  await server.connect(new StdioServerTransport());
  log(`mcp server ready on stdio (${TOOLS.length} tools)`);
}
