/**
 * Verifier core: logprob-based pairwise scoring + round-robin selection.
 *
 * Host-agnostic. This module knows nothing about MCP, CLI or any agent
 * runtime; it only needs an LLMClient that can return top-k logprobs.
 *
 * Numeric behavior is a faithful port of the original Python
 * verifier_core.py, with one deliberate deviation: the Python source
 * falls back to 0.5 when score extraction fails. Here errors propagate,
 * so a silent 0.5 can never be mistaken for a real measurement.
 *
 * Logging goes to stderr only. stdout is reserved for protocol output
 * (MCP JSON-RPC frames / CLI JSON results).
 */
import { GoogleGenAI } from "@google/genai";
import { randomUUID } from "node:crypto";
import { mkdirSync, appendFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// Logging (stderr, silenceable)
// ---------------------------------------------------------------------------

export function log(message: string): void {
  if (process.env.LLM_VERIFIER_LOG === "silent") return;
  process.stderr.write(`[llm-verifier] ${message}\n`);
}

// ---------------------------------------------------------------------------
// g=20 scoring scale
// ---------------------------------------------------------------------------

export const GRANULARITY = 20;

const VALID_TOKENS: Record<string, number> = {};
for (let i = 0; i < GRANULARITY; i++) {
  VALID_TOKENS[String.fromCharCode(65 + i)] = GRANULARITY - i; // A-T
  VALID_TOKENS[String.fromCharCode(97 + i)] = GRANULARITY - i; // a-t
}

export const SCALE = {
  scaleDescription:
    "Rate how likely the agent correctly solved the task on a " +
    "20-point scale using letters A through T:\n" +
    "  A = clearly and completely succeeded with verified output (best)\n" +
    "  B-D = succeeded with only minor issues\n" +
    "  E-G = above average, mostly correct with some issues\n" +
    "  H-J = uncertain, leans toward success\n" +
    "  K-M = uncertain, leans toward failure\n" +
    "  N-P = below average, significant issues remain\n" +
    "  Q-S = failed with some partial progress\n" +
    "  T = clearly and completely failed (worst)",
  scoreFormat: "LETTER_A_TO_T",
  validTokens: VALID_TOKENS,
};

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface Criterion {
  id: string;
  name: string;
  description: string;
}

export interface Trial {
  trialName: string;
  reward: number;
  problem: string;
  trace: string;
}

/** Normalized model reply: text plus per-position top-k logprobs. */
export interface ModelResponse {
  text: string;
  tokens: string[] | null;
  positionLogprobs: Array<Array<[string, number]>> | null;
}

export interface LLMClient {
  callModel(prompt: string, topLogprobs?: number): Promise<ModelResponse>;
}

export class ScoreExtractionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScoreExtractionError";
  }
}

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

export const DEFAULT_GEMINI_MODEL = "gemini-2.5-flash";
export const DEFAULT_OPENAI_MODEL = "deepseek-chat";
export const DEFAULT_OPENAI_BASE_URL = "https://api.deepseek.com";

export interface ProviderConfig {
  provider: "gemini" | "openai-compatible";
  apiKey?: string;
  model?: string;
  baseUrl?: string;
}

export class GeminiClient implements LLMClient {
  constructor(
    private client: GoogleGenAI,
    private model: string = DEFAULT_GEMINI_MODEL
  ) {}

  async callModel(prompt: string, topLogprobs = 20): Promise<ModelResponse> {
    const response = await this.client.models.generateContent({
      model: this.model,
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      config: {
        maxOutputTokens: 4096,
        temperature: 1.0,
        responseLogprobs: true,
        logprobs: topLogprobs,
        thinkingConfig: { thinkingBudget: 0 },
      },
    });

    const text = response.text ?? "";
    const logprobsResult = response.candidates?.[0]?.logprobsResult;

    let tokens: string[] | null = null;
    let positionLogprobs: Array<Array<[string, number]>> | null = null;

    if (logprobsResult?.topCandidates) {
      positionLogprobs = logprobsResult.topCandidates.map((pos) =>
        (pos.candidates ?? []).map(
          (lp): [string, number] => [lp.token ?? "", lp.logProbability ?? 0]
        )
      );
      if (logprobsResult.chosenCandidates) {
        tokens = logprobsResult.chosenCandidates.map((c) => c.token ?? "");
      }
    }

    return { text, tokens, positionLogprobs };
  }
}

