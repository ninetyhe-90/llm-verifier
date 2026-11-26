---
name: llm-verifier
description: Pick the best among several candidate solutions, or judge whether one attempt is better than another, with calibrated scores instead of a gut call. Use when the user asks to compare/choose between multiple answers, patches, diffs, agent runs or plans ("which of these is better", "pick the best one", "评估一下哪个方案更好", "best-of-N", "rank these attempts"), when you have generated several candidates yourself and must select one, or when a scoring decision needs to be auditable and reproducible afterwards.
---

# LLM Verifier

Judge candidate work with a judge model's **token probabilities** rather than a
single sampled verdict. Two candidates are always compared head to head on one
explicit criterion at a time; scores are expected values over the judge's score
distribution, normalized to [0,1]. Every call is persisted, so any score can be
re-opened and explained later.

## When to use

- Several candidate patches / answers / plans exist and one must be chosen.
- A reviewer asks *how much* better A is than B, not just which one.
- The decision has to survive scrutiny ("why did you pick this one?").

Do **not** use it to check a single artifact in isolation: this tool is
comparative. With one candidate there is nothing to score against.

## Prerequisites

The `llm-verifier` command must be on PATH (`npm i -g llm-verifier`), and a
judge API key must be in the environment. Keys are read from the environment
only; never pass them on the command line.

```
GEMINI_API_KEY=...                     # provider=gemini (default when set)
LLM_VERIFIER_API_KEY=...               # provider=openai-compatible
LLM_VERIFIER_PROVIDER=openai-compatible
LLM_VERIFIER_MODEL=deepseek-chat
LLM_VERIFIER_BASE_URL=https://api.deepseek.com
```

Check availability first: `llm-verifier --version`. If it is missing or no key
is set, say so plainly and fall back to a normal review; do not fabricate
scores.

The judge model must expose top-k logprobs. If a provider does not, the run
fails loudly rather than returning a made-up 0.5.

## Workflow

1. **Write the criteria down first.** Vague criteria produce vague scores. One
   criterion = one dimension, with a description of what good looks like.
2. **Write the input JSON to a file** (traces are long; stdin/argv get unwieldy).
3. **Run the tool** and read the JSON on stdout.
4. **Report the winner with its score spread**, and keep the `recordId` so the
   decision can be audited.

### Compare two candidates

`pair.json`:

```json
{
  "problem": "Fix the race condition in SessionRegistry.close()",
  "traceA": "<what candidate A did: diff, log or answer>",
  "traceB": "<what candidate B did>",
  "criterion": {
    "name": "correctness",
    "description": "Does the change actually remove the race, without breaking existing callers?"
  },
  "groundTruthNote": "Optional: the fix must keep close() idempotent."
}
```

```bash
llm-verifier score --input pair.json --pretty
```

Returns `scoreA`, `scoreB`, `winner`, `recordId` and the 5-stage `trace`.

### Choose the best of N candidates

`trials.json`:

```json
{
  "taskName": "fix-session-race",
  "problem": "Fix the race condition in SessionRegistry.close()",
  "trials": [
    { "trialName": "candidate-1", "trace": "<...>" },
    { "trialName": "candidate-2", "trace": "<...>" },
    { "trialName": "candidate-3", "trace": "<...>" }
  ],
  "criteria": [
    { "name": "correctness", "description": "Does it actually fix the bug?" },
    { "name": "blast-radius", "description": "Does it avoid unrelated changes?" }
  ],
  "nReps": 4
}
```

```bash
llm-verifier select --input trials.json --cache .llm-verifier/scores.json --pretty
```

Every pair is scored on every criterion, `nReps` times; the candidate with the
most pairwise wins is returned as `bestTrial`, with per-candidate `wins`.

**Cost grows fast**: `C(N,2) x criteria x nReps` model calls. Three candidates,
two criteria, `nReps: 4` is 24 calls. Start with `nReps: 1` while iterating and
always pass `--cache`, so a repeated run reuses scores and costs nothing
(`summary.freshCalls` will be 0).

### Explain a past decision

```bash
llm-verifier record <recordId> --pretty
```

Returns the exact prompt sent, the raw judge reply, the probability
distribution over score letters, and the computed scores.

## Reporting results

Report the actual numbers and name the criteria used. A 0.95 vs 0.30 split and
a 0.52 vs 0.48 split are very different conclusions: the second means the judge
could not tell the candidates apart, and should be reported as a tie rather than
dressed up as a winner. If `summary.freshCalls` is 0, say the result came from
cache.
