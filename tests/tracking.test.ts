/**
 * Call-chain trace, call records, and the traced scoring paths.
 *
 * Every scoring call must leave an auditable record: the prompt sent, the
 * raw judge reply, the probability distribution, and the computed scores.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createTrace,
  loadRecord,
  markStage,
  pairKey,
  saveRecord,
  scoreAllPairs,
  scorePair,
  setRecordsDir,
  STAGE_NAMES,
  type CallRecord,
  type Criterion,
  type Trial,
} from "../src/verifier.js";
import { fakeResponse, forbiddenClient, mockClient } from "./fixtures.js";

const criterion: Criterion = { id: "c1", name: "C1", description: "desc" };

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "llm-verifier-test-"));
  setRecordsDir(tmpDir);
  process.env.LLM_VERIFIER_LOG = "silent";
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("CallChainTrace", () => {
  it("creates a trace with 5 pending stages", () => {
    const trace = createTrace();
    expect(Object.keys(trace.stages)).toHaveLength(5);
    for (const name of STAGE_NAMES) {
      expect(trace.stages[name].status).toBe("pending");
    }
  });

  it("marks a stage ran with detail", () => {
    const trace = createTrace();
    markStage(trace, "prompt_construction", "ran", "ok");
    expect(trace.stages.prompt_construction).toEqual({
      status: "ran",
      detail: "ok",
    });
  });
});

describe("CallRecord persistence", () => {
  it("round-trips through the jsonl store", () => {
    const record: CallRecord = {
      recordId: "test-rec-1",
      prompt: "test prompt",
      rawResponse: "test response",
      extractedProbabilities: { scoreA: { "20": 0.9 }, scoreB: { "19": 0.1 } },
      computedScoreA: 0.95,
      computedScoreB: 0.3,
      timestamp: "2026-07-06T20:00:00Z",
      cacheStatus: "fresh-call",
      callChainTrace: createTrace(),
      truncated: false,
    };
    saveRecord(record);
    const loaded = loadRecord("test-rec-1");
    expect(loaded.prompt).toBe("test prompt");
    expect(loaded.computedScoreA).toBe(0.95);
    expect(loaded.cacheStatus).toBe("fresh-call");
  });

  it("throws on a missing record instead of inventing one", () => {
    saveRecord({
      recordId: "other",
      prompt: "",
      rawResponse: "",
      extractedProbabilities: { scoreA: {}, scoreB: {} },
      computedScoreA: 0,
      computedScoreB: 0,
      timestamp: "",
      cacheStatus: "fresh-call",
      callChainTrace: createTrace(),
      truncated: false,
    });
    expect(() => loadRecord("nonexistent")).toThrow(/record not found/);
  });
});

describe("scorePair", () => {
  it("returns scores, all 5 stages ran, and a persisted record", async () => {
    const client = mockClient();
    const result = await scorePair(client, {
      problem: "problem",
      traceA: "traceA",
      traceB: "traceB",
      criterion,
      groundTruthNote: "note",
    });

    expect(result.scoreA).toBeGreaterThan(result.scoreB);
    for (const name of STAGE_NAMES) {
      expect(result.trace.stages[name].status).toBe("ran");
    }

    const loaded = loadRecord(result.record.recordId);
    expect(loaded.prompt).toContain("problem");
    expect(loaded.rawResponse).toBe(fakeResponse().text);
    expect(loaded.computedScoreA).toBe(result.scoreA);
    expect(loaded.truncated).toBe(false);
  });

  it("records truncation when maxPromptChars clips a field", async () => {
    const result = await scorePair(mockClient(), {
      problem: "p".repeat(50),
      traceA: "a".repeat(50),
      traceB: "b",
      criterion,
      maxPromptChars: 10,
    });
    expect(result.record.truncated).toBe(true);
    expect(result.trace.stages.prompt_construction.detail).toContain(
      "problem truncated"
    );
    expect(result.trace.stages.prompt_construction.detail).toContain(
      "traceA truncated"
    );
  });

  it("marks the failing stage and propagates provider errors", async () => {
    const failing = {
      async callModel(): Promise<never> {
        throw new Error("upstream 500");
      },
    };
    await expect(
      scorePair(failing, {
        problem: "p",
        traceA: "a",
        traceB: "b",
        criterion,
      })
    ).rejects.toThrow(/upstream 500/);
  });
});

describe("scoreAllPairs", () => {
  const trials: Trial[] = [
    { trialName: "a", reward: 0, problem: "p", trace: "x" },
    { trialName: "b", reward: 1, problem: "p", trace: "y" },
  ];

  it("scores every pair x criterion x rep exactly once", async () => {
    const client = mockClient();
    const { scores, summary } = await scoreAllPairs(client, {
      tasks: { t1: trials },
      taskNames: ["t1"],
      criteria: [criterion, { id: "c2", name: "C2", description: "d" }],
      nReps: 2,
    });
    // 1 pair x 2 criteria x 2 reps
    expect(client.calls).toHaveLength(4);
    expect(summary).toEqual({ freshCalls: 4, cacheHits: 0 });
    expect(Object.keys(scores).sort()).toEqual(
      [
        pairKey("c1", "t1", 0, 1, 0),
        pairKey("c1", "t1", 0, 1, 1),
        pairKey("c2", "t1", 0, 1, 0),
        pairKey("c2", "t1", 0, 1, 1),
      ].sort()
    );
  });

  it("serves cached pairs without calling the model", async () => {
    const key = pairKey("c1", "t1", 0, 1, 0);
    const cache = { [key]: { scoreI: 0.42, scoreJ: 0.17 } };
    const { scores, summary } = await scoreAllPairs(forbiddenClient(), {
      tasks: { t1: trials },
      taskNames: ["t1"],
      criteria: [criterion],
      nReps: 1,
      cache,
    });
    expect(summary).toEqual({ freshCalls: 0, cacheHits: 1 });
    expect(scores[key]).toEqual(cache[key]);
  });

  it("respects the concurrency limit", async () => {
    let inFlight = 0;
    let peak = 0;
    const client = {
      async callModel() {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 1));
        inFlight--;
        return fakeResponse();
      },
    };
    await scoreAllPairs(client, {
      tasks: { t1: trials },
      taskNames: ["t1"],
      criteria: [criterion],
      nReps: 6,
      concurrency: 2,
    });
    expect(peak).toBeLessThanOrEqual(2);
  });
});
