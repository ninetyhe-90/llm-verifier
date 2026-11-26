#!/usr/bin/env node
/**
 * CLI entry point.
 *
 * JSON in, JSON out, so any agent that can run a shell command (or a
 * skill wrapping one) can use the verifier without MCP support.
 *
 * Results go to stdout; logs and errors go to stderr. API keys are read
 * from the environment only and are never accepted as flags.
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { createContext, findTool, TOOLS } from "./tools.js";
import { setRecordsDir, type ProviderConfig } from "./verifier.js";
import { packageVersion } from "./version.js";

const USAGE = `llm-verifier ${packageVersion()}

Calibrated pairwise verification of agent trajectories, using judge-model
token logprobs instead of a single sampled score.

Usage
  llm-verifier mcp                       Serve the tools over MCP (stdio)
  llm-verifier score   [--input FILE]    Score trajectory A vs B on one criterion
  llm-verifier select  [--input FILE]    Round-robin tournament over N trials
  llm-verifier record  <recordId>        Read one persisted scoring call
  llm-verifier tools                     Print tool names and JSON Schemas

Input
  Tool input is a JSON object, read from --input FILE or from stdin.
  Example: llm-verifier select --input trials.json --cache .cache/scores.json

Options
  -i, --input FILE     Read JSON input from FILE ("-" means stdin)
      --cache FILE     Score cache for select (re-runs reuse it, no model calls)
      --records-dir DIR  Where call_records.jsonl is written (default ./records)
      --provider NAME  gemini | openai-compatible
      --model NAME     Judge model, e.g. gemini-2.5-flash, deepseek-chat
      --base-url URL   Base URL for openai-compatible providers
      --pretty         Indent the JSON result
      --quiet          Silence stage logs on stderr
  -h, --help           Show this help
  -v, --version        Show version

Environment
  GEMINI_API_KEY / VERTEX_API_KEY     key for provider=gemini
  LLM_VERIFIER_API_KEY / LLM_API_KEY  key for provider=openai-compatible
  LLM_VERIFIER_PROVIDER / _MODEL / _BASE_URL / _RECORDS_DIR
  LLM_VERIFIER_LOG=silent             same as --quiet
`;

function readInput(inputFlag: string | undefined): unknown {
  if (inputFlag && inputFlag !== "-") {
    return JSON.parse(readFileSync(inputFlag, "utf-8"));
  }
  if (inputFlag === "-" || !process.stdin.isTTY) {
    const raw = readFileSync(0, "utf-8").trim();
    if (raw) return JSON.parse(raw);
  }
  return {};
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      input: { type: "string", short: "i" },
      cache: { type: "string" },
      "records-dir": { type: "string" },
      provider: { type: "string" },
      model: { type: "string" },
      "base-url": { type: "string" },
      pretty: { type: "boolean", default: false },
      quiet: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", short: "v", default: false },
    },
  });

  if (values.version) {
    process.stdout.write(`${packageVersion()}\n`);
    return 0;
  }
  const command = positionals[0];
  if (values.help || !command) {
    process.stdout.write(USAGE);
    return command ? 0 : 1;
  }
  if (values.quiet) process.env.LLM_VERIFIER_LOG = "silent";
  if (values["records-dir"]) setRecordsDir(values["records-dir"]);

  if (command === "tools") {
    const listing = TOOLS.map((t) => ({
      name: t.name,
      command: t.command,
      title: t.title,
      description: t.description,
      inputSchema: t.inputSchema,
    }));
    process.stdout.write(JSON.stringify(listing, null, 2) + "\n");
    return 0;
  }

  const provider = values.provider;
  if (provider && provider !== "gemini" && provider !== "openai-compatible") {
    process.stderr.write(
      `error: --provider must be gemini or openai-compatible\n`
    );
    return 2;
  }
  const overrides: Partial<ProviderConfig> = {
    provider: provider as ProviderConfig["provider"] | undefined,
    model: values.model,
    baseUrl: values["base-url"],
  };

  if (command === "mcp") {
    const { startMcpServer } = await import("./mcp.js");
    await startMcpServer(overrides);
    return -1; // long-running: do not exit
  }

  const tool = findTool(command);
  if (!tool) {
    process.stderr.write(
      `error: unknown command "${command}". try: ` +
        ["mcp", "tools", ...TOOLS.map((t) => t.command)].join(", ") +
        "\n"
    );
    return 2;
  }

  const input = readInput(values.input);
  const merged: Record<string, unknown> = {
    ...(typeof input === "object" && input !== null ? input : {}),
  };
  // Positional sugar: `record <recordId>`.
  if (tool.command === "record" && positionals[1]) {
    merged.recordId = positionals[1];
  }
  if (values.cache) merged.cacheFile = values.cache;
  if (values["records-dir"]) merged.recordsDir = values["records-dir"];

  const result = await tool.run(merged, createContext(overrides));
  process.stdout.write(
    JSON.stringify(result, null, values.pretty ? 2 : undefined) + "\n"
  );
  return 0;
}

main(process.argv.slice(2))
  .then((code) => {
    if (code >= 0) process.exit(code);
  })
  .catch((e: unknown) => {
    const message = e instanceof Error ? e.message : String(e);
    process.stderr.write(`error: ${message}\n`);
    process.exit(1);
  });
