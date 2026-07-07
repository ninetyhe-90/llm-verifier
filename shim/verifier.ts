/**
 * Verifier core logic, ported from scripts/verifier_core.py (Python).
 *
 * Constitution III (Verifier Parity, NON-NEGOTIABLE): this TypeScript
 * port MUST reproduce the Python source's numeric behavior exactly.
 * Constitution VI (Source-Faithful Port): naming, constants, and data
 * shapes carry over verbatim (snake_case -> camelCase only where TS
 * convention requires).
 *
 * DEVIATION (constitution VI scope note): the Python source's fallback
 * patterns (extract_score returning 0.5 on parse failure, score_all_trials
 * writing 0.5/0.5 on exception) are NOT carried over. Errors propagate.
 *
 * Each scoring call logs its 5-stage progress to console so users can
 * see the call-chain executing in real time (spec FR-008 visibility).
 */
import { GoogleGenAI } from "@google/genai";
import { randomUUID } from "node:crypto";
import { mkdirSync, appendFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// g=20 scoring scale (mirrors source GRANULARITY + SCALE)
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
// Types (mirror source data shapes)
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

export interface GeminiResponse {
  text: string;
  tokens: string[] | null;
  positionLogprobs: Array<Array<[string, number]>> | null;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class ScoreExtractionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScoreExtractionError";
  }
}

// ---------------------------------------------------------------------------
// Gemini client
// ---------------------------------------------------------------------------

export function createGeminiClient(): GoogleGenAI {
  const vertexKey = process.env.VERTEX_API_KEY;
  if (vertexKey) {
    return new GoogleGenAI({ vertexai: true, apiKey: vertexKey });
  }
  const apiKey = process.env.GEMINI_API_KEY;
  if (apiKey) {
    return new GoogleGenAI({ apiKey });
  }
  throw new Error(
    "set GEMINI_API_KEY or VERTEX_API_KEY in environment"
  );
}

