/**
 * Tool layer: one definition, many hosts.
 *
 * Each tool carries a JSON Schema (what MCP clients advertise), a parser
 * (what actually validates input at runtime) and a handler. The MCP
 * server and the CLI both consume this array, so an agent calling
 * `verifier_score` over MCP and a shell calling `llm-verifier score`
 * execute the exact same code path.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  createProvider,
  getRecordsDir,
  loadRecord,
  providerConfigFromEnv,
  scoreAllPairs,
  scorePair,
  selectBest,
  setRecordsDir,
  type Criterion,
  type LLMClient,
  type ProviderConfig,
  type ScoreMap,
  type Trial,
} from "./verifier.js";

// ---------------------------------------------------------------------------
// Input parsing helpers (explicit, so error messages name the bad field)
// ---------------------------------------------------------------------------

class InputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InputError";
  }
}

function asObject(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new InputError(`${where} must be an object`);
  }
  return value as Record<string, unknown>;
}

function reqString(o: Record<string, unknown>, key: string, where: string): string {
  const v = o[key];
  if (typeof v !== "string" || v.length === 0) {
    throw new InputError(`${where}.${key} must be a non-empty string`);
  }
  return v;
}

function optString(
  o: Record<string, unknown>,
  key: string,
  where: string,
  fallback?: string
): string | undefined {
  const v = o[key];
  if (v === undefined || v === null) return fallback;
  if (typeof v !== "string") throw new InputError(`${where}.${key} must be a string`);
  return v;
}

function optNumber(
  o: Record<string, unknown>,
  key: string,
  where: string,
  fallback?: number
): number | undefined {
  const v = o[key];
  if (v === undefined || v === null) return fallback;
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new InputError(`${where}.${key} must be a finite number`);
  }
  return v;
}

function reqArray(o: Record<string, unknown>, key: string, where: string): unknown[] {
  const v = o[key];
  if (!Array.isArray(v) || v.length === 0) {
    throw new InputError(`${where}.${key} must be a non-empty array`);
  }
  return v;
}

function parseCriterion(value: unknown, where: string): Criterion {
  const o = asObject(value, where);
  const name = reqString(o, "name", where);
  return {
    id: optString(o, "id", where) ?? name,
    name,
    description: reqString(o, "description", where),
  };
}

// ---------------------------------------------------------------------------
// Shared tool plumbing
// ---------------------------------------------------------------------------

export interface ToolContext {
  /** Lazily built so tools that need no model call work without an API key. */
  getClient(): LLMClient;
}

export interface ToolSpec {
  name: string;
  /** CLI subcommand (tool names are prefixed to stay unique over MCP). */
  command: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run(input: unknown, ctx: ToolContext): Promise<Record<string, unknown>>;
}

export function createContext(overrides: Partial<ProviderConfig> = {}): ToolContext {
  let client: LLMClient | null = null;
  return {
    getClient() {
      if (!client) client = createProvider(providerConfigFromEnv(overrides));
      return client;
    },
  };
}

/**
 * Defers getClient() to the first actual model call, so a fully cached
 * selection (or a pure parse error) never requires an API key.
 */
function lazyClient(ctx: ToolContext): LLMClient {
  return {
    callModel: (prompt, topLogprobs) =>
      ctx.getClient().callModel(prompt, topLogprobs),
  };
}

function applyRecordsDir(o: Record<string, unknown>, where: string): void {
  const dir = optString(o, "recordsDir", where);
  if (dir) setRecordsDir(dir);
}

function loadCache(path: string | undefined): ScoreMap {
  if (!path) return {};
  try {
    return JSON.parse(readFileSync(path, "utf-8")) as ScoreMap;
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err.code === "ENOENT") return {};
    throw new InputError(`cannot read cacheFile ${path}: ${err.message}`);
  }
}

function saveCache(path: string | undefined, scores: ScoreMap): void {
  if (!path) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(scores, null, 2), "utf-8");
}