/**
 * Build the chat-completions URL, tolerating both `https://host` and
 * `https://host/v1` style base URLs (providers document both).
 */
export function chatCompletionsUrl(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  return /\/v\d+$/.test(base)
    ? `${base}/chat/completions`
    : `${base}/v1/chat/completions`;
}

export class OpenAICompatibleClient implements LLMClient {
  constructor(
    private apiKey: string,
    private model: string,
    private baseUrl: string
  ) {}

  async callModel(prompt: string, topLogprobs = 20): Promise<ModelResponse> {
    const response = await fetch(chatCompletionsUrl(this.baseUrl), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.model,
        messages: [{ role: "user", content: prompt }],
        max_tokens: 4096,
        temperature: 1.0,
        logprobs: true,
        top_logprobs: topLogprobs,
      }),
    });
    if (!response.ok) {
      throw new Error(`API error ${response.status}: ${await response.text()}`);
    }
    const data = (await response.json()) as {
      choices: Array<{
        message: { content: string };
        logprobs?: {
          content?: Array<{
            token: string;
            top_logprobs?: Array<{ token: string; logprob: number }>;
          }>;
        };
      }>;
    };
    const choice = data.choices?.[0];
    if (!choice) throw new Error("provider returned no choices");
    const text = choice.message?.content ?? "";
    const lpContent = choice.logprobs?.content ?? [];
    const tokens = lpContent.map((item) => item.token ?? "");
    const positionLogprobs = lpContent.map((item) =>
      (item.top_logprobs ?? []).map(
        (lp): [string, number] => [lp.token ?? "", lp.logprob ?? 0]
      )
    );
    return { text, tokens, positionLogprobs };
  }
}

/** API keys are read from the environment only, never from CLI flags. */
export function createProvider(config: ProviderConfig): LLMClient {
  if (config.provider === "gemini") {
    const model = config.model ?? DEFAULT_GEMINI_MODEL;
    const vertexKey = config.apiKey ?? process.env.VERTEX_API_KEY;
    if (vertexKey) {
      return new GeminiClient(
        new GoogleGenAI({ vertexai: true, apiKey: vertexKey }),
        model
      );
    }
    const apiKey = config.apiKey ?? process.env.GEMINI_API_KEY;
    if (apiKey) {
      return new GeminiClient(new GoogleGenAI({ apiKey }), model);
    }
    throw new Error(
      "no API key: set GEMINI_API_KEY or VERTEX_API_KEY in the environment"
    );
  }
  if (config.provider === "openai-compatible") {
    const apiKey =
      config.apiKey ??
      process.env.LLM_VERIFIER_API_KEY ??
      process.env.LLM_API_KEY;
    if (!apiKey) {
      throw new Error(
        "no API key: set LLM_VERIFIER_API_KEY (or LLM_API_KEY) in the environment"
      );
    }
    return new OpenAICompatibleClient(
      apiKey,
      config.model ?? DEFAULT_OPENAI_MODEL,
      config.baseUrl ?? DEFAULT_OPENAI_BASE_URL
    );
  }
  throw new Error(`unknown provider: ${String(config.provider)}`);
}

/**
 * Provider config from environment, with explicit overrides winning.
 * LLM_VERIFIER_PROVIDER / _MODEL / _BASE_URL; falls back to gemini when a
 * Gemini key is present, otherwise openai-compatible.
 */
export function providerConfigFromEnv(
  overrides: Partial<ProviderConfig> = {}
): ProviderConfig {
  const envProvider = process.env.LLM_VERIFIER_PROVIDER;
  const inferred: ProviderConfig["provider"] =
    process.env.GEMINI_API_KEY || process.env.VERTEX_API_KEY
      ? "gemini"
      : "openai-compatible";
  const provider =
    overrides.provider ??
    (envProvider === "gemini" || envProvider === "openai-compatible"
      ? envProvider
      : inferred);
  return {
    provider,
    model: overrides.model ?? process.env.LLM_VERIFIER_MODEL,
    baseUrl: overrides.baseUrl ?? process.env.LLM_VERIFIER_BASE_URL,
  };
}

