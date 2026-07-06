# Implementation Plan: OpenClaw LLM Call-Chain Verifier

**Branch**: `002-openclaw-call-chain-verifier` | **Date**: 2026-07-06 | **Spec**: [spec.md](spec.md)

**Input**: Feature specification from `/specs/002-openclaw-call-chain-verifier/spec.md`

## Summary

Expose the LLM-as-a-Verifier scoring call chain (prompt construction ->
Gemini 2.5 Flash call with logprobs -> probability extraction ->
expected-score computation -> result reporting) to OpenClaw as a Python
MCP server plugin, reusing the existing `scripts/verifier_core.py` core
unchanged. Each scoring-service call is recorded (prompt, raw response,
extracted probabilities, computed score, timestamp, cache status) so the
effect of every model call can be audited and replayed. Scoring results
are cached by (pair, criterion, rep, configuration) exactly as the source
does, with cache-hit/fresh status surfaced in the trace.

## Technical Context

**Language/Version**: Python 3.11+ (verifier + MCP server); TypeScript
(Node 22.19+/24) for the OpenClaw TS shim only.

**Primary Dependencies**:
- `google-genai` — Gemini/Vertex SDK (existing; provides
  `response_logprobs=True` + `logprobs=20`).
- `mcp` — Model Context Protocol Python SDK (new; exposes `score` /
  `select` tools to OpenClaw).
- `uv` — package manager (existing).
- TS shim: `pnpm` (only if the shim carries dependencies).

**Storage**: JSON files.
- Score cache: `cache/cache_*.json` (existing source pattern; keyed by
  `"{crit_id}|{task_name}|{i},{j}|{rep}"`).
- Call records: `records/<run-id>/*.jsonl` (new; one JSON object per
  scoring-service call).

**Testing**: `pytest` (contract tests pin logprob extraction, tournament
selection, reward normalization, MCP tool schemas, TS shim manifest
validity).

**Target Platform**: OpenClaw (via MCP). The Python verifier runs as an
MCP server; OpenClaw invokes it as an MCP client through a thin TS shim.

**Project Type**: MCP server plugin (reusable library core + server
entrypoint + thin TS shim).

**Performance Goals**: Reuse the source's concurrency model
(`ThreadPoolExecutor`, `max_workers=50`). No additional hard latency
targets; the call chain is I/O-bound on the scoring service.

**Constraints**:
- Scoring model API key (Gemini/Vertex) read from environment variables
  only; never hardcoded, never logged (constitution + security rules).
- No fallback / no silent default scores (constitution Principle I
  no-fallback; source's `0.5`-on-failure patterns are NOT carried over).
- `granularity` fixed at 20 (source hardcodes `SCALE` for A-T tokens).
- No network egress beyond the configured scoring-model endpoint
  (SSRF-safe by default).

**Scale/Scope**: Reuse the source's data scale (Terminal-Bench multi-task
multi-trajectory; SWE-bench multi-run). The MCP server handles one
verification request at a time per call chain; batch scoring reuses the
source's thread pool.

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

Constitution v2.0.0. All gates PASS:

| Principle | Status | Evidence |
|---|---|---|
| I. Plugin-First | PASS | Delivered as MCP server + TS shim published to ClawHub; no standalone-only mode. |
| II. Python Native | PASS | Python 3.11+, `uv`, reuses `verifier_core.py` directly; TS shim contains no verifier logic. |
| III. Verifier Parity | PASS | g=20 `SCALE`, logprob expected-score, round-robin tournament, Gemini 2.5 Flash `response_logprobs=True`+`logprobs=20` all preserved verbatim from source. |
| IV. Protocol Compliance | PASS | MCP server contract versioned in `contracts.py` (single source of truth); TS shim manifest declares `openclaw.compat.pluginApi` + `openclaw.build.openclawVersion`. |
| V. Test-First | PASS | pytest contract tests pin `extract_score`, `select_best`, reward normalization, MCP schemas, shim manifest. Source behavior asserted, not assumed. |
| VI. Source-Faithful | PASS | Module structure mirrors source (`verifier_core.py` + per-scenario entries); naming carried verbatim (`GRANULARITY`, `SCALE`, `trial_name`, `score_i`/`score_j`); type annotations preserved/strengthened. |

