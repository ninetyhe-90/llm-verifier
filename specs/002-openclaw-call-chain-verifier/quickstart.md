# Quickstart: OpenClaw LLM Call-Chain Verifier

**Feature**: 002-openclaw-call-chain-verifier
**Date**: 2026-07-06

Runnable validation scenarios that prove the feature works end-to-end.
This is a validation guide, not an implementation reference; full
implementation lives in `tasks.md` and the source.

## Prerequisites

- Python 3.11+ and `uv` installed.
- `GEMINI_API_KEY` or `VERTEX_API_KEY` set in the environment (or in
  `.env` at repo root; `load_dotenv` reads it).
- OpenClaw installed (for the MCP integration scenario).
- Repo dependencies installed: `uv sync`.

## Scenario 1: Parity — offline entry still works (no OpenClaw)

Proves the unchanged `verifier_core.py` still drives the offline
benchmark entries, so the integration layer did not regress the source.

**Steps**:
1. Run the existing Terminal-Bench entry:
   ```bash
   uv run python scripts/run_terminal_bench.py --trajs forge_gpt54 --n-verifications 1 --criteria 1
   ```
2. Confirm a results table prints with Pass@1 / LLM-as-a-Verifier /
   Oracle rows.

**Expected**: The command completes and prints the success-rate table.
`verifier_core.py` is unchanged, so scores match a pre-integration
baseline run within tolerance.

## Scenario 2: Call chain — `score` tool via MCP (single pair)

Proves the MCP `score` tool runs the full call chain and returns a
recorded, replayable result.

**Steps**:
1. Start the MCP server in isolation (ad-hoc RPC via the `mcp` CLI, or
   a small pytest harness that imports `mcp_server` and calls the
   `score` tool handler directly with a synthetic pair):
   ```bash
   uv run pytest tests/test_mcp_contract.py -k score -v
   ```
2. The test submits one (problem, trace_i, trace_j, criterion) tuple
   with `use_cache=false`.

**Expected**:
- The tool returns `score_i`, `score_j` in [0,1].
- `cache_status` is `"fresh"`.
- The `trace.stages` list shows all 5 stages as `"ran"`.
- A `CallRecord` JSON object is written to
  `records/<run-id>/*.jsonl` containing the prompt, raw response,
  extracted probs, computed scores, and timestamp.
- Replaying the same prompt (re-invoking with `use_cache=false`) yields
  a score matching the first within tolerance (SC-002).

## Scenario 3: Cache — re-run serves from cache (no new calls)

Proves FR-005/FR-006/SC-003: identical re-runs make zero fresh
scoring-service calls.

**Steps**:
1. Run `select` on a small task (2 trials, 1 criterion, 1 rep) once.
2. Note the `trace.summary.fresh_calls` count (should be 1: one pair).
3. Run `select` again with the same `run_id` and inputs.

**Expected**:
- Second run's `trace.summary.fresh_calls` is 0.
- `trace.summary.cache_hit_calls` equals the first run's fresh count.
- No new `CallRecord` files with `cache_status: "fresh"` are written;
  only `cache-hit` records.

## Scenario 4: No fallback — error propagates

Proves constitution no-fallback: a scoring-service failure surfaces an
error, not a silent 0.5.

**Steps**:
1. Run `tests/test_call_tracker.py -k error -v`, which monkeypatches
   `call_gemini` to raise and asserts `score_all_trials_tracked`
   propagates (does NOT write `{"score_i":0.5,"score_j":0.5}`).

**Expected**:
- The test asserts an exception is raised.
- No cache entry is written for the failing key.
- An error `CallRecord` (with `error` set, no `computed_score`) is
  written.
- Contrast: the source's `score_all_trials` would have written 0.5; the
  test documents this as the intentional deviation (plan.md mapping
  table + research.md Task 3).

## Scenario 5: OpenClaw end-to-end — TS shim spawns the MCP server

Proves Principle I/IV: OpenClaw discovers the plugin via the TS shim and
invokes `select` over MCP.

**Steps**:
1. `cd shim && pnpm install` (if the shim has deps; otherwise skip).
2. Validate the shim manifest:
   ```bash
   uv run pytest tests/test_shim_manifest.py -v
   ```
3. With OpenClaw installed, register the shim's manifest so OpenClaw
   spawns `uv run python scripts/mcp_server.py`.
4. From OpenClaw, invoke the `select` tool with a 2-trial task.

**Expected**:
- OpenClaw spawns the Python MCP server as a stdio child.
- The `select` tool returns a winner + trace.
- `records/<run-id>/*.jsonl` is populated.

**Note**: Step 3-4 require a live OpenClaw install; scenarios 1-4 run
without OpenClaw and are the primary CI gate.

## CI Gate Summary

| Scenario | Needs OpenClaw | Needs Gemini key | CI Gate |
|---|---|---|---|
| 1 Parity (offline entry) | no | yes | optional (cost) |
| 2 score tool (synthetic) | no | no (fixture) | yes |
| 3 cache re-run | no | no (fixture) | yes |
| 4 no-fallback error | no | no (monkeypatch) | yes |
| 5 OpenClaw e2e | yes | yes | manual |

Scenarios 2-4 use deterministic logprob fixtures (no live Gemini calls),
so they run in CI without API cost or network. This satisfies
constitution Principle V (tests pin behavior without flaky live calls).