// ---------------------------------------------------------------------------
// Score extraction (logprob path, no fallback)
// ---------------------------------------------------------------------------

export function findTagLogprobs(
  tokens: string[] | null,
  positionLogprobs: Array<Array<[string, number]>> | null,
  tag: string
): Array<[string, number]> | null {
  if (!tokens || !positionLogprobs) return null;
  let textSoFar = "";
  for (let i = 0; i < tokens.length; i++) {
    textSoFar += tokens[i];
    if (textSoFar.trimEnd().endsWith(tag)) {
      if (i + 1 < positionLogprobs.length) {
        return positionLogprobs[i + 1];
      }
    }
  }
  return null;
}

/**
 * Expected value of the score distribution at `tag`, normalized to [0,1],
 * together with the raw per-value probabilities used to compute it.
 */
export function extractScoreWithProbs(
  tokens: string[] | null,
  positionLogprobs: Array<Array<[string, number]>> | null,
  tag: string
): { score: number; probs: Record<string, number> } {
  const validTokens = SCALE.validTokens;
  const tagLp = findTagLogprobs(tokens, positionLogprobs, tag);
  const probs: Record<number, number> = {};

  if (tagLp) {
    for (const [tokStr, logprob] of tagLp) {
      const tok = tokStr.trim();
      if (tok in validTokens) {
        const val = validTokens[tok];
        probs[val] = Math.max(probs[val] ?? 0, Math.exp(logprob));
      }
    }
  }

  const probEntries = Object.entries(probs);
  if (probEntries.length === 0) {
    throw new ScoreExtractionError(
      `no valid score tokens at tag ${tag} (logprob path empty)`
    );
  }

  const uniqueVals = [...new Set(Object.values(validTokens))].sort(
    (a, b) => a - b
  );
  const minVal = uniqueVals[0];
  const maxVal = uniqueVals[uniqueVals.length - 1];
  const totalP = probEntries.reduce((s, [, p]) => s + p, 0);
  const expected =
    probEntries.reduce((s, [v, p]) => s + Number(v) * p, 0) / totalP;
  const score =
    maxVal > minVal ? (expected - minVal) / (maxVal - minVal) : 0.5;

  const probsOut: Record<string, number> = {};
  for (const [v, p] of probEntries) probsOut[v] = p;
  return { score, probs: probsOut };
}

export function extractScore(
  tokens: string[] | null,
  positionLogprobs: Array<Array<[string, number]>> | null,
  tag: string
): number {
  return extractScoreWithProbs(tokens, positionLogprobs, tag).score;
}

// ---------------------------------------------------------------------------
// Pairwise prompt
// ---------------------------------------------------------------------------

export function createPromptForCriterion(
  problem: string,
  traceA: string,
  traceB: string,
  criterion: Criterion,
  groundTruthNote: string
): string {
  return (
    "You are an expert evaluator of AI coding agents. " +
    "You will see a task description and two agent trajectories. " +
    `Your job is to evaluate them on ONE specific criterion: ` +
    `**${criterion.name}**.\n\n` +
    `${groundTruthNote}\n\n` +
    `**Task:**\n${problem}\n\n` +
    `**Trajectory A:**\n${traceA}\n\n` +
    `**Trajectory B:**\n${traceB}\n\n` +
    `**Evaluation Guideline — ${criterion.name}:**\n` +
    `${criterion.description}\n\n` +
    `Score each trajectory ONLY on this specific criterion. Ignore other ` +
    `aspects of the trajectory that are not relevant to ` +
    `"${criterion.name}".\n\n` +
    `**Rating Scale:**\n${SCALE.scaleDescription}\n\n` +
    "Then output your final scores:\n" +
    `<score_A>${SCALE.scoreFormat}</score_A>\n` +
    `<score_B>${SCALE.scoreFormat}</score_B>\n\n` +
    "Begin your analysis now."
  );
}

// ---------------------------------------------------------------------------
// Call-chain trace (5 stages)
// ---------------------------------------------------------------------------

export type StageStatus = "pending" | "ran" | "failed";

export const STAGE_NAMES = [
  "prompt_construction",
  "scoring_service_call",
  "probability_extraction",
  "expected_score_computation",
  "reporting",
] as const;

