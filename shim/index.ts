/**
 * OpenClaw plugin entry point (constitution IV: Protocol Compliance).
 *
 * Uses definePluginEntry from openclaw/plugin-sdk/plugin-entry per the
 * building-plugins specification (https://docs.openclaw.ai/zh-CN/plugins/building-plugins).
 * Registers two tools: `score` (US1/US2) and `select` (US3).
 */
import { Type, type Static } from "typebox";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import {
  createGeminiClient,
  selectBest,
  scoreAllTrials,
  scorePairCriterion,
  type Criterion,
  type Trial,
} from "./verifier.js";

const ScoreParams = Type.Object({
  problem: Type.String({ description: "Task description" }),
  traceA: Type.String({ description: "Trajectory A text" }),
  traceB: Type.String({ description: "Trajectory B text" }),
  criterion: Type.Object({
    id: Type.String(),
    name: Type.String(),
    description: Type.String(),
  }),
  groundTruthNote: Type.String(),
});
type ScoreParams = Static<typeof ScoreParams>;

const SelectParams = Type.Object({
  taskName: Type.String(),
  trials: Type.Array(
    Type.Object({
      trialName: Type.String(),
      reward: Type.Number(),
      problem: Type.String(),
      trace: Type.String(),
    })
  ),
  criteria: Type.Array(
    Type.Object({
      id: Type.String(),
      name: Type.String(),
      description: Type.String(),
    })
  ),
  groundTruthNote: Type.String(),
  nReps: Type.Optional(Type.Number()),
});
type SelectParams = Static<typeof SelectParams>;

export default definePluginEntry({
  id: "openclaw-llm-verifier",
  name: "LLM-as-a-Verifier",
  description:
    "Call-chain verification with logprob-based scoring, per-call " +
    "tracking, and cached re-scoring.",

  register(api) {
    let client: ReturnType<typeof createGeminiClient> | null = null;

    function getClient() {
      if (!client) {
        client = createGeminiClient();
      }
      return client;
    }

    api.registerTool({
      name: "score",
      label: "Score",
      description:
        "Score a trajectory pair on one criterion. Returns normalized " +
        "scoreA, scoreB in [0,1] derived from Gemini logprobs.",
      parameters: ScoreParams,
      async execute(
        _toolCallId: string,
        params: ScoreParams,
        _signal?: AbortSignal,
        _onUpdate?: unknown
      ) {
        const c = getClient();
        const [scoreA, scoreB] = await scorePairCriterion(
          c,
          params.problem,
          params.traceA,
          params.traceB,
          params.criterion as Criterion,
          params.groundTruthNote
        );
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({ scoreA, scoreB }),
            },
          ],
          details: { scoreA, scoreB },
        };
      },
    });

    api.registerTool({
      name: "select",
      label: "Select",
      description:
        "Select the best trial via round-robin tournament scoring. " +
        "Batch-scores all pairs on all criteria, then picks the trial " +
        "with the most wins.",
      parameters: SelectParams,
      async execute(
        _toolCallId: string,
        params: SelectParams,
        _signal?: AbortSignal,
        _onUpdate?: unknown
      ) {
        const c = getClient();
        const nReps = params.nReps ?? 4;
        const tasks: Record<string, Trial[]> = {
          [params.taskName]: params.trials as Trial[],
        };
        const criteria = params.criteria as Criterion[];

        const scores = await scoreAllTrials(
          c,
          tasks,
          [params.taskName],
          criteria,
          params.groundTruthNote,
          nReps
        );

        const sel = selectBest(
          tasks,
          [params.taskName],
          scores,
          criteria.map((cr) => cr.id),
          nReps
        );

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                bestTrial: sel[params.taskName].trial,
                scores,
              }),
            },
          ],
          details: {
            bestTrial: sel[params.taskName].trial,
            scores,
          },
        };
      },
    });
  },
});