function criterionSchema(description: string): Record<string, unknown> {
  return {
    type: "object",
    description,
    required: ["name", "description"],
    properties: {
      id: {
        type: "string",
        description: "Stable id used in cache keys; defaults to name",
      },
      name: { type: "string", description: "Short criterion name, e.g. correctness" },
      description: {
        type: "string",
        description: "What the judge should look for when scoring this criterion",
      },
    },
  };
}

// ---------------------------------------------------------------------------
// verifier_score
// ---------------------------------------------------------------------------

const scoreTool: ToolSpec = {
  name: "verifier_score",
  command: "score",
  title: "Score a trajectory pair",
  description:
    "Compare two agent trajectories (A and B) on one criterion and return " +
    "calibrated scores in [0,1], derived from the judge model's token " +
    "logprobs rather than a single sampled letter. Also returns a 5-stage " +
    "call-chain trace and a persisted recordId for audit or replay.",
  inputSchema: {
    type: "object",
    required: ["problem", "traceA", "traceB", "criterion"],
    properties: {
      problem: { type: "string", description: "Task the two trajectories attempted" },
      traceA: { type: "string", description: "Trajectory A: work log, diff or answer" },
      traceB: { type: "string", description: "Trajectory B, compared against A" },
      criterion: criterionSchema(
        "The single dimension to judge on. One criterion per call."
      ),
      groundTruthNote: {
        type: "string",
        description: "Optional hint about the expected outcome, shown to the judge",
      },
      maxPromptChars: {
        type: "number",
        description: "Optional per-field truncation limit for long traces",
      },
      recordsDir: {
        type: "string",
        description: "Where call_records.jsonl is written (default: ./records)",
      },
    },
  },
  async run(input, ctx) {
    const o = asObject(input, "input");
    applyRecordsDir(o, "input");
    const { scoreA, scoreB, trace, record } = await scorePair(lazyClient(ctx), {
      problem: reqString(o, "problem", "input"),
      traceA: reqString(o, "traceA", "input"),
      traceB: reqString(o, "traceB", "input"),
      criterion: parseCriterion(o.criterion, "input.criterion"),
      groundTruthNote: optString(o, "groundTruthNote", "input", ""),
      maxPromptChars: optNumber(o, "maxPromptChars", "input"),
    });
    return {
      scoreA,
      scoreB,
      winner: scoreA === scoreB ? "tie" : scoreA > scoreB ? "A" : "B",
      recordId: record.recordId,
      recordsDir: getRecordsDir(),
      trace: trace.stages,
    };
  },
};

// ---------------------------------------------------------------------------
// verifier_select
// ---------------------------------------------------------------------------

