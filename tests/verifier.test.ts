/**
 * Pins extractScore / extractScoreWithProbs numeric behavior.
 *
 * These fixtures mirror the original Python test_score_extraction.py so
 * the port stays numerically identical. Note the deliberate divergence:
 * a missing logprob path throws instead of silently returning 0.5.
 */
import { describe, it, expect } from "vitest";
import {
  chatCompletionsUrl,
  createPromptForCriterion,
  extractScore,
  extractScoreWithProbs,
  GRANULARITY,
  providerConfigFromEnv,
  SCALE,
  ScoreExtractionError,
} from "../src/verifier.js";

const TAG = "<score_A>";

function lp(token: string, p: number): [string, number] {
  return [token, Math.log(p)];
}

describe("extractScore", () => {
  it("normalizes known logprobs to [0,1]", () => {
    const tokens = [TAG, "A"];
    const positionLogprobs: Array<Array<[string, number]>> = [
      [],
      [lp("A", 0.8), lp("B", 0.2)],
    ];
    const score = extractScore(tokens, positionLogprobs, TAG);
    const expected = (20 * 0.8 + 19 * 0.2 - 1) / (20 - 1);
    expect(Math.abs(score - expected)).toBeLessThan(1e-9);
  });

  it("throws on no valid score tokens (no 0.5 fallback)", () => {
    expect(() =>
      extractScore([TAG, "Z"], [[], [lp("Z", 0.9)]], TAG)
    ).toThrow(ScoreExtractionError);
  });

  it("throws on empty logprob path", () => {
    expect(() => extractScore([TAG], [[]], TAG)).toThrow(ScoreExtractionError);
  });

  it("reports the probability distribution it used", () => {
    const { score, probs } = extractScoreWithProbs(
      [TAG, "A"],
      [[], [lp("A", 0.8), lp("B", 0.2)]],
      TAG
    );
    expect(Object.keys(probs).sort()).toEqual(["19", "20"]);
    expect(probs["20"]).toBeCloseTo(0.8, 10);
    expect(score).toBeGreaterThan(0.9);
  });
});

describe("chatCompletionsUrl", () => {
  it("appends /v1/chat/completions to a bare host", () => {
    expect(chatCompletionsUrl("https://api.deepseek.com")).toBe(
      "https://api.deepseek.com/v1/chat/completions"
    );
  });

  it("does not duplicate an existing version segment", () => {
    expect(chatCompletionsUrl("https://api.openai.com/v1")).toBe(
      "https://api.openai.com/v1/chat/completions"
    );
    expect(chatCompletionsUrl("https://host/v1/")).toBe(
      "https://host/v1/chat/completions"
    );
  });
});

describe("providerConfigFromEnv", () => {
  it("lets explicit overrides win over the environment", () => {
    const cfg = providerConfigFromEnv({
      provider: "openai-compatible",
      model: "deepseek-chat",
      baseUrl: "https://api.deepseek.com",
    });
    expect(cfg.provider).toBe("openai-compatible");
    expect(cfg.model).toBe("deepseek-chat");
  });
});

describe("SCALE", () => {
  it("is a 20-point A-T scale, case-insensitive", () => {
    expect(GRANULARITY).toBe(20);
    expect(Object.keys(SCALE.validTokens)).toHaveLength(40);
    expect(SCALE.validTokens.A).toBe(20);
    expect(SCALE.validTokens.T).toBe(1);
    expect(SCALE.validTokens.a).toBe(20);
    expect(SCALE.validTokens.t).toBe(1);
  });
});

describe("createPromptForCriterion", () => {
  it("includes the task, both trajectories, the criterion and the answer tags", () => {
    const prompt = createPromptForCriterion(
      "TASK_TEXT",
      "TRACE_A_TEXT",
      "TRACE_B_TEXT",
      { id: "c1", name: "CRIT_NAME", description: "CRIT_DESC" },
      "GT_NOTE"
    );
    for (const needle of [
      "TASK_TEXT",
      "TRACE_A_TEXT",
      "TRACE_B_TEXT",
      "CRIT_NAME",
      "CRIT_DESC",
      "GT_NOTE",
      "<score_A>",
      "<score_B>",
    ]) {
      expect(prompt).toContain(needle);
    }
  });
});