export type StageName = (typeof STAGE_NAMES)[number];

export interface CallChainTrace {
  stages: Record<string, { status: StageStatus; detail: string }>;
}

export function createTrace(): CallChainTrace {
  const stages: Record<string, { status: StageStatus; detail: string }> = {};
  for (const s of STAGE_NAMES) {
    stages[s] = { status: "pending", detail: "" };
  }
  return { stages };
}

export function markStage(
  trace: CallChainTrace,
  name: StageName,
  status: StageStatus,
  detail = ""
): void {
  trace.stages[name] = { status, detail };
}

// ---------------------------------------------------------------------------
// Call records
// ---------------------------------------------------------------------------

export interface CallRecord {
  recordId: string;
  prompt: string;
  rawResponse: string;
  extractedProbabilities: {
    scoreA: Record<string, number>;
    scoreB: Record<string, number>;
  };
  computedScoreA: number;
  computedScoreB: number;
  timestamp: string;
  cacheStatus: "fresh-call" | "cache-hit";
  callChainTrace: CallChainTrace;
  truncated: boolean;
}

export const RECORDS_FILE = "call_records.jsonl";

let recordsDir = process.env.LLM_VERIFIER_RECORDS_DIR ?? "records";

export function setRecordsDir(dir: string): void {
  recordsDir = dir;
}

export function getRecordsDir(): string {
  return recordsDir;
}

function recordsPath(dir: string = recordsDir): string {
  return join(dir, RECORDS_FILE);
}

export function saveRecord(record: CallRecord): void {
  mkdirSync(recordsDir, { recursive: true });
  appendFileSync(recordsPath(), JSON.stringify(record) + "\n", "utf-8");
}

export function loadRecord(recordId: string, dir?: string): CallRecord {
  const path = recordsPath(dir);
  if (!existsSync(path)) {
    throw new Error(`records file not found: ${path}`);
  }
  for (const line of readFileSync(path, "utf-8").split("\n")) {
    if (!line.trim()) continue;
    const rec = JSON.parse(line) as CallRecord;
    if (rec.recordId === recordId) return rec;
  }
  throw new Error(`record not found: ${recordId}`);
}

// ---------------------------------------------------------------------------
// scorePair: one pair, one criterion, traced + recorded
// ---------------------------------------------------------------------------

export interface ScorePairInput {
  problem: string;
  traceA: string;
  traceB: string;
  criterion: Criterion;
  groundTruthNote?: string;
  maxPromptChars?: number;
}

export interface ScorePairResult {
  scoreA: number;
  scoreB: number;
  trace: CallChainTrace;
  record: CallRecord;
}

