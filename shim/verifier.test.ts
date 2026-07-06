/**
 * Contract test: pin extractScoreStrict behavior (TS port parity).
 *
 * Constitution V (Test-First): these tests pin the TS port against the
 * same fixtures used by the Python test_score_extraction.py, asserting
 * numeric parity. Constitution VI scope note: the strict extractor
 * throws instead of returning 0.5 (source divergence).
 */
import { describe, it, expect } from "vitest";
import {
  extractScoreStrict,
  ScoreExtractionError,
} from "./verifier.js";

const TAG = "<score_A>";

function lp(token: string, p: number): [string, number] {
  return [token, Math.log(p)];
}

describe("extractScoreStrict", () => {
  it("normalizes known logprobs to [0,1]", () => {
    const tokens = [TAG, "A"];
    const positionLogprobs: Array<Array<[string, number]>> = [
      [],
      [lp("A", 0.8), lp("B", 0.2)],
    ];
    const score = extractScoreStrict("", tokens, positionLogprobs, TAG);
    const expected = (20 * 0.8 + 19 * 0.2 - 1) / (20 - 1);
    expect(Math.abs(score - expected)).toBeLessThan(1e-9);
  });

  it("throws on no valid score tokens (no 0.5 fallback)", () => {
    const tokens = [TAG, "Z"];
    const positionLogprobs: Array<Array<[string, number]>> = [
      [],
      [lp("Z", 0.9)],
    ];
    expect(() =>
      extractScoreStrict("", tokens, positionLogprobs, TAG)
    ).toThrow(ScoreExtractionError);
  });

  it("throws on empty logprob path", () => {
    const tokens = [TAG];
    const positionLogprobs: Array<Array<[string, number]>> = [[]];
    expect(() =>
      extractScoreStrict("", tokens, positionLogprobs, TAG)
    ).toThrow(ScoreExtractionError);
  });
});
