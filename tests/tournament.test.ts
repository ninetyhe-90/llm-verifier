/**
 * Pins selectBest tournament behavior (port parity with test_tournament.py).
 */
import { describe, it, expect } from "vitest";
import { selectBest, type Trial } from "../src/verifier.js";

function trial(name: string, reward: number): Trial {
  return { trialName: name, reward, problem: "p", trace: "t" };
}

describe("selectBest", () => {
  it("picks the trial with the higher score as winner", () => {
    const tasks: Record<string, Trial[]> = {
      task1: [trial("a", 0), trial("b", 1)],
    };
    const sel = selectBest({
      tasks,
      taskNames: ["task1"],
      scores: { "crit|task1|0,1|0": { scoreI: 0.9, scoreJ: 0.1 } },
      criteriaIds: ["crit"],
      nReps: 1,
      repIdx: 0,
    });
    expect(sel.task1.idx).toBe(0);
    expect(sel.task1.trial).toBe("a");
    expect(sel.task1.wins).toEqual([1, 0]);
  });

  it("splits 0.5/0.5 wins on a tie (deterministic idx 0)", () => {
    const tasks: Record<string, Trial[]> = {
      task1: [trial("a", 0), trial("b", 1)],
    };
    const sel = selectBest({
      tasks,
      taskNames: ["task1"],
      scores: { "crit|task1|0,1|0": { scoreI: 0.5, scoreJ: 0.5 } },
      criteriaIds: ["crit"],
      nReps: 1,
      repIdx: 0,
    });
    expect(sel.task1.idx).toBe(0);
    expect(sel.task1.wins).toEqual([0.5, 0.5]);
  });

  it("averages across criteria and reps before deciding a pair", () => {
    const tasks: Record<string, Trial[]> = {
      t: [trial("a", 0), trial("b", 0)],
    };
    const sel = selectBest({
      tasks,
      taskNames: ["t"],
      scores: {
        "c1|t|0,1|0": { scoreI: 0.1, scoreJ: 0.9 },
        "c2|t|0,1|0": { scoreI: 0.2, scoreJ: 0.9 },
      },
      criteriaIds: ["c1", "c2"],
      nReps: 1,
    });
    expect(sel.t.trial).toBe("b");
  });

  it("rejects an unknown task name instead of guessing", () => {
    expect(() =>
      selectBest({
        tasks: {},
        taskNames: ["missing"],
        scores: {},
        criteriaIds: ["c1"],
      })
    ).toThrow(/unknown task/);
  });
});