export async function callGemini(
  client: GoogleGenAI,
  prompt: string,
  topLogprobs = 20
): Promise<GeminiResponse> {
  const response = await client.models.generateContent({
    model: "gemini-2.5-flash",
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
  const candidate = response.candidates?.[0];
  const logprobsResult = candidate?.logprobsResult;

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

// ---------------------------------------------------------------------------
// LLM provider abstraction (Gemini + OpenAI-compatible like DeepSeek)
// ---------------------------------------------------------------------------

export interface LLMClient {
  callModel(prompt: string, topLogprobs?: number): Promise<GeminiResponse>;
}

export class GeminiClient implements LLMClient {
  constructor(private client: GoogleGenAI) {}
  async callModel(prompt: string, topLogprobs = 20): Promise<GeminiResponse> {
    return callGemini(this.client, prompt, topLogprobs);
  }
}

export interface ProviderConfig {
  provider: "gemini" | "openai-compatible";
  apiKey?: string;
  model?: string;
  baseUrl?: string;
}

export function createProvider(config: ProviderConfig): LLMClient {
  if (config.provider === "gemini") {
    const vertexKey = config.apiKey ?? process.env.VERTEX_API_KEY;
    if (vertexKey) {
      return new GeminiClient(
        new GoogleGenAI({ vertexai: true, apiKey: vertexKey })
      );
    }
    const apiKey = config.apiKey ?? process.env.GEMINI_API_KEY;
    if (apiKey) {
      return new GeminiClient(new GoogleGenAI({ apiKey }));
    }
    throw new Error(
      "set apiKey in plugin config or GEMINI_API_KEY/VERTEX_API_KEY in env"
    );
  }
  if (config.provider === "openai-compatible") {
    const apiKey = config.apiKey ?? process.env.LLM_API_KEY;
    if (!apiKey) {
      throw new Error("set apiKey in plugin config or LLM_API_KEY in env");
    }
    const model = config.model ?? "deepseek-chat";
    const baseUrl = config.baseUrl ?? "https://api.deepseek.com";
    return new OpenAICompatibleClient(apiKey, model, baseUrl);
  }
  throw new Error(`unknown provider: ${config.provider}`);
}

export class OpenAICompatibleClient implements LLMClient {
  constructor(
    private apiKey: string,
    private model: string,
    private baseUrl: string
  ) {}

  async callModel(
    prompt: string,
    topLogprobs = 20
  ): Promise<GeminiResponse> {
    const response = await fetch(`${this.baseUrl}/v1/chat/completions`, {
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
    const choice = data.choices[0];
    const text = choice.message.content ?? "";
    const lpContent = choice.logprobs?.content ?? [];
    const tokens: string[] = lpContent.map((item) => item.token ?? "");
    const positionLogprobs: Array<Array<[string, number]>> = lpContent.map(
      (item) =>
        (item.top_logprobs ?? []).map(
          (lp): [string, number] => [lp.token ?? "", lp.logprob ?? 0]
        )
    );
    return { text, tokens, positionLogprobs };
  }
}

// ---------------------------------------------------------------------------
// Score extraction (logprob path, NO fallback)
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

export function extractScoreStrict(
  text: string,
  tokens: string[] | null,
  positionLogprobs: Array<Array<[string, number]>> | null,
  tag: string
): number {
  const validTokens = SCALE.validTokens;
  const tagLp = findTagLogprobs(tokens, positionLogprobs, tag);
  const probs: Record<number, number> = {};

  if (tagLp) {
    for (const [tokStr, logprob] of tagLp) {
      const tok = tokStr.trim();
      if (tok in validTokens) {
        const val = validTokens[tok];
        const p = Math.exp(logprob);
        probs[val] = Math.max(probs[val] ?? 0, p);
      }
    }
  }

  const probEntries = Object.entries(probs);
  if (probEntries.length > 0) {
    const uniqueVals = [...new Set(Object.values(validTokens))].sort(
      (a, b) => a - b
    );
    const minVal = uniqueVals[0];
    const maxVal = uniqueVals[uniqueVals.length - 1];
    const totalP = Object.values(probs).reduce((s, p) => s + p, 0);
    const expected =
      probEntries.reduce((s, [v, p]) => s + Number(v) * p, 0) / totalP;
    return maxVal > minVal
      ? (expected - minVal) / (maxVal - minVal)
      : 0.5;
  }

  // DEVIATION (constitution VI scope note): source returns 0.5 here;
  // we throw instead.
  throw new ScoreExtractionError(
    `no valid score tokens at tag ${tag} (logprob path empty)`
  );
}

// ---------------------------------------------------------------------------
// Pairwise prompt + scoring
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

export async function scorePairCriterion(
  client: GoogleGenAI,
  problem: string,
  traceA: string,
  traceB: string,
  criterion: Criterion,
  groundTruthNote: string
): Promise<[number, number]> {
  const prompt = createPromptForCriterion(
    problem,
    traceA,
    traceB,
    criterion,
    groundTruthNote
  );
  const { text, tokens, positionLogprobs } = await callGemini(client, prompt);
  const sa = extractScoreStrict(text, tokens, positionLogprobs, "<score_A>");
  const sb = extractScoreStrict(text, tokens, positionLogprobs, "<score_B>");
  return [sa, sb];
}

// ---------------------------------------------------------------------------
// Batch scoring (no try/catch -> 0.5 fallback; errors propagate)
// ---------------------------------------------------------------------------

export async function scoreAllTrials(
  client: GoogleGenAI,
  tasks: Record<string, Trial[]>,
  swingTasks: string[],
  criteria: Criterion[],
  groundTruthNote: string,
  nReps: number,
  cache: Record<string, { scoreI: number; scoreJ: number }> = {}
): Promise<Record<string, { scoreI: number; scoreJ: number }>> {
  const cached = { ...cache };

  const jobs: Array<{
    key: string;
    trialI: Trial;
    trialJ: Trial;
    crit: Criterion;
  }> = [];

  for (const taskName of swingTasks) {
    const trials = tasks[taskName];
    const n = trials.length;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        for (const crit of criteria) {
          for (let rep = 0; rep < nReps; rep++) {
            const key = `${crit.id}|${taskName}|${i},${j}|${rep}`;
            if (!(key in cached)) {
              jobs.push({ key, trialI: trials[i], trialJ: trials[j], crit });
            }
          }
        }
      }
    }
  }

  // DEVIATION: source catches per-pair exceptions and writes 0.5/0.5.
  // We let errors propagate (constitution no-fallback).
  const results = await Promise.all(
    jobs.map(async (job) => {
      const [sa, sb] = await scorePairCriterion(
        client,
        job.trialI.problem,
        job.trialI.trace,
        job.trialJ.trace,
        job.crit,
        groundTruthNote
      );
      return { key: job.key, scoreI: sa, scoreJ: sb };
    })
  );

  for (const r of results) {
    cached[r.key] = { scoreI: r.scoreI, scoreJ: r.scoreJ };
  }

  return cached;
}

// ---------------------------------------------------------------------------
// Tournament selection
// ---------------------------------------------------------------------------

export function selectBest(
  tasks: Record<string, Trial[]>,
  swingTasks: string[],
  scores: Record<string, { scoreI: number; scoreJ: number }>,
  criteriaIds: string[],
  nReps = 1,
  repIdx: number | null = null
): Record<string, { idx: number; trial: string; reward: number }> {
  const selections: Record<string, { idx: number; trial: string; reward: number }> = {};

  for (const taskName of swingTasks) {
    const trials = tasks[taskName];
    const n = trials.length;
    const wins = new Array(n).fill(0);

    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        let siSum = 0;
        let sjSum = 0;
        let count = 0;

        for (const cid of criteriaIds) {
          const reps =
            repIdx !== null
              ? [repIdx]
              : Array.from({ length: nReps }, (_, k) => k);
          for (const rep of reps) {
            const key = `${cid}|${taskName}|${i},${j}|${rep}`;
            const entry = scores[key] ?? { scoreI: 0.5, scoreJ: 0.5 };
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
    };
  }

  return selections;
}

// ---------------------------------------------------------------------------
// Call-chain trace (5 stages, spec FR-008)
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
// Call record (spec FR-003/FR-004)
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

let recordsDir = "records";
const recordsFile = "call_records.jsonl";

export function setRecordsDir(dir: string): void {
  recordsDir = dir;
}

export function getRecordsDir(): string {
  return recordsDir;
}

function recordsPath(): string {
  return join(recordsDir, recordsFile);
}

export function saveRecord(record: CallRecord): void {
  mkdirSync(recordsDir, { recursive: true });
  appendFileSync(recordsPath(), JSON.stringify(record) + "\n", "utf-8");
}

export function loadRecord(recordId: string): CallRecord {
  if (!existsSync(recordsPath())) {
    throw new Error(`record not found: ${recordId}`);
  }
  const lines = readFileSync(recordsPath(), "utf-8").split("\n");
  for (const line of lines) {
    if (!line.trim()) continue;
    const rec = JSON.parse(line) as CallRecord;
    if (rec.recordId === recordId) return rec;
  }
  throw new Error(`record not found: ${recordId}`);
}

// ---------------------------------------------------------------------------
// extractScoreWithProbs (returns score + probs for recording)
// ---------------------------------------------------------------------------

export function extractScoreWithProbs(
  text: string,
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
        const p = Math.exp(logprob);
        probs[val] = Math.max(probs[val] ?? 0, p);
      }
    }
  }

  const probEntries = Object.entries(probs);
  if (probEntries.length > 0) {
    const uniqueVals = [...new Set(Object.values(validTokens))].sort(
      (a, b) => a - b
    );
    const minVal = uniqueVals[0];
    const maxVal = uniqueVals[uniqueVals.length - 1];
    const totalP = Object.values(probs).reduce((s, p) => s + p, 0);
    const expected =
      probEntries.reduce((s, [v, p]) => s + Number(v) * p, 0) / totalP;
    const score =
      maxVal > minVal ? (expected - minVal) / (maxVal - minVal) : 0.5;
    const probsStr: Record<string, number> = {};
    for (const [k, v] of probEntries) {
      probsStr[k] = v;
    }
    return { score, probs: probsStr };
  }

  throw new ScoreExtractionError(
    `no valid score tokens at tag ${tag} (logprob path empty)`
  );
}

// ---------------------------------------------------------------------------
// scorePairCriterionTracked (5-stage trace + record persistence)
// ---------------------------------------------------------------------------

export interface TrackedScoreResult {
  scoreA: number;
  scoreB: number;
  trace: CallChainTrace;
  record: CallRecord;
}

export async function scorePairCriterionTracked(
  client: LLMClient,
  problem: string,
  traceA: string,
  traceB: string,
  criterion: Criterion,
  groundTruthNote: string,
  options?: {
    maxPromptChars?: number;
  }
): Promise<TrackedScoreResult> {
  const trace = createTrace();
  const maxChars = options?.maxPromptChars;
  let truncated = false;

  let p = problem,
    ta = traceA,
    tb = traceB;
  const notes: string[] = [];
  if (maxChars !== undefined) {
    if (p.length > maxChars) {
      p = p.slice(0, maxChars);
      notes.push("problem truncated");
      truncated = true;
    }
    if (ta.length > maxChars) {
      ta = ta.slice(0, maxChars);
      notes.push("traceA truncated");
      truncated = true;
    }
    if (tb.length > maxChars) {
      tb = tb.slice(0, maxChars);
      notes.push("traceB truncated");
      truncated = true;
    }
  }
  let prompt: string;
  try {
    prompt = createPromptForCriterion(p, ta, tb, criterion, groundTruthNote);
    markStage(trace, "prompt_construction", "ran", notes.join("; "));
    console.log(`[verifier] stage 1/5 prompt_construction: ran (${prompt.length} chars)${truncated ? " [truncated]" : ""}`);
  } catch (e) {
    markStage(trace, "prompt_construction", "failed", String(e));
    console.error(`[verifier] stage 1/5 prompt_construction: FAILED - ${e}`);
    throw e;
  }

  let text: string,
    tokens: string[] | null,
    positionLogprobs: Array<Array<[string, number]>> | null;
  try {
    const resp = await client.callModel(prompt);
    text = resp.text;
    tokens = resp.tokens;
    positionLogprobs = resp.positionLogprobs;
    markStage(trace, "scoring_service_call", "ran");
    console.log(`[verifier] stage 2/5 scoring_service_call: ran (response ${text.length} chars, ${tokens?.length ?? 0} tokens)`);
  } catch (e) {
    markStage(trace, "scoring_service_call", "failed", String(e));
    console.error(`[verifier] stage 2/5 scoring_service_call: FAILED - ${e}`);
    throw e;
  }

  let scoreA: number,
    probsA: Record<string, number>,
    scoreB: number,
    probsB: Record<string, number>;
  try {
    markStage(trace, "probability_extraction", "ran");
    const ra = extractScoreWithProbs(text, tokens, positionLogprobs, "<score_A>");
    const rb = extractScoreWithProbs(text, tokens, positionLogprobs, "<score_B>");
    scoreA = ra.score;
    probsA = ra.probs;
    scoreB = rb.score;
    probsB = rb.probs;
    markStage(trace, "expected_score_computation", "ran");
    console.log(`[verifier] stage 3/5 probability_extraction: ran (A: ${Object.keys(probsA).length} tokens, B: ${Object.keys(probsB).length} tokens)`);
    console.log(`[verifier] stage 4/5 expected_score_computation: ran (scoreA=${scoreA.toFixed(4)}, scoreB=${scoreB.toFixed(4)})`);
  } catch (e) {
    markStage(trace, "probability_extraction", "failed", String(e));
    console.error(`[verifier] stage 3/5 probability_extraction: FAILED - ${e}`);
    throw e;
  }

  const record: CallRecord = {
    recordId: randomUUID(),
    prompt,
    rawResponse: text,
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
  console.log(`[verifier] stage 5/5 reporting: ran (recordId=${record.recordId}, persisted to ${recordsPath()})`);

  return { scoreA, scoreB, trace, record };
}

// ---------------------------------------------------------------------------
// scoreAllTrialsTracked (batch + cache-hit/fresh marking)
// ---------------------------------------------------------------------------

export interface TrackedBatchResult {
  scores: Record<string, { scoreI: number; scoreJ: number }>;
  traces: Array<{
    key: string;
    cacheStatus: string;
    recordId: string;
    trace?: CallChainTrace;
  }>;
  summary: { freshCalls: number; cacheHits: number; errors: number };
}

export async function scoreAllTrialsTracked(
  client: LLMClient,
  tasks: Record<string, Trial[]>,
  swingTasks: string[],
  criteria: Criterion[],
  groundTruthNote: string,
  nReps: number,
  cache: Record<string, { scoreI: number; scoreJ: number }> = {}
): Promise<TrackedBatchResult> {
  const cached = { ...cache };
  const traces: TrackedBatchResult["traces"] = [];
  let freshCalls = 0;
  let cacheHits = 0;

  const allKeys: Array<{
    key: string;
    trialI: Trial;
    trialJ: Trial;
    crit: Criterion;
  }> = [];
  for (const taskName of swingTasks) {
    const trials = tasks[taskName];
    const n = trials.length;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        for (const crit of criteria) {
          for (let rep = 0; rep < nReps; rep++) {
            const key = `${crit.id}|${taskName}|${i},${j}|${rep}`;
            allKeys.push({ key, trialI: trials[i], trialJ: trials[j], crit });
          }
        }
      }
    }
  }

  const freshJobs: typeof allKeys = [];
  for (const item of allKeys) {
    if (item.key in cached) {
      cacheHits++;
      const record: CallRecord = {
        recordId: randomUUID(),
        prompt: "(served from cache)",
        rawResponse: "(served from cache)",
        extractedProbabilities: { scoreA: {}, scoreB: {} },
        computedScoreA: cached[item.key].scoreI,
        computedScoreB: cached[item.key].scoreJ,
        timestamp: new Date().toISOString(),
        cacheStatus: "cache-hit",
        callChainTrace: createTrace(),
        truncated: false,
      };
      saveRecord(record);
      traces.push({
        key: item.key,
        cacheStatus: "cache-hit",
        recordId: record.recordId,
      });
    } else {
      freshJobs.push(item);
    }
  }

  if (cacheHits > 0) {
    console.log(`[verifier] batch: ${cacheHits} cache-hits, ${freshJobs.length} fresh calls to make`);
  }

  const results = await Promise.all(
    freshJobs.map(async (job) => {
      const { scoreA, scoreB, trace, record } = await scorePairCriterionTracked(
        client,
        job.trialI.problem,
        job.trialI.trace,
        job.trialJ.trace,
        job.crit,
        groundTruthNote
      );
      return {
        key: job.key,
        scoreI: scoreA,
        scoreJ: scoreB,
        trace,
        recordId: record.recordId,
      };
    })
  );

  for (const r of results) {
    cached[r.key] = { scoreI: r.scoreI, scoreJ: r.scoreJ };
    freshCalls++;
    traces.push({
      key: r.key,
      cacheStatus: "fresh-call",
      recordId: r.recordId,
      trace: r.trace,
    });
  }

  console.log(`[verifier] batch done: ${freshCalls} fresh, ${cacheHits} cache-hit, records at ${recordsPath()}`);

  return {
    scores: cached,
    traces,
    summary: { freshCalls, cacheHits, errors: 0 },
  };
}