const selectTool: ToolSpec = {
  name: "verifier_select",
  command: "select",
  title: "Select the best trial",
  description:
    "Run a round-robin tournament over N candidate trajectories: every " +
    "pair is scored on every criterion, repeated nReps times, and the " +
    "trajectory with the most wins is returned. Pass cacheFile to reuse " +
    "scores across runs so a repeated selection costs no model calls.",
  inputSchema: {
    type: "object",
    required: ["trials", "criteria"],
    properties: {
      taskName: { type: "string", description: "Label for this task (default: task)" },
      problem: {
        type: "string",
        description: "Shared task description; a trial may override it",
      },
      trials: {
        type: "array",
        description:
          "At least 2 candidate trajectories to compare against each other",
        minItems: 2,
        items: {
          type: "object",
          required: ["trialName", "trace"],
          properties: {
            trialName: { type: "string", description: "Candidate name, e.g. agent-A" },
            trace: { type: "string", description: "What this candidate produced" },
            problem: { type: "string", description: "Overrides the shared problem" },
            reward: {
              type: "number",
              description: "Optional known reward, echoed back for evaluation runs",
            },
          },
        },
      },
      criteria: {
        type: "array",
        description:
          "Dimensions to judge on; every pair is scored on every criterion",
        minItems: 1,
        items: criterionSchema("One judging dimension"),
      },
      groundTruthNote: { type: "string", description: "Optional hint for the judge" },
      nReps: {
        type: "number",
        description: "Repeats per pair per criterion (default 4); higher = less noise",
      },
      concurrency: {
        type: "number",
        description: "Max in-flight model calls (default 4)",
      },
      maxPromptChars: { type: "number", description: "Per-field truncation limit" },
      cacheFile: {
        type: "string",
        description: "JSON file to read and write pair scores (makes re-runs free)",
      },
      recordsDir: { type: "string", description: "Where call_records.jsonl is written" },
    },
  },
  async run(input, ctx) {
    const o = asObject(input, "input");
    applyRecordsDir(o, "input");
    const taskName = optString(o, "taskName", "input", "task") as string;
    const sharedProblem = optString(o, "problem", "input", "");

    const trials: Trial[] = reqArray(o, "trials", "input").map((raw, i) => {
      const where = `input.trials[${i}]`;
      const t = asObject(raw, where);
      const problem = optString(t, "problem", where, sharedProblem) as string;
      if (!problem) {
        throw new InputError(
          `${where}.problem is required when input.problem is not set`
        );
      }
      return {
        trialName: reqString(t, "trialName", where),
        trace: reqString(t, "trace", where),
        problem,
        reward: optNumber(t, "reward", where, 0) as number,
      };
    });
    if (trials.length < 2) {
      throw new InputError("input.trials needs at least 2 entries to compare");
    }

    const criteria = reqArray(o, "criteria", "input").map((raw, i) =>
      parseCriterion(raw, `input.criteria[${i}]`)
    );
    const nReps = optNumber(o, "nReps", "input", 4) as number;
    const cacheFile = optString(o, "cacheFile", "input");
    const tasks = { [taskName]: trials };

    const { scores, traces, summary } = await scoreAllPairs(lazyClient(ctx), {
      tasks,
      taskNames: [taskName],
      criteria,
      groundTruthNote: optString(o, "groundTruthNote", "input", ""),
      nReps,
      cache: loadCache(cacheFile),
      maxPromptChars: optNumber(o, "maxPromptChars", "input"),
      concurrency: optNumber(o, "concurrency", "input"),
    });
    saveCache(cacheFile, scores);

    const selection = selectBest({
      tasks,
      taskNames: [taskName],
      scores,
      criteriaIds: criteria.map((c) => c.id),
      nReps,
    })[taskName];

    return {
      bestTrial: selection.trial,
      bestIndex: selection.idx,
      wins: Object.fromEntries(
        trials.map((t, i) => [t.trialName, selection.wins[i]])
      ),
      scores,
      summary,
      recordsDir: getRecordsDir(),
      cacheFile: cacheFile ?? null,
      traces: traces.map((t) => ({
        key: t.key,
        cacheStatus: t.cacheStatus,
        recordId: t.recordId,
      })),
    };
  },
};

// ---------------------------------------------------------------------------
// verifier_get_record
// ---------------------------------------------------------------------------

const recordTool: ToolSpec = {
  name: "verifier_get_record",
  command: "record",
  title: "Read a call record",
  description:
    "Fetch one persisted scoring call by recordId: the exact prompt sent, " +
    "the raw judge response, the extracted probability distribution and " +
    "the computed scores. Use it to audit why a score came out the way it did.",
  inputSchema: {
    type: "object",
    required: ["recordId"],
    properties: {
      recordId: { type: "string", description: "recordId returned by score/select" },
      recordsDir: { type: "string", description: "Directory holding call_records.jsonl" },
    },
  },
  async run(input) {
    const o = asObject(input, "input");
    const recordId = reqString(o, "recordId", "input");
    return loadRecord(recordId, optString(o, "recordsDir", "input")) as unknown as Record<
      string,
      unknown
    >;
  },
};

export const TOOLS: ToolSpec[] = [scoreTool, selectTool, recordTool];

export function findTool(nameOrCommand: string): ToolSpec | undefined {
  return TOOLS.find(
    (t) => t.name === nameOrCommand || t.command === nameOrCommand
  );
}
