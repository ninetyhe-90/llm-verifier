/**
 * Integration test: score/select tool execute with mocked Gemini.
 *
 * T043: assert scorePairCriterion produces correct normalized scores
 * from synthetic logprob fixtures. T044: cache reuse - scoreAllTrials
 * with pre-filled cache makes zero fresh calls.
 *
 * Constitution V (Test-First): pins the scoring path using synthetic
 * logprob fixtures (no live Gemini calls).
 */
import { describe, it, expect } from "vitest";
import {
  GRANULARITY,
  SCALE,
  extractScoreStrict,
  scoreAllTrials,
  selectBest,
  type Criterion,
  type Trial,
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

const criterion: Criterion = {
  id: "c1",
  name: "C1",
  description: "desc",
};

describe("scorePairCriterion numeric parity", () => {
  it("extracts normalized [0,1] scores from logprob fixtures", () => {
    const resp = fakeResponse();
    const sa = extractScoreStrict(
      resp.text,
      resp.tokens,
      resp.positionLogprobs,
      TAG_A
    );
    const sb = extractScoreStrict(
      resp.text,
      resp.tokens,
      resp.positionLogprobs,
      TAG_B
    );
    expect(sa).toBeGreaterThanOrEqual(0);
    expect(sa).toBeLessThanOrEqual(1);
    expect(sb).toBeGreaterThanOrEqual(0);
    expect(sb).toBeLessThanOrEqual(1);

    const expectedA = (20 * 0.9 + 19 * 0.1 - 1) / (20 - 1);
    expect(Math.abs(sa - expectedA)).toBeLessThan(1e-9);
  });
});

describe("scoreAllTrials cache reuse", () => {
  it("pre-filled cache -> zero fresh calls, scores reused", async () => {
    const trials: Trial[] = [
      { trialName: "a", reward: 0, problem: "p", trace: "x" },
      { trialName: "b", reward: 1, problem: "p", trace: "y" },
    ];
    const tasks: Record<string, Trial[]> = { t1: trials };
    const criteria: Criterion[] = [criterion];

    const resp = fakeResponse();
    const si = extractScoreStrict(
      resp.text,
      resp.tokens,
      resp.positionLogprobs,
      TAG_A
    );
    const sj = extractScoreStrict(
      resp.text,
      resp.tokens,
      resp.positionLogprobs,
      TAG_B
    );
    const key = "c1|t1|0,1|0";
    const cache: Record<string, { scoreI: number; scoreJ: number }> = {
      [key]: { scoreI: si, scoreJ: sj },
    };

    const fakeClient = new Proxy(
      {},
      {
        get() {
          throw new Error("callGemini should NOT be called on cache hit");
        },
      }
    ) as never;

    const result = await scoreAllTrials(
      fakeClient,
      tasks,
      ["t1"],
      criteria,
      "note",
      1,
      cache
    );

    expect(result[key]).toEqual(cache[key]);
  });
});

describe("selectBest winner", () => {
  it("picks higher-scored trial as winner", () => {
    const trials: Trial[] = [
      { trialName: "a", reward: 0, problem: "p", trace: "x" },
      { trialName: "b", reward: 1, problem: "p", trace: "y" },
    ];
    const tasks: Record<string, Trial[]> = { t1: trials };
    const scores = {
      "c1|t1|0,1|0": { scoreI: 0.9, scoreJ: 0.1 },
    };
    const sel = selectBest(tasks, ["t1"], scores, ["c1"], 1, 0);
    expect(sel.t1.trial).toBe("a");
    expect(sel.t1.idx).toBe(0);
  });
});

describe("SCALE constants", () => {
  it("GRANULARITY is 20", () => {
    expect(GRANULARITY).toBe(20);
  });

  it("SCALE has A-T valid tokens (40 entries: upper + lower)", () => {
    expect(Object.keys(SCALE.validTokens).length).toBe(40);
    expect(SCALE.validTokens["A"]).toBe(20);
    expect(SCALE.validTokens["T"]).toBe(1);
    expect(SCALE.validTokens["a"]).toBe(20);
    expect(SCALE.validTokens["t"]).toBe(1);
  });
});
