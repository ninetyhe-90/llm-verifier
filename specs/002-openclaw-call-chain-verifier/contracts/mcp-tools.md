# MCP Tool Contracts: OpenClaw LLM Call-Chain Verifier

**Feature**: 002-openclaw-call-chain-verifier
**Date**: 2026-07-06

The Python verifier is exposed to OpenClaw as an MCP server with two
tools: `score` (run the call chain for one pair/criterion/rep and return
the score + trace) and `select` (run the full tournament over N
candidate trajectories and return the winner). Schemas are the single
source of truth implemented in `scripts/contracts.py`; OpenClaw consumes
them via the MCP protocol.

## Transport

- **Transport**: stdio (OpenClaw spawns `uv run python scripts/mcp_server.py`
  as a child process).
- **No HTTP port**: a local plugin does not allocate ports.

## Tool: `score`

Score a single (trial_i, trial_j) pair on one criterion, executing the
full call chain (prompt -> scoring service -> logprob extraction ->
expected score -> record). Returns the computed scores and the call
record.

### Input

```json
{
  "problem": "string -- task description",
  "trace_i": "string -- formatted trajectory of trial i",
  "trace_j": "string -- formatted trajectory of trial j",
  "criterion": {
    "id": "string",
    "name": "string",
    "description": "string"
  },
  "ground_truth_note": "string",
  "cache_key": "string -- composite key {crit_id}|{task}|{i},{j}|{rep}",
  "use_cache": "boolean -- if true, return cached score without calling the service (default true)"
}
```

### Output (success)

```json
{
  "score_i": "float in [0,1] -- normalized expected score for trial i",
  "score_j": "float in [0,1] -- normalized expected score for trial j",
  "cache_status": "string -- 'fresh' | 'cache-hit'",
  "call_record": {
    "cache_key": "string",
    "prompt": "string",
    "raw_response": "string",
    "extracted_probs": "object<number, number>",
    "computed_scores": {"score_i": "float", "score_j": "float"},
    "timestamp": "string -- ISO 8601 UTC",
    "cache_status": "string"
  },
  "trace": {
    "stages": [
      {"name": "prompt_construction", "status": "ran"},
      {"name": "scoring_service_call", "status": "ran"},
      {"name": "probability_extraction", "status": "ran"},
      {"name": "expected_score_computation", "status": "ran"},
      {"name": "result_reporting", "status": "ran"}
    ]
  }
}
```

### Output (error)

No fallback score is returned. The tool raises an MCP error:

```json
{
  "error": {
    "code": "string -- e.g. 'SCORING_SERVICE_FAILED' | 'NO_VALID_PROBS' | 'CACHE_CORRUPT'",
    "message": "string -- identifies the failing stage and cache_key",
    "failing_stage": "string -- one of the stage names",
    "cache_key": "string"
  }
}
```

Error codes:
- `SCORING_SERVICE_FAILED` — the Gemini/Vertex call raised.
- `NO_VALID_PROBS` — no valid score tokens at the anchor position.
- `CACHE_CORRUPT` — cache file unreadable; re-score from scratch.
- `INPUT_TOO_LONG` — prompt exceeds the model limit after truncation
  policy applied; the call is still made with truncation and the record
  flags it (not an error unless truncation yields empty input).

### Stage semantics

- `prompt_construction` — `create_prompt_for_criterion` (source).
- `scoring_service_call` — `call_gemini` (source), wrapped by
  `call_tracker` to record prompt/response/probs.
- `probability_extraction` — `extract_score` (source), wrapped to
  record `extracted_probs`.
- `expected_score_computation` — normalization inside `extract_score`
  (source); recorded as `computed_scores`.
- `result_reporting` — write the `CallRecord` to disk + return.

## Tool: `select`

Run the round-robin tournament over N candidate trajectories for one
task, scoring every (pair, criterion, rep) and returning the winner.
This consumes `score` internally (or the batch equivalent
`score_all_trials_tracked`).

### Input

```json
{
  "task_name": "string",
  "trials": [
    {"trial_name": "string", "reward": "int 0|1", "problem": "string", "trace": "string"}
  ],
  "criteria": [
    {"id": "string", "name": "string", "description": "string"}
  ],
  "ground_truth_note": "string",
  "n_reps": "int -- independent verifications per (pair, criterion) (default 4)",
  "max_workers": "int -- concurrency for scoring calls (default 50)",
  "run_id": "string -- namespaces records/ and cache for this run"
}
```

### Output (success)

```json
{
  "task_name": "string",
  "winner": {
    "idx": "int -- winning trial index",
    "trial_name": "string",
    "reward": "int -- ground-truth, for Pass@1/Oracle reporting only"
  },
  "wins": "list<float> -- win count per trial (ties count 0.5)",
  "trace": {
    "stages": ["...same stage list as score, with detail counts..."],
    "summary": {
      "total_calls": "int",
      "fresh_calls": "int",
      "cache_hit_calls": "int",
      "error_calls": "int"
    }
  },
  "records_path": "string -- path to records/<run-id>/*.jsonl"
}
```

### Output (error)

If any scoring call fails and `collect_errors` is false (default), the
tool raises an MCP error aggregating all failures:

```json
{
  "error": {
    "code": "BATCH_SCORING_FAILED",
    "message": "string -- N of M calls failed",
    "failures": [
      {"cache_key": "string", "error": "string"}
    ],
    "records_path": "string -- partial records still written"
  }
}
```

No fallback winner is returned. If `collect_errors` were true (an
explicit opt-in not exposed via this tool by default), failing pairs
would be excluded from the tournament and reported in `trace.summary`.

## Schema Versioning

- Schemas live in `scripts/contracts.py` as the single source of truth.
- The TS shim's `manifest.json` declares the MCP tool schema version.
- A breaking schema change requires a ClawHub package version bump
  (constitution Governance: MAJOR for protocol break).

## Security

- API key (Gemini/Vertex) is read from environment variables by
  `create_gemini_client` (source); the MCP server never accepts a key
  as tool input.
- No network egress beyond the configured scoring-model endpoint.
- `trace` and `call_record` MUST NOT include the API key (the source
  never logs it; the wrapper preserves this).
