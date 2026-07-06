# Data Model: OpenClaw LLM Call-Chain Verifier

**Feature**: 002-openclaw-call-chain-verifier
**Date**: 2026-07-06

Entities are derived from the feature spec (Key Entities) and the
source data shapes (`scripts/verifier_core.py`). Field names match the
source verbatim (constitution Principle VI).

## Entities

### Criterion

Mirrors the source's criterion dict used by `create_prompt_for_criterion`
and `score_all_trials`.

| Field | Type | Description |
|---|---|---|
| `id` | `str` | Short identifier (e.g., `"specification"`); part of the cache key. |
| `name` | `str` | Human-readable name (e.g., `"Specification Adherence"`). |
| `description` | `str` | Evaluation guideline text injected into the prompt. |

**Validation**: `id` MUST be unique within a criteria list. `id`,
`name`, `description` MUST be non-empty.

### Trial

Mirrors the source's trial dict consumed by `score_all_trials` and
`select_best`.

| Field | Type | Description |
|---|---|---|
| `trial_name` | `str` | Identifier for this candidate run (e.g., `"run1"`). |
| `reward` | `int` | Ground-truth 0/1; used only for Pass@1/Oracle reporting, NOT for scoring. May be 0 when no ground truth is available. |
| `problem` | `str` | Task description text. |
| `trace` | `str` | Formatted agent trajectory text fed to the scorer. |

**Validation**: `trial_name` MUST be unique within a task's trial list.
`problem` and `trace` MUST be non-empty (empty `trace` => error, not a
default score).

### ScoreCacheEntry

Mirrors the source's cached value `{"score_i": ..., "score_j": ...}`.

| Field | Type | Description |
|---|---|---|
| `score_i` | `float` | Normalized [0,1] expected score for trial `i` (the first in the pair). |
| `score_j` | `float` | Normalized [0,1] expected score for trial `j` (the second in the pair). |

**Cache key** (string, source format): `"{crit_id}|{task_name}|{i},{j}|{rep}"`
where `i<j` are trial indices, `rep` is the repetition index.

**Validation**: `score_i`, `score_j` MUST be in [0,1]. A cache entry
MUST NOT be written with a fallback 0.5 on error (constitution
no-fallback); a failing pair produces no cache entry, only an error
record.

### CallRecord

New entity for per-call tracking (spec FR-003/FR-004). One record per
scoring-service call.

| Field | Type | Description |
|---|---|---|
| `cache_key` | `str` | The composite key (same as ScoreCacheEntry key). |
| `prompt` | `str` | Exact prompt submitted to the scoring service. |
| `raw_response` | `str` | Raw text returned by the scoring service. |
| `tokens` | `list[str] \| None` | Chosen tokens at each position (source `tokens`). |
| `position_logprobs` | `list[list[tuple[str, float]]] \| None` | Top-k logprobs per position (source `position_logprobs`). |
| `extracted_probs` | `dict[float, float]` | Valid-token probabilities used for expected score (from `extract_score`). |
| `computed_score` | `float` | Final normalized [0,1] score for this call (one of score_i/score_j). |
| `timestamp` | `str` | ISO 8601 UTC of when the call executed. |
| `cache_status` | `str` | `"fresh"` or `"cache-hit"`. |
| `error` | `str \| None` | Error message if the call failed; `None` on success. |

**Validation**: `cache_status` MUST be `"fresh"` when `raw_response` is
present; `"cache-hit"` records reuse a prior record's fields and carry
no new `raw_response`. A record with `error` set MUST NOT have a
`computed_score`.

**Lifecycle**: Written to
`records/<run-id>/<task>__<i>_<j>__<crit>__<rep>.jsonl` immediately
after the call completes (fresh) or is resolved (cache-hit). Append-only;
corruption MUST be reported, not masked (spec Edge Case).

### CallChainTrace

Aggregate view of one verification run's stages (spec FR-008).

| Field | Type | Description |
|---|---|---|
| `stages` | `list[CallChainStage]` | Ordered stages executed. |
| `call_records` | `list[CallRecord]` | All per-call records produced. |
| `summary` | `CallChainSummary` | Aggregate counts (fresh, cache-hit, errors). |

### CallChainStage

| Field | Type | Description |
|---|---|---|
| `name` | `str` | One of: `prompt_construction`, `scoring_service_call`, `probability_extraction`, `expected_score_computation`, `result_reporting`. |
| `status` | `str` | `"ran"`, `"failed"`, or `"skipped"`. |
| `detail` | `str` | Human-readable note (e.g., the failing error, or "N calls fresh / M cache-hit"). |

### CallChainSummary

| Field | Type | Description |
|---|---|---|
| `total_calls` | `int` | Total (pair, crit, rep) keys in this run. |
| `fresh_calls` | `int` | Calls that hit the scoring service. |
| `cache_hit_calls` | `int` | Calls served from cache. |
| `error_calls` | `int` | Calls that failed (no score produced). |

## Relationships

```
Criterion (1) --< scored in >-- (N) ScoreCacheEntry
Trial (N within a task) --< paired into >-- (N choose 2) ScoreCacheEntry
ScoreCacheEntry (1) --< evidenced by >-- (1..N) CallRecord
CallRecord (N) --< aggregated into >-- (1) CallChainTrace
```

A `ScoreCacheEntry` is produced by one fresh `CallRecord` (the first
time) and referenced by zero-or-more `cache-hit` `CallRecord`s on
re-runs.

## State Transitions

**Cache entry**:
- Absent -> (fresh scoring-service call succeeds) -> Present with real
  scores.
- Absent -> (fresh call fails) -> Absent + an error `CallRecord`. No
  fallback entry is written.
- Present -> (re-run with identical key) -> reused, marked `cache-hit`.
- Present -> (config change affecting prompt) -> invalidated (key
  reflects config; a changed config yields a different key, so the old
  entry is simply not matched).

**Call record**:
- Created on call dispatch (fresh) or cache resolution (cache-hit).
- Append-only; never mutated after write.
- Corruption (unreadable file) -> reported as error, re-scored from
  scratch (spec Edge Case).