export async function scorePair(
  client: LLMClient,
  input: ScorePairInput
): Promise<ScorePairResult> {
  const trace = createTrace();
  const maxChars = input.maxPromptChars;
  const notes: string[] = [];
  let truncated = false;

  const clip = (value: string, label: string): string => {
    if (maxChars === undefined || value.length <= maxChars) return value;
    notes.push(`${label} truncated`);
    truncated = true;
    return value.slice(0, maxChars);
  };

  let prompt: string;
  try {
    prompt = createPromptForCriterion(
      clip(input.problem, "problem"),
      clip(input.traceA, "traceA"),
      clip(input.traceB, "traceB"),
      input.criterion,
      input.groundTruthNote ?? ""
    );
    markStage(trace, "prompt_construction", "ran", notes.join("; "));
    log(
      `stage 1/5 prompt_construction: ran (${prompt.length} chars)` +
        (truncated ? " [truncated]" : "")
    );
  } catch (e) {
    markStage(trace, "prompt_construction", "failed", String(e));
    log(`stage 1/5 prompt_construction: FAILED - ${e}`);
    throw e;
  }

  let response: ModelResponse;
  try {
    response = await client.callModel(prompt);
    markStage(trace, "scoring_service_call", "ran");
    log(
      `stage 2/5 scoring_service_call: ran (response ${response.text.length}` +
        ` chars, ${response.tokens?.length ?? 0} tokens)`
    );
  } catch (e) {
    markStage(trace, "scoring_service_call", "failed", String(e));
    log(`stage 2/5 scoring_service_call: FAILED - ${e}`);
    throw e;
  }

  let scoreA: number;
  let scoreB: number;
  let probsA: Record<string, number>;
  let probsB: Record<string, number>;
  try {
    const ra = extractScoreWithProbs(
      response.tokens,
      response.positionLogprobs,
      "<score_A>"
    );
    const rb = extractScoreWithProbs(
      response.tokens,
      response.positionLogprobs,
      "<score_B>"
    );
    scoreA = ra.score;
    probsA = ra.probs;
    scoreB = rb.score;
    probsB = rb.probs;
    markStage(trace, "probability_extraction", "ran");
    markStage(trace, "expected_score_computation", "ran");
    log(
      `stage 3/5 probability_extraction: ran (A: ${
        Object.keys(probsA).length
      } tokens, B: ${Object.keys(probsB).length} tokens)`
    );
    log(
      `stage 4/5 expected_score_computation: ran (scoreA=${scoreA.toFixed(
        4
      )}, scoreB=${scoreB.toFixed(4)})`
    );
  } catch (e) {
    markStage(trace, "probability_extraction", "failed", String(e));
    log(`stage 3/5 probability_extraction: FAILED - ${e}`);
    throw e;
  }

  const record: CallRecord = {
    recordId: randomUUID(),
    prompt,
    rawResponse: response.text,
    extractedProbabilities: { scoreA: probsA, scoreB: probsB },
    computedScoreA: scoreA,
    computedScoreB: scoreB,
    timestamp: new Date().toISOString(),
    cacheStatus: "fresh-call",
    callChainTrace: trace,
    truncated,
  };
  saveRecord(record);
  markStage(trace, "reporting", "ran");
  log(
    `stage 5/5 reporting: ran (recordId=${record.recordId}, persisted to ` +
      `${recordsPath()})`
  );

  return { scoreA, scoreB, trace, record };
}

// ---------------------------------------------------------------------------
// scoreAllPairs: batch over pairs x criteria x reps, cache-aware
// ---------------------------------------------------------------------------

export type ScoreMap = Record<string, { scoreI: number; scoreJ: number }>;

export interface ScoreAllPairsInput {
  tasks: Record<string, Trial[]>;
  taskNames: string[];
  criteria: Criterion[];
  groundTruthNote?: string;
  nReps: number;
  cache?: ScoreMap;
  maxPromptChars?: number;
  concurrency?: number;
}

export interface ScoreAllPairsResult {
  scores: ScoreMap;
  traces: Array<{
    key: string;
    cacheStatus: "fresh-call" | "cache-hit";
    recordId: string;
    trace?: CallChainTrace;
  }>;
  summary: { freshCalls: number; cacheHits: number };
}

export function pairKey(
  criterionId: string,
  taskName: string,
  i: number,
  j: number,
  rep: number
): string {
  return `${criterionId}|${taskName}|${i},${j}|${rep}`;
}

