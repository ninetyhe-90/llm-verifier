/**
 * Library entry point.
 *
 * Import this to embed the verifier directly in a TypeScript/JavaScript
 * agent runtime. The MCP server lives in "llm-verifier/mcp" so that
 * library users do not pay for the MCP SDK.
 */
export * from "./verifier.js";
export {
  TOOLS,
  createContext,
  findTool,
  type ToolContext,
  type ToolSpec,
} from "./tools.js";
