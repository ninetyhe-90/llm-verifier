/**
 * Contract test: pin selectBest tournament behavior (TS port parity).
 *
 * Mirrors the Python test_tournament.py fixtures to assert the TS port
 * produces identical winner selection (constitution III parity).
 */
import { describe, it, expect } from "vitest";
import { selectBest, type Trial } from "./verifier.js";

function trial(name: string, reward: number): Trial {
  return { trialName: name, reward, problem: "p", trace: "t" };
}

describe("selectBest", () => {
  it("picks the trial with the higher score as winner", () => {
    const tasks: Record<string, Trial[]> = {
      task1: [trial("a", 0), trial("b", 1)],
    };
    const scores = {
      "crit|task1|0,1|0": { scoreI: 0.9, scoreJ: 0.1 },
    };
    const sel = selectBest(tasks, ["task1"], scores, ["crit"], 1, 0);
    expect(sel.task1.idx).toBe(0);
    expect(sel.task1.trial).toBe("a");
  });

  it("splits 0.5/0.5 wins on a tie (deterministic idx 0)", () => {
    const tasks: Record<string, Trial[]> = {
      task1: [trial("a", 0), trial("b", 1)],
    };
    const scores = {
      "crit|task1|0,1|0": { scoreI: 0.5, scoreJ: 0.5 },
    };
    const sel = selectBest(tasks, ["task1"], scores, ["crit"], 1, 0);
    expect(sel.task1.idx).toBe(0);
  });
});