**No violations.** Complexity Tracking table intentionally empty.

## Project Structure

### Documentation (this feature)

```text
specs/002-openclaw-call-chain-verifier/
├── plan.md              # This file
├── research.md          # Phase 0 output
├── data-model.md        # Phase 1 output
├── quickstart.md        # Phase 1 output
├── contracts/           # Phase 1 output
│   └── mcp-tools.md     # MCP tool schemas (score / select)
└── tasks.md             # Phase 2 output (/speckit.tasks - NOT created here)
```

### Source Code (repository root)

```text
shim/                           # OpenClaw TypeScript plugin (constitution II v3.0.0)
├── package.json                #   type:module, peerDependencies.openclaw, openclaw.extensions/compat/build
├── openclaw.plugin.json        #   manifest: id/contracts.tools/activation/configSchema
├── index.ts                    #   definePluginEntry + api.registerTool(score, select)
├── verifier.ts                 #   TS port of verifier_core.py logic (Gemini + logprob + scoring + tournament)
├── verifier.test.ts            #   pin extractScoreStrict behavior
├── tournament.test.ts          #   pin selectBest tournament behavior
├── integration.test.ts         #   cache reuse + scorePairCriterion numeric parity
├── manifest.test.ts            #   validate openclaw.plugin.json + package.json fields
├── tsconfig.json               #   ESM compilation config
└── vitest.config.ts            #   test runner config

data/                           # Benchmark trajectory data (Terminal-Bench + SWE-bench)
```

**Structure Decision** (updated for constitution v3.0.0 TS pivot): The
plugin is a pure TypeScript ESM package in `shim/`, using the OpenClaw
Plugin SDK (`definePluginEntry` + `api.registerTool`). The verifier
logic is ported from the original Python `verifier_core.py` to
`shim/verifier.ts` (constitution VI: source-faithful port). No Python
runtime, no MCP server, no subprocess bridge. The original Python
source has been removed; `shim/verifier.ts` is the sole implementation.

### Source-to-Integration Mapping

| Source (`verifier_core.py`) | Integration Treatment | Rationale |
|---|---|---|
| `GRANULARITY`, `SCALE` | Reuse, unchanged | Parity baseline (Principle III/VI) |
| `load_dotenv`, `create_gemini_client` | Reuse, unchanged | Env-only key access already compliant |
| `call_gemini` | Reuse; `call_tracker` wraps it to record prompt/response/probs/timestamp | Per-call tracking (FR-003) without mutating the core |
| `extract_score` | Reuse, unchanged | Parity baseline; `call_tracker` records the extracted probs |
| `create_prompt_for_criterion`, `score_pair_criterion` | Reuse, unchanged | Parity baseline |
| `score_all_trials` (has try/except -> 0.5 fallback) | Keep original for offline entries; add `score_all_trials_tracked` in `call_tracker.py` with NO fallback (errors propagate) | Principle VI scope note: source fallback NOT carried over; no-fallback (constitution) |
| `select_best`, `evaluate_and_print` | Reuse, unchanged | Parity baseline |
| `run_terminal_bench.py` / `run_swe_bench.py` | Unchanged | Offline benchmark entries remain usable; not part of MCP surface |

**Key design decision (no-fallback vs. source)**: The source's
`score_all_trials` catches per-pair exceptions and writes
`{"score_i": 0.5, "score_j": 0.5}` to keep the batch running. The
constitution's no-fallback discipline forbids silent default scores. The
new `score_all_trials_tracked` propagates errors. To preserve batch
progress, it offers an explicit opt-in `collect_errors=True` mode that
records the failing key + error in the trace (NOT a fake 0.5 score) and
continues, then raises an aggregated error at the end. Default is
strict: first error aborts. Every deviation from the source is
documented at the call site (Principle VI scope note).

## Complexity Tracking

> **Fill ONLY if Constitution Check has violations that must be justified**

No violations. Table intentionally empty.
