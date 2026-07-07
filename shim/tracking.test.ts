/**
 * Tracking test: CallChainTrace + CallRecord + persistence + tracked scoring.
 *
 * Verifies the plugin can audit each model call's effect (spec FR-003,
 * FR-004, FR-008, SC-002): every scoring call produces a traceable
 * record with prompt, response, probabilities, score, timestamp.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createTrace,
  markStage,
  STAGE_NAMES,
  extractScoreWithProbs,
  saveRecord,
  loadRecord,
  setRecordsDir,
  scorePairCriterionTracked,
  type CallRecord,
} from "./verifier.js";

const TAG_A = "<score_A>";
const TAG_B = "<score_B>";

function lp(token: string, p: number): [string, number] {
  return [token, Math.log(p)];
}

function fakeResponse() {
  const text = "<score_A>A</score_A><score_B>B</score_B>";
  const tokens = [TAG_A, "A", "</score_A>", TAG_B, "B", "</score_B>"];
  const positionLogprobs: Array<Array<[string, number]>> = [
    [],
    [lp("A", 0.9), lp("B", 0.1)],
    [],
    [],
    [lp("B", 0.8), lp("C", 0.2)],
    [],
  ];
  return { text, tokens, positionLogprobs };
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "olv-test-"));
  setRecordsDir(tmpDir);
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("CallChainTrace", () => {
  it("creates trace with 5 stages all pending", () => {
    const trace = createTrace();
    expect(Object.keys(trace.stages)).toHaveLength(5);
    for (const name of STAGE_NAMES) {
      expect(trace.stages[name].status).toBe("pending");
    }
  });

  it("marks stage ran with detail", () => {
    const trace = createTrace();
    markStage(trace, "prompt_construction", "ran", "ok");
    expect(trace.stages.prompt_construction.status).toBe("ran");
    expect(trace.stages.prompt_construction.detail).toBe("ok");
  });
});

describe("extractScoreWithProbs", () => {
  it("returns score + probs dict", () => {
    const resp = fakeResponse();
    const { score, probs } = extractScoreWithProbs(
      resp.text,
      resp.tokens,
      resp.positionLogprobs,
      TAG_A
    );
    expect(score).toBeGreaterThanOrEqual(0);
    expect(score).toBeLessThanOrEqual(1);
    expect(Object.keys(probs).length).toBeGreaterThan(0);
  });
});

describe("CallRecord persistence", () => {
  it("saveRecord + loadRecord round-trip", () => {
    const record: CallRecord = {
      recordId: "test-rec-1",
      prompt: "test prompt",
      rawResponse: "test response",
      extractedProbabilities: { scoreA: { "20": 0.9 }, scoreB: { "19": 0.1 } },
      computedScoreA: 0.95,
      computedScoreB: 0.30,
      timestamp: "2026-07-06T20:00:00Z",
      cacheStatus: "fresh-call",
      callChainTrace: createTrace(),
      truncated: false,
    };
    saveRecord(record);
    const loaded = loadRecord("test-rec-1");
    expect(loaded.recordId).toBe("test-rec-1");
    expect(loaded.prompt).toBe("test prompt");
    expect(loaded.computedScoreA).toBe(0.95);
    expect(loaded.cacheStatus).toBe("fresh-call");
  });

  it("loadRecord throws on not found", () => {
    expect(() => loadRecord("nonexistent")).toThrow();
  });
});

describe("scorePairCriterionTracked", () => {
  it("returns scores + 5-stage trace all ran + persisted record", async () => {
    const resp = fakeResponse();
    const criterion = { id: "c1", name: "C1", description: "desc" };
    const mockClient: import("./verifier.js").LLMClient = {
      callModel: async () => resp,
    };
    const result = await scorePairCriterionTracked(
      mockClient,
      "problem",
      "traceA",
      "traceB",
      criterion,
      "note"
    );

    expect(result.scoreA).toBeGreaterThanOrEqual(0);
    expect(result.scoreA).toBeLessThanOrEqual(1);
    expect(result.scoreB).toBeGreaterThanOrEqual(0);
    expect(result.scoreB).toBeLessThanOrEqual(1);

    // All 5 stages ran
    for (const name of STAGE_NAMES) {
      expect(result.trace.stages[name].status).toBe("ran");
    }

    // Record persisted and loadable
    const loaded = loadRecord(result.record.recordId);
    expect(loaded.prompt).toContain("problem");
    expect(loaded.rawResponse).toBe(resp.text);
    expect(loaded.computedScoreA).toBe(result.scoreA);
    expect(loaded.cacheStatus).toBe("fresh-call");
  });
});