/** Run `jobs` with a bounded number of in-flight promises, preserving order. */
async function runPool<T, R>(
  jobs: T[],
  limit: number,
  worker: (job: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(jobs.length);
  let next = 0;
  const runners = new Array(Math.max(1, Math.min(limit, jobs.length)))
    .fill(0)
    .map(async () => {
      while (true) {
        const idx = next++;
        if (idx >= jobs.length) return;
        results[idx] = await worker(jobs[idx]);
      }
    });
  await Promise.all(runners);
  return results;
}

export async function scoreAllPairs(
  client: LLMClient,
  input: ScoreAllPairsInput
): Promise<ScoreAllPairsResult> {
  const scores: ScoreMap = { ...(input.cache ?? {}) };
  const traces: ScoreAllPairsResult["traces"] = [];
  let freshCalls = 0;
  let cacheHits = 0;

  const jobs: Array<{
    key: string;
    trialI: Trial;
    trialJ: Trial;
    crit: Criterion;
  }> = [];

  for (const taskName of input.taskNames) {
    const trials = input.tasks[taskName];
    if (!trials) throw new Error(`unknown task: ${taskName}`);
    for (let i = 0; i < trials.length; i++) {
      for (let j = i + 1; j < trials.length; j++) {
        for (const crit of input.criteria) {
          for (let rep = 0; rep < input.nReps; rep++) {
            jobs.push({
              key: pairKey(crit.id, taskName, i, j, rep),
              trialI: trials[i],
              trialJ: trials[j],
              crit,
            });
          }
        }
      }
    }
  }

  const freshJobs: typeof jobs = [];
  for (const job of jobs) {
    if (job.key in scores) {
      cacheHits++;
      const record: CallRecord = {
        recordId: randomUUID(),
        prompt: "(served from cache)",
        rawResponse: "(served from cache)",
        extractedProbabilities: { scoreA: {}, scoreB: {} },
        computedScoreA: scores[job.key].scoreI,
        computedScoreB: scores[job.key].scoreJ,
        timestamp: new Date().toISOString(),
        cacheStatus: "cache-hit",
        callChainTrace: createTrace(),
        truncated: false,
      };
      saveRecord(record);
      traces.push({
        key: job.key,
        cacheStatus: "cache-hit",
        recordId: record.recordId,
      });
    } else {
      freshJobs.push(job);
    }
  }

  log(`batch: ${cacheHits} cache-hits, ${freshJobs.length} fresh calls to make`);

  const results = await runPool(freshJobs, input.concurrency ?? 4, async (job) => {
    const { scoreA, scoreB, trace, record } = await scorePair(client, {
      problem: job.trialI.problem,
      traceA: job.trialI.trace,
      traceB: job.trialJ.trace,
      criterion: job.crit,
      groundTruthNote: input.groundTruthNote,
      maxPromptChars: input.maxPromptChars,
    });
    return { key: job.key, scoreI: scoreA, scoreJ: scoreB, trace, record };
  });

  for (const r of results) {
    scores[r.key] = { scoreI: r.scoreI, scoreJ: r.scoreJ };
    freshCalls++;
    traces.push({
      key: r.key,
      cacheStatus: "fresh-call",
      recordId: r.record.recordId,
      trace: r.trace,
    });
  }

  log(
    `batch done: ${freshCalls} fresh, ${cacheHits} cache-hit, records at ` +
      `${recordsPath()}`
  );

  return { scores, traces, summary: { freshCalls, cacheHits } };
}

// ---------------------------------------------------------------------------
// Tournament selection
// ---------------------------------------------------------------------------

export interface SelectBestInput {
  tasks: Record<string, Trial[]>;
  taskNames: string[];
  scores: ScoreMap;
  criteriaIds: string[];
  nReps?: number;
  repIdx?: number | null;
}

export interface Selection {
  idx: number;
  trial: string;
  reward: number;
  wins: number[];
}

export function selectBest(
  input: SelectBestInput
): Record<string, Selection> {
  const nReps = input.nReps ?? 1;
  const repIdx = input.repIdx ?? null;
  const selections: Record<string, Selection> = {};

  for (const taskName of input.taskNames) {
    const trials = input.tasks[taskName];
    if (!trials) throw new Error(`unknown task: ${taskName}`);
    const n = trials.length;
    const wins: number[] = new Array(n).fill(0);

    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        let siSum = 0;
        let sjSum = 0;
        let count = 0;

        for (const cid of input.criteriaIds) {
          const reps =
            repIdx !== null
              ? [repIdx]
              : Array.from({ length: nReps }, (_, k) => k);
          for (const rep of reps) {
            const entry = input.scores[pairKey(cid, taskName, i, j, rep)] ?? {
              scoreI: 0.5,
              scoreJ: 0.5,
            };
            siSum += entry.scoreI;
            sjSum += entry.scoreJ;
            count++;
          }
        }

        const si = count ? siSum / count : 0.5;
        const sj = count ? sjSum / count : 0.5;

        if (si > sj) wins[i] += 1;
        else if (sj > si) wins[j] += 1;
        else {
          wins[i] += 0.5;
          wins[j] += 0.5;
        }
      }
    }

    let bestIdx = 0;
    for (let t = 1; t < n; t++) {
      if (wins[t] > wins[bestIdx]) bestIdx = t;
    }

    selections[taskName] = {
      idx: bestIdx,
      trial: trials[bestIdx].trialName,
      reward: trials[bestIdx].reward,
      wins,
    };
  }

  return selections;
}
